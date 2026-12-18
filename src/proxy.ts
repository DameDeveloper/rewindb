import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import { Store, type Counts } from './store.js';
import { handleUi } from './ui.js';

export interface Entry {
  seq: number;
  kind: 'request' | 'external' | 'rewind';
  method: string;
  path: string;
  status: number;
  ms: number;
  at: number;
  from: number;
  to: number;
  counts: Counts;
  undone: boolean;
  /** Recorded before our log was dropped (migrate:fresh): its rows are gone, so it can't be shown or rewound to. */
  lost?: boolean;
  /** For kind 'rewind': the entry it rewound to. */
  target?: number;
}

interface Saved { method: string; path: string; headers: IncomingHttpHeaders; body: Buffer }

export interface ProxyEvents {
  entry(e: Entry): void;
  rewound(e: Entry, undone: number): void;
  appDown(target: URL, err: Error): void;
}

const MAX_ENTRIES = 2000;
const MAX_REPLAY_BODY = 1024 * 1024;
const MAX_REPLAY_TOTAL = 50 * 1024 * 1024;
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);

export class Proxy {
  readonly entries: Entry[] = [];
  private readonly saved = new Map<number, Saved>();
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private savedBytes = 0;
  private seenResets = 0;
  private seq = 0;
  private lastTo: number;
  private startId: number;
  server?: http.Server;

  constructor(readonly store: Store, readonly target: URL, readonly db: string, private readonly on: ProxyEvents) {
    this.startId = this.lastTo = store.maxId();
  }

