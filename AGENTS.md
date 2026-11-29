# AGENTS.md — Engineering Rules for Coding Agents (`waprib`)

Read this file alongside `PRD.md`, `FRD.md`, and `WORKLOG.md` before modifying anything in this repository.

---

## 1. Mission & Phase Boundaries

`waprib` (`wa-reader-and-answer`) is a personal-account WhatsApp passive gatherer and local archive built as the home for an on-demand AI agent.

- **Phase 1 (Current):** Passive gatherer ONLY. Zero `sendMessage`, zero `readMessages` (no blue ticks), zero typing indicators, zero group mutations, zero MCP server, and zero text/OCR/STT extractors.
- **Phase 2 (Future):** On-demand MCP server bridge over SSH (`forfh`), multimodal raw file staging, explicit user-commanded Baileys actions.
- **Phase 3 (Future Swarm):** Parallel development across independent module seams using `/swarm`.

Never implement features belonging to Phase 2/3 during Phase 1 unless explicitly instructed.

---

## 2. Supply-Chain & Credential Safety (Non-Negotiable)

- **Official Baileys Only:** Use ONLY `"@whiskeysockets/baileys": "7.0.0-rc14"` (exact pin, no `^` or `~`).
- **Forbidden Forks:** NEVER install third-party/modified npm forks (e.g., `@ranstech/baileys`, `@hbmodsofc/baileys`, `@sakataa/baileys`, `diezyxhao-baileys`, `@kyynotdevv/baileys`, etc.).
- **Dynamic WA Web Version:** `makeWASocket()` MUST call `fetchLatestBaileysVersion()` (with static fallback only on network error).
- **Personal Account Isolation:** `auth_state/` is strictly isolated per project. NEVER touch, share, or reuse `TurFpeak` or `wa-gateway` credentials.
- **Public Repo Guard:** This GitHub repository (`algojogacor/waprib`) is **PUBLIC**. NEVER commit `auth_state/`, `data/`, `*.sqlite*`, `.env`, `PAIRING_QR.txt`, or `PAIRING_CODE.txt`. Always inspect `git status` and staged diff before committing.

---

## 3. Strict Module Seams & Ownership (Swarm-Ready)

One module = one responsibility. Never blur boundaries across layers:

| Layer | Directory | Owns | Forbidden Imports |
|---|---|---|---|
| **Transport & Normalization** | `src/whatsapp/` | Baileys socket lifecycle, QR/pairing, `WAMessage` v7 normalization, bounded raw media download | MUST NOT import `src/db/`, `@libsql/client`, or `src/gatherer/` |
| **Database** | `src/db/` + `migrations/` | `@libsql/client` singleton/factory, SQLite PRAGMAs (`WAL`, `foreign_keys = ON`), ordered SQL migrations | MUST NOT import `src/whatsapp/` or `src/gatherer/` |
| **Gatherer & Queue** | `src/gatherer/` | Idempotent persistence (`store.ts`), raw media disk writer (`media-storage.ts`), randomized throttled worker (`download-queue.ts`), ephemeral 24h status buffer (`status-buffer.ts`), passive event wiring (`handler.ts`) | MUST NOT import internal Baileys socket/proto details directly beyond interfaces in `src/whatsapp/types.ts` (except normalizer/downloader adapter injection) |
| **Config & Entry** | `src/config.ts`, `src/index.ts`, `src/cli/` | Zod `.env` validation, dependency injection wiring, graceful shutdown, read-only inspection & manual queue flags | MUST NOT put SQL or Baileys normalization inline |

Each module MUST be unit-testable in isolation using injected dependencies / interfaces (`tests/*.test.ts`).

---

## 4. Coding, Testing & Git Workflow

- **Runtime & Stack:** Node.js >= 20, TypeScript (`strict: true`, ESM `NodeNext`, `.js` relative import extensions), Vitest, ESLint.
- **Skills:** Project skills live in `.agents/skills/` (consult `codebase-design`, `ponytail`, `tdd`, `systematic-debugging`, `verification-before-completion`, `baileys-v7-passive-gatherer`, `sqlite-throttled-queue`, `caveman-commit`, `migration`, `accidental-data-loss-prevention`).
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
