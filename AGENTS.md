# AGENTS.md — Engineering Rules for Coding Agents (`waprib`)

Read this file alongside `PRD.md`, `FRD.md`, and `WORKLOG.md` before modifying anything in this repository.

---

## 1. Mission & Phase Boundaries

`waprib` (`wa-reader-and-answer`) is a personal-account WhatsApp passive gatherer and local archive built as the home for an on-demand AI agent.

- **Phase 1 (Complete):** Passive gatherer ONLY (`handler.ts`, `store.ts`, `download-queue.ts`, `status-buffer.ts`). Zero autonomous `sendMessage`, zero `readMessages` (no blue ticks), zero typing indicators, and zero text/OCR/STT extractors. Phase 1 passive behavior MUST remain untouched.
- **Phase 2 (Current):** On-demand MCP server over SSH (`forfh` -> local AI agent) + explicit-only Baileys actions (`src/actions/`), raw media hybrid 3 MB staging with max-1 concurrency guard, Unix Domain Socket IPC (`0o600`, zero open TCP ports) sharing the single PM2 Baileys socket, and strict two-step confirmation (`waprib_prepare_action` -> `waprib_confirm_action`).
- **Phase 3 (Future Swarm):** Parallel development across independent module seams using `/swarm`.

Never implement features belonging to Phase 2/3 during Phase 1 unless explicitly instructed.

---

## 2. Supply-Chain & Credential Safety (Non-Negotiable)

- **Official Baileys & MCP SDK Only:** Use ONLY `"@whiskeysockets/baileys": "7.0.0-rc14"` (exact pin, no `^` or `~`) and official `@modelcontextprotocol/server` (`2.4.0` + `zod ^4.2.0`).
- **Forbidden Forks:** NEVER install third-party/modified npm forks (e.g., `@ranstech/baileys`, `@hbmodsofc/baileys`, `@sakataa/baileys`, `diezyxhao-baileys`, `@kyynotdevv/baileys`, etc.).
- **Dynamic WA Web Version:** `makeWASocket()` MUST call `fetchLatestBaileysVersion()` (with static fallback only on network error).
- **Personal Account Isolation:** `auth_state/` is strictly isolated per project. NEVER touch, share, or reuse `TurFpeak` or `wa-gateway` credentials.
- **Public Repo Guard:** This GitHub repository (`algojogacor/waprib`) is **PUBLIC**. NEVER commit `auth_state/`, `data/`, `*.sqlite*`, `.env`, `PAIRING_QR.txt`, or `PAIRING_CODE.txt`. Always inspect `git status` and staged diff before committing.

---

## 3. Strict Module Seams & Ownership (Swarm-Ready)

One module = one responsibility. Never blur boundaries across layers:

| Layer | Directory | Owns | Forbidden Imports |
|---|---|---|---|
| **Transport & Adapters** | `src/whatsapp/` | Baileys socket lifecycle, QR/pairing, `WAMessage` v7 normalization, bounded raw media download, Baileys action adapter (`actions.ts`) behind `WhatsAppActionPort` (`types.ts`) | MUST NOT import `src/db/`, `@libsql/client`, `src/gatherer/`, `src/actions/`, `src/ipc/`, or `src/mcp/` |
| **Database** | `src/db/` + `migrations/` | `@libsql/client` singleton/factory, SQLite PRAGMAs (`WAL`, `foreign_keys = ON`), ordered SQL migrations (`001_`, `002_`, ...) | MUST NOT import `src/whatsapp/`, `src/gatherer/`, `src/actions/`, `src/ipc/`, or `src/mcp/` |
| **Gatherer & Read Repo** | `src/gatherer/` | Idempotent persistence (`store.ts`), raw media disk writer (`media-storage.ts`), randomized throttled worker (`download-queue.ts`), ephemeral 24h status buffer (`status-buffer.ts`), passive event wiring (`handler.ts`), read-only MCP/CLI queries (`read-repository.ts`) | `handler.ts` MUST NOT import `src/actions/`, `src/ipc/`, or `src/mcp/`. Never import internal Baileys socket/proto details directly beyond interfaces in `src/whatsapp/types.ts` |
| **Action Gate & Audit** | `src/actions/` | Explicit two-step `prepare -> confirm` gate (`gate.ts`), outbound cooldown/burst limiter (`rate-limiter.ts`), outbound media path sandbox, audit store (`audit-store.ts`), action executor (`service.ts`) | MUST NOT import internal Baileys socket directly (use `WhatsAppActionPort`), MUST NOT import `src/mcp/` or `src/gatherer/handler.ts` |
| **Local IPC Bridge** | `src/ipc/` | Unix Domain Socket (`0o600` on Linux / named pipe on Windows) JSON bridge between PM2 daemon and SSH-invoked MCP stdio process; zero listening TCP ports | MUST NOT import `@modelcontextprotocol/server` or internal Baileys protos |
| **MCP Server (SSH Stdio)** | `src/mcp/` | MCP SDK v2 stdio entrypoint (`server.ts`), read tools (`tools/read-tools.ts`), prepare/confirm action tools (`tools/action-tools.ts`), 3 MB hybrid media staging with max-1 concurrency lock (`media-stage.ts`) | MUST NEVER instantiate `WhatsAppConnection`, open `auth_state/`, or write logs to `process.stdout` |
| **Config & Entry** | `src/config.ts`, `src/index.ts`, `src/cli/` | Zod `.env` validation, dependency injection wiring, graceful shutdown (including UDS cleanup), read-only inspection & manual queue flags | MUST NOT put SQL, MCP schemas, or Baileys normalization inline |

Each module MUST be unit-testable in isolation using injected dependencies / interfaces (`tests/*.test.ts`).

---

## 4. Coding, Testing & Git Workflow

- **Runtime & Stack:** Node.js >= 20, TypeScript (`strict: true`, ESM `NodeNext`, `.js` relative import extensions), Vitest, ESLint.
- **Skills:** Project skills live in `.agents/skills/` (consult `codebase-design`, `ponytail`, `tdd`, `systematic-debugging`, `verification-before-completion`, `baileys-v7-passive-gatherer`, `sqlite-throttled-queue`, `mcp-builder`, `tool-design`, `waprib-action-safety`, `caveman-commit`, `migration`, `accidental-data-loss-prevention`).
- **Verification Gate Before Any Commit:**
  1. `npx tsc --noEmit` (exit 0)
  2. `npm run lint` (exit 0)
  3. `npm test` (all Vitest suites pass, 0 skipped/failing)
- **Incremental Commits (`caveman-commit` adapted):** Commit each completed module/milestone immediately using Conventional Commits (`feat(db): ...`, `feat(wa): ...`) with why-over-what bodies when architectural choices matter. Never batch the entire project into one commit.
- **Worklog Discipline:** Update `WORKLOG.md` whenever a module or architectural decision completes (record what was done, decisions made, why, and verified test commands).

---

## 5. Swarm Execution Notes (Phase 3 Readiness)

When future parallel tasks run via `/swarm`:
- Partition work strictly along the directory seams (`src/whatsapp/`, `src/db/`, `src/gatherer/`, future `src/mcp/`, future `src/actions/`), with one worker per file/module and `workspace: "share"` for concurrent authors.
- Keep `src/whatsapp/types.ts` as the single shared contract source of truth updated prior to dispatching workers.
- Never allow two concurrent workers to edit `WORKLOG.md` or `package.json` simultaneously; the coordinator integrates and updates `WORKLOG.md` upon landing worker diffs.