  listen(port: number): Promise<number> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch(err => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`rewindb: ${(err as Error).message}\n`);
      });
    });
    server.on('upgrade', (req, socket, head) => this.tunnel(req, socket as net.Socket, head));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
  }

  close(): Promise<void> {
    return new Promise(resolve => {
      if (!this.server) return resolve();
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
  }

  hasReplay(seq: number): boolean {
    return this.saved.has(seq);
  }

  /** Undo everything after entry `seq` (0 = back to when rewindb started). Runs in the queue so no request is mid-flight. */
  rewind(seq: number): Promise<number> {
    return this.enqueue(() => {
      const base = seq === 0 ? null : this.entries.find(e => e.seq === seq);
      if (seq !== 0 && (!base || base.kind === 'rewind')) throw new Error(`no request #${seq} to rewind to`);
      if (base?.lost) throw new Error(`#${seq} is from before the tables were dropped and recreated (e.g. migrate:fresh), so it can't be rewound to`);
      if (base?.undone) throw new Error(`#${seq} was already rewound`);
      const to = base ? base.to : this.startId;
      this.capture();
      const n = this.store.rewind(to);
      for (const e of this.entries) if (e.seq > seq && e.kind !== 'rewind') e.undone = true;
      this.lastTo = this.store.maxId();
      const e = this.push({ kind: 'rewind', method: '', path: '', status: 0, ms: 0, from: to, to: to, counts: { ins: 0, upd: 0, del: 0, tables: [] }, target: seq });
      this.on.rewound(e, n);
      return n;
    });
  }

  /** Send a recorded request again, through the proxy, so it is recorded as a new entry. */
  replay(seq: number): Promise<number> {
    const s = this.saved.get(seq);
    if (!s) return Promise.reject(new Error(`#${seq} can't be replayed (not recorded, or body over 1 MB)`));
    const port = (this.server!.address() as net.AddressInfo).port;
    const headers = { ...s.headers, 'content-length': String(s.body.length) };
    delete headers['transfer-encoding'];
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: s.method, path: s.path, headers }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      r.on('error', reject);
      r.end(s.body);
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/';
    if (url === '/__rewindb' || url.startsWith('/__rewindb/')) return handleUi(req, res, this);
    // Long-lived streams would block the queue forever: pass them straight through, unrecorded.
    if (String(req.headers.accept ?? '').includes('text/event-stream')) {
      await this.forward(req.method ?? 'GET', url, req.headers, req, res, req.socket.remoteAddress);
      return;
    }
    const body = await readBody(req);
    await this.enqueue(async () => {
      this.capture();
      const from = this.store.maxId();
      const t0 = performance.now();
      const status = await this.forward(req.method ?? 'GET', url, req.headers, body, res, req.socket.remoteAddress);
      const to = this.store.maxId();
      this.lastTo = to;
      const e = this.push({
        kind: 'request', method: req.method ?? 'GET', path: url, status, ms: Math.round(performance.now() - t0),
        from, to, counts: this.store.counts(from, to),
      });
      if (body.length <= MAX_REPLAY_BODY) this.save(e.seq, { method: e.method, path: url, headers: req.headers, body });
    });
  }

  /** Pick up schema changes, and record writes that happened outside any proxied request. */
  private capture(): void {
    this.store.syncTriggers();
    if (this.store.resets !== this.seenResets) {
      // The log was dropped with the rest of the schema (migrate:fresh): earlier entries can't be undone any more.
      this.seenResets = this.store.resets;
      for (const e of this.entries) e.lost = true;
      this.saved.clear();
      this.savedBytes = 0;
      this.startId = this.lastTo = 0;
    }
    const now = this.store.maxId();
    if (now > this.lastTo) {
      this.push({ kind: 'external', method: '', path: '', status: 0, ms: 0, from: this.lastTo, to: now, counts: this.store.counts(this.lastTo, now) });
      this.lastTo = now;
    }
  }

  /** Called by the UI before reading the timeline, so background writes show up without a new request. */
  refresh(): Promise<void> {
    // Never wait behind a slow request: the next queued job captures background writes anyway.
    return this.pending ? Promise.resolve() : this.enqueue(() => this.capture());
  }

  /** Keep a request for replay; drop the oldest ones once their bodies pass MAX_REPLAY_TOTAL. */
  private save(seq: number, s: Saved): void {
    this.saved.set(seq, s);
    this.savedBytes += s.body.length;
    for (const [k, old] of this.saved) {
      if (this.savedBytes <= MAX_REPLAY_TOTAL) break;
      this.unsave(k, old);
    }
  }

  private unsave(seq: number, s = this.saved.get(seq)): void {
    if (!s) return;
    this.saved.delete(seq);
    this.savedBytes -= s.body.length;
  }

  private push(e: Omit<Entry, 'seq' | 'at' | 'undone'>): Entry {
    const full: Entry = { ...e, seq: ++this.seq, at: Date.now(), undone: false };
    this.entries.push(full);
    if (this.entries.length > MAX_ENTRIES) this.unsave(this.entries.shift()!.seq);
    if (full.kind !== 'rewind') this.on.entry(full);
    return full;
  }

  private enqueue<T>(job: () => T | Promise<T>): Promise<T> {
    this.pending++;
    const run = this.queue.then(job).finally(() => { this.pending--; });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private forward(method: string, path: string, headers: IncomingHttpHeaders, body: Buffer | IncomingMessage, res: ServerResponse, ip?: string): Promise<number> {
    return new Promise(resolve => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(headers)) if (!HOP.has(k)) out[k] = v;
      out['x-forwarded-for'] = ip ?? '127.0.0.1';
      out['x-forwarded-host'] = headers.host;
      out['x-forwarded-proto'] = 'http';
      if (Buffer.isBuffer(body)) out['content-length'] = String(body.length);
      const up = http.request({ protocol: this.target.protocol, hostname: this.target.hostname, port: this.target.port, method, path, headers: out }, pres => {
        const h: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(pres.headers)) if (!HOP.has(k)) h[k] = v;
        res.writeHead(pres.statusCode ?? 502, h);
        pres.pipe(res);
        // Settle when the app is done, even if the client left early: drain what it still sends.
        pres.on('close', () => resolve(pres.statusCode ?? 0));
        if (res.destroyed) pres.resume(); else res.on('close', () => pres.resume());
      });
      up.on('error', err => {
        this.on.appDown(this.target, err);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`rewindb: can't reach your app at ${this.target.origin} (${(err as NodeJS.ErrnoException).code ?? err.message}).\nIs it running? Start it, then retry this request.\n`);
        resolve(502);
      });
      if (Buffer.isBuffer(body)) up.end(body); else body.pipe(up);
    });
  }

  /** WebSocket / HMR upgrades: raw TCP pass-through, never queued. */
  private tunnel(req: IncomingMessage, socket: net.Socket, head: Buffer): void {
    const up = net.connect(Number(this.target.port) || 80, this.target.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
