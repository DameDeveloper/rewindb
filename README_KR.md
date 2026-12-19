<div align="center">

# ⏪ rewindb

**개발 DB를 위한 Ctrl+Z.**
API 요청 하나하나가 SQLite의 어떤 행을 바꿨는지 보고, 원하는 요청 시점으로 클릭 한 번에 되감습니다.

[![npm](https://img.shields.io/npm/v/rewindb?color=7cc4ff)](https://www.npmjs.com/package/rewindb)
[![CI](https://github.com/DameDeveloper/rewindb/actions/workflows/ci.yml/badge.svg)](https://github.com/DameDeveloper/rewindb/actions/workflows/ci.yml)
[![node](https://img.shields.io/badge/node-%E2%89%A522.13-4ade80)](https://nodejs.org)
[![deps](https://img.shields.io/badge/dependencies-0-4ade80)](./package.json)
[![license](https://img.shields.io/badge/license-MIT-facc15)](./LICENSE)

[English](./README.md) · **한국어**

![rewindb 데모](./demo.gif)

```bash
npx rewindb --demo
```

</div>

---

## 왜 만들었나

디버깅하다가 엔드포인트 하나를 호출했는데 로컬 데이터가 날아갑니다. 같은 요청을 다시 시험해 보려면 시드를 다시 넣고, 회원가입 화면을 다시 클릭하고, 테스트 주문을 다시 만들어야 합니다.

rewindb는 개발 서버 앞에 붙어서 요청마다 어떤 행이 바뀌었는지 기록합니다. 문제가 생기면 마지막으로 괜찮았던 요청을 골라 되감으면 됩니다. 데이터가 돌아오고, 문제의 요청은 몇 번이든 다시 보내볼 수 있습니다.

![rewindb 타임라인: cleanup 요청을 골라 지워진 행을 보고 #3으로 되감기](./timeline.gif)

| | rewindb | `cp dev.sqlite backup` | 시드 재실행 / migrate:fresh | DB 브랜칭 (Dolt, Neon) |
|---|---|---|---|---|
| 요청 단위로 자동 기록 | ✅ | ❌ 수동 | ❌ | ❌ 브랜치 단위 |
| 요청이 바꾼 행 보기 | ✅ | ❌ | ❌ | 브랜치 간 diff |
| 지금 쓰는 개발 DB 파일 그대로 | ✅ | ✅ | ✅ | ❌ 별도 DB |
| 손으로 쌓은 데이터 유지 | ✅ | ✅ | ❌ | ✅ |
| 설정 | 명령어 한 줄 | 없음 | 없음 | 새 DB 구성 |

## 빠른 시작

```bash
# 1. 버그가 심어진 내장 todo API로 10초 만에 체험
npx rewindb --demo

# 2. 내 앱에 적용 (흔한 위치의 SQLite 파일을 자동으로 찾습니다)
npx rewindb --to 8000          # Laravel: php artisan serve
npx rewindb --to 3000          # Rails 8, Express, Hono…
npx rewindb --db ./prisma/dev.db --to 3000
```

이제 앱 포트 대신 **`http://localhost:4000`** 으로 요청을 보내고, **`http://localhost:4000/__rewindb`** 를 열어 타임라인을 봅니다.

```
  ⏪ rewindb 0.1.1

  ➜ App       http://localhost:4000  → http://127.0.0.1:8000
  ➜ Timeline  http://localhost:4000/__rewindb
  ➜ Database  database/database.sqlite · tracking 12 tables

  09:27:09 #1   GET     /todos                  200   14ms  no changes
  09:27:09 #2   POST    /todos                  201   18ms  +1  todos
  09:27:10 #3   PATCH   /todos/1                200   21ms  ~1  todos
  09:27:11 #4   POST    /todos/cleanup          200   15ms  −4  todos
  09:27:12 #5   ⏪ rewound to #3 · 4 changes undone
```

`Ctrl+C`로 종료하면 rewindb가 DB에 추가한 것을 모두 지웁니다.

## 기능

- **요청별 타임라인:** 프록시를 지난 요청마다 메서드, 경로, 상태 코드, 소요 시간, `+추가 ~수정 −삭제` 행 수를 보여줍니다.
- **행 단위 diff:** 요청을 클릭하면 바뀐 행마다 이전 값 → 새 값을 보여줍니다.
- **원하는 시점으로 되감기:** 선택한 요청 이후의 변경을 트랜잭션 하나로 되돌립니다. cascade 삭제, 외래 키, BLOB, rowid 변경까지 정확히 복원합니다.
- **재실행(Replay):** 기록된 요청을 같은 메서드, 헤더, 본문으로 다시 보내 복원된 데이터에서 버그를 재현합니다.
- **백그라운드 쓰기도 잡아냄:** 요청과 요청 사이에 생긴 쓰기(큐 워커, DB GUI, 시더)는 `BG` 항목으로 따로 표시해서, 모르는 사이에 되감기는 일이 없습니다. 요청 처리 *중에* 생긴 쓰기는 그 요청에 포함됩니다.
- **마이그레이션 자동 반영:** 새 테이블과 컬럼은 다음 요청부터 추적합니다.
- **의존성 0개:** Node 내장 `node:sqlite`와 `node:http`만 씁니다. 컴파일도 설치도 필요 없습니다.
- **흔적을 남기지 않음:** 실행 중에는 테이블마다 트리거 3개와 `_rewindb_*` 테이블 2개를 추가하고, 종료하면 지웁니다. 비정상 종료 후에는 `npx rewindb clean`을 실행하세요.

## 동작 원리

```
browser / curl ──▶ rewindb :4000 ──▶ 내 앱 :8000 ──▶ dev.sqlite
                       │                                 ▲
                       └── 변경 로그 읽기 ◀── 트리거가 이전/이후 행 기록
```

1. 시작할 때 각 테이블에 `AFTER INSERT/UPDATE/DELETE` 트리거를 추가합니다. 트리거는 이전 행과 새 행을 JSON으로 `_rewindb_log`에 씁니다.
2. 프록시는 요청을 한 번에 하나씩 처리하면서, 각 요청이 만든 로그 id 범위를 기록합니다.
3. 되감을 때는 로그된 변경의 역연산을 최신 것부터 하나의 트랜잭션으로 적용합니다. 그동안은 로그 기록을 멈춥니다. 마지막에 `PRAGMA foreign_key_check`를 실행하고, 하나라도 깨지면 전부 롤백합니다.

## 옵션

| 플래그 | 기본값 | |
|---|---|---|
| `--db <file>` | 자동 탐지 | SQLite 파일. `database/database.sqlite`, `storage/development.sqlite3`, `db/development.sqlite3`, `db.sqlite3`, `prisma/dev.db`, `*.sqlite`, `*.db` 순으로 찾습니다 |
| `--to <port\|url>` | `3000` | 앱이 듣고 있는 주소 |
| `--port <port>` | `4000` | rewindb가 들을 포트 (localhost만) |
| `--demo` | | 내장 데모 실행 |
| `clean` | | 비정상 종료로 남은 트리거 제거 |

## 한계 (쓰기 전에 꼭 읽어 주세요)

- **개발 전용입니다.** 실행 중에는 DB에 트리거를 추가합니다. 운영 DB에 연결하지 마세요.
- **현재는 SQLite만** 지원합니다. 다음 목표는 Postgres입니다.
- **요청은 한 번에 하나씩** 처리합니다. 변경을 정확한 요청에 연결하기 위해서입니다. WebSocket 업그레이드와 `text/event-stream` 요청은 큐를 거치지 않고 기록되지 않으며, 이때 생긴 쓰기는 `BG`로 표시됩니다.
- **앱의 메모리 캐시는 되감지 않습니다.** 앱이 행을 캐시한다면 되감은 뒤 캐시를 비워 주세요.
- **`WITHOUT ROWID` 테이블**과 가상 테이블은 경고를 띄우고 건너뜁니다.
- **되감기는 되돌릴 수 없습니다(redo 없음).** 되감긴 요청은 타임라인에 회색으로 남고, Replay로 다시 실행할 수 있습니다.
- **마이그레이션 이전 시점으로 되감지 마세요.** 되감기는 `migrations` / `schema_migrations`의 행은 지우지만 새로 만든 테이블은 그대로 두어서, 다음 migrate가 "table already exists"로 실패합니다. 마이그레이션 이후의 요청으로 되감으세요.
- **실행 중에는 마이그레이션 도구에 rewindb 테이블이 보입니다.** Rails `db:migrate`는 `_rewindb_log` / `_rewindb_state`를 `schema.rb`에 덤프합니다. rewindb를 먼저 끄거나 `ActiveRecord::SchemaDumper.ignore_tables`에 추가하세요. Prisma `migrate dev`도 같은 이유로 drift를 보고할 수 있으니, 마이그레이션 전에 rewindb를 끄세요.
- **rewindb가 강제 종료되면** (Ctrl+C가 아니라) 트리거가 DB에 남습니다. 다음 실행 때 새로 교체되며, 바로 지우려면 `npx rewindb clean`을 실행하세요.
- 앱이 쓰는 SQLite에 JSON 함수가 있어야 합니다. SQLite 3.38(2022)부터 기본으로 들어 있습니다.

## 기여

이슈와 PR 환영합니다. `npm test`는 빌드 후 self-check 테스트를 실행합니다(Node 내장 테스트 러너, 추가 도구 없음).

## 라이선스

MIT
