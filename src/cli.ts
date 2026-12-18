#!/usr/bin/env node
// node:sqlite prints an ExperimentalWarning on load; hide only that one before anything imports it.
const emit = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === 'string' ? warning : warning.message;
  if (/SQLite is an experimental feature/.test(text)) return;
  (emit as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  process.stdout.write(`\n  ✗ rewindb needs Node.js 22.13 or newer (you have ${process.versions.node}).\n    It uses the built-in node:sqlite module. Upgrade: https://nodejs.org\n\n`);
  process.exit(1);
}

const { run } = await import('./main.js');
await run();

export {};
