# WORKLOG — `waprib` (`wa-reader-and-answer`)

Chronological engineering log recording completed milestones, architectural decisions, rationale, and verification evidence.

---

## [2026-11-30] Milestone 0: Repo Bootstrap, Skill Curation & Architecture Specs

### Completed
1. **Safe Public Repository Initialization:**
   - Created `.gitignore` blocking `auth_state/`, `data/`, `*.sqlite*`, `*.db*`, `.env*`, pairing artifacts, `node_modules/`, `dist/`, and logs before the first commit.
   - Initialized Git (`main`), attached `origin` (`https://github.com/algojogacor/waprib.git`), and pushed initial safe baseline (`36a1819`).
2. **Skill Curation (`.agents/skills/`):**
   - Audited `D:\Projects\kumpulan-skills` and `D:\Projects\kumpulan-skills-mega`.
   - Rejected irrelevant/conflicting skills (`whatsapp-automation` & `whatsapp-cloud-api` target Meta Business Cloud API, not Baileys; `best-practices` targets web/Lighthouse; `dbos-typescript` adds unwanted runtime weight for `forfh`'s ~214 MiB available RAM).
   - Installed 10 core engineering/safety/Phase-2-3 skills as-is, tailored 4 skills (`caveman-commit` adjusted for immediate incremental commits, `nodejs-best-practices`, `error-handling-patterns`, `zod-validation-expert`), and authored 2 project-specific skills (`baileys-v7-passive-gatherer`, `sqlite-throttled-queue`).
3. **Architecture & Specification Docs:**
   - Authored `AGENTS.md`, `PRD.md`, `FRD.md`, and `WORKLOG.md`.

### Key Architectural Decisions & Why
- **Standalone Personal Baileys Instance vs Shared `wa-gateway`:**
  - Verified VM `forfh` runs `wa-gateway` on a *bot* number (`@whiskeysockets/baileys@7.0.0-rc14`). Mixing a personal primary number with bot routing or constraining full Baileys capabilities behind `wa-gateway`'s minimal NDJSON protocol is undesirable. `waprib` runs as a separate lightweight daemon on `forfh` with its own isolated `auth_state/`.
- **Baileys Version Pin (`@whiskeysockets/baileys@7.0.0-rc14`):**
  - Verified via `npm view @whiskeysockets/baileys dist-tags` (`latest: 7.0.0-rc14`, `legacy: 6.7.24`). Pinned exact `7.0.0-rc14` (official repo, zero third-party forks) and required `fetchLatestBaileysVersion()` in `makeWASocket()`.
- **Verified Baileys v7 Live-Only Guard:**
  - Inspected Baileys `7.0.0-rc14` source (`Socket/socket.ts`, `Socket/chats.ts`, `Utils/process-message.ts`, `Utils/history.ts`, `Utils/validate-connection.ts`).
  - Found that `syncFullHistory: false` alone does NOT stop `messaging-history.set` (default `shouldSyncHistoryMessage` accepts `INITIAL_BOOTSTRAP`, `RECENT`, `PUSH_NAME`, etc.), whereas `shouldSyncHistoryMessage: () => false` triggers Baileys' `DANGER` warning and blocks initial `lidPnMappings` + `tcTokens`.
  - Decision: Default Live-Only sets `syncFullHistory: false`, allows only `INITIAL_BOOTSTRAP`/`PUSH_NAME`/`NON_BLOCKING_DATA` in `shouldSyncHistoryMessage` (rejecting `FULL`/`RECENT`/`ON_DEMAND`/`INITIAL_STATUS_V3`), and drops `messages` inside `messaging-history.set` handler when `WA_CAPTURE_HISTORY_MESSAGES=false` so only contact/chat/LID metadata are preserved.
- **Composite Uniqueness & Shared Throttle Queue:**
  - Enforced `UNIQUE (chat_jid, provider_message_key)` on both `messages` and `media_assets`.
  - Added `runtime_flags` table for manual on-demand accelerate mode (`accelerate_until`).
  - `LIVE` (`priority = 10`) and `HISTORY_SYNC` (`priority = 0`) share the exact same randomized batch/delay worker; priority only orders SQL claiming.
- **Swarm Readiness:**
  - Strict layer boundaries (`src/whatsapp/`, `src/db/`, `src/gatherer/`, `src/cli/`) set up so future `/swarm` workers can own separate modules without merge conflicts.

---

## [2026-11-30] Milestone 1: Toolchain, Exact Baileys Pin & Zod Config

### Completed
- Added `package.json`, `package-lock.json`, `tsconfig.json`, `eslint.config.js`, `vitest.config.ts`, `.env.example`.
- Exact-pinned `"@whiskeysockets/baileys": "7.0.0-rc14"` (official repository, verified via `npm ls @whiskeysockets/baileys`).
- Implemented `src/config.ts` with Zod runtime validation (strict `'true'`/`'false'` boolean parsing, Live-Only defaults, positive randomized delay invariants, pairing phone requirement when `WA_PAIRING_MODE=pairing_code`) and `tests/config.test.ts`.

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> `tests/config.test.ts` (4/4 passed)

---

## [2026-11-30] Milestone 2: SQLite Client, Migrations & Schema (`001_initial.sql`)

### Completed
- Added `migrations/001_initial.sql` with `_migrations`, `contacts`, `chats`, `group_participants`, `messages`, `media_assets`, `message_reactions`, `call_logs`, and `runtime_flags`.
- Implemented `src/db/client.ts` (auto-creates local DB directory, enables `PRAGMA foreign_keys = ON`, `busy_timeout = 5000`, `journal_mode = WAL`, `synchronous = NORMAL`).
- Implemented `src/db/migrate.ts` (ordered idempotent SQL migrations + CLI entrypoint).
- Added isolated `tests/db.test.ts` verifying idempotent migrations, WAL + foreign key PRAGMAs, and composite `UNIQUE(chat_jid, provider_message_key)` on both `messages` and `media_assets`.

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 2 files, 6/6 tests passed (`tests/config.test.ts`, `tests/db.test.ts`)

---

## [2026-11-30] Milestone 3: WhatsApp Seam Contracts & Baileys v7 Connection Lifecycle

### Completed
- Defined decoupled boundary interfaces in `src/whatsapp/types.ts` (`NormalizedMessage`, `NormalizedContact`, `NormalizedChat`, `NormalizedGroup`, `NormalizedReaction`, `NormalizedCallEvent`, `NormalizedStatusUpdate`, `MediaDownloader`, `WhatsAppEventSource`) so `src/gatherer/` never depends on Baileys internals.
- Implemented `src/whatsapp/connection.ts` using `@whiskeysockets/baileys@7.0.0-rc14`, calling `fetchLatestBaileysVersion()`, `makeCacheableSignalKeyStore`, `markOnlineOnConnect: false`, `emitOwnEvents: true`, isolated `auth_state/`, QR + pairing code support, exponential backoff reconnect, and 401 `loggedOut` halt.
- Implemented `buildHistorySyncPredicate(fullHistory)` preserving initial LID-PN bootstrap while rejecting `FULL`/`RECENT`/`ON_DEMAND`/`INITIAL_STATUS_V3` in Live-Only mode.
- Added isolated `tests/whatsapp-connection.test.ts`.

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 3 files, 8/8 tests passed

---

## [2026-11-30] Milestone 4: Baileys v7 Message & Event Normalizer

### Completed
- Implemented `src/whatsapp/normalizer.ts` (`createWhatsAppNormalizer`) covering `messages.upsert`, `messages.update` (edits), `messages.delete` / `REVOKE`, `messages.reaction`, `contacts`, `chats`, `groups`, `group-participants.update`, and `call` events.
- Preserved `is_view_once`, `is_ephemeral`, `is_edited` wrapper flags prior to unwrapping via Baileys' `normalizeMessageContent()`, captured `fromMe` messages, captured `sender_alt_jid` (`remoteJidAlt`/`participantAlt`), and routed `status@broadcast` to `status` items.
- Used `BufferJSON.replacer` in `serializeRawMessage()` so queued raw media keys (`Uint8Array`/`Buffer`) revive intact during delayed worker downloads.
- Added isolated `tests/normalizer.test.ts` (4 tests covering `fromMe`, nested containers + `BufferJSON`, raw documents, `status@broadcast`, `REVOKE`, group participants, and calls).

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 4 files, 12/12 tests passed

---

## [2026-11-30] Milestone 5: Bounded Raw Media Downloader

### Completed
- Implemented `src/whatsapp/media-download.ts` (`BaileysMediaDownloader`) implementing the `MediaDownloader` seam interface.
- Enforces pre-download and post-download size caps, Promise-race hard timeout, `BufferJSON.reviver` reconstruction for queued raw messages, and typed skip classification (`TOO_LARGE`, `TIMEOUT`, `EXPIRED`, `NO_MEDIA`, `DOWNLOAD_FAILED`).
- Added isolated `tests/media-download.test.ts` (3 tests).

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 5 files, 15/15 tests passed

---

## [2026-11-30] Milestone 6: Raw Media Storage & Ephemeral Status Buffer

### Completed
- Implemented `src/gatherer/media-storage.ts` (`RawMediaStorage`) writing raw binary attachments atomically via temp file + rename to `data/media/YYYY-MM/<asset_id>.<ext>`, computing SHA-256 without any OCR/PDF/STT extraction.
- Implemented `src/gatherer/status-buffer.ts` (`EphemeralStatusBuffer`) storing `status@broadcast` items strictly in memory with 24h TTL and bounded capacity (zero SQLite/disk persistence).
- Added isolated `tests/media-storage-status.test.ts` (2 tests).

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 6 files, 17/17 tests passed

---

## [2026-11-30] Milestone 7: Idempotent Gatherer Store & Queue Persistence

### Completed
- Implemented `src/gatherer/store.ts` (`GathererStore`) consuming domain types from `src/whatsapp/types.ts` with zero Baileys or filesystem imports.
- Supports transactional `saveMessage` & `saveHistoryBatch`, composite `UNIQUE(chat_jid, provider_message_key)` deduplication, automatic `PENDING_DOWNLOAD`/`SKIPPED_TOO_LARGE` media queueing (`LIVE` priority 10, `HISTORY_SYNC` priority 0), atomic `claimNextMediaBatch`, stale `DOWNLOADING` crash recovery, edits, soft-deletes, reactions, calls, and `runtime_flags` (`accelerate_until`).
- Added isolated `tests/store.test.ts` (2 tests).

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 7 files, 19/19 tests passed

---

## [2026-11-30] Milestone 8: Throttled Media Download Worker

### Completed
- Implemented `src/gatherer/download-queue.ts` (`ThrottledMediaDownloadWorker`) behind narrow seam interfaces (`MediaQueueStore`, `RawMediaWriter`, `MediaDownloader`).
- Enforces identical randomized batch sizing & intra/inter-batch delays across both `LIVE` and `HISTORY_SYNC` jobs (`priority` only determines SQL claim order).
- Supports manual on-demand `ACCELERATED` mode via `runtime_flags.accelerate_until` with strictly positive randomized jitter, stale `DOWNLOADING` startup recovery, bounded retries with backoff, and clean `AbortController` shutdown.
- Added isolated `tests/download-queue.test.ts` (2 tests).

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 8 files, 21/21 tests passed

---

## [2026-11-30] Milestone 9: Passive Event Handler & Live-Only History Guard

### Completed
- Implemented `src/gatherer/handler.ts` (`GathererEventHandler`) routing Baileys event streams via `WhatsAppEventSource` + `WhatsAppNormalizer` interfaces with zero direct Baileys imports.
- Serialized SQLite write batches via sequential promise queue (`flush()`), routed `status@broadcast` exclusively to `EphemeralStatusBuffer`, and enforced the Live-Only second defense layer (discarding historical `messages` when `captureHistoryMessages=false` while preserving contacts, chats, and LID-PN mappings).
- Added isolated `tests/handler.test.ts` (2 tests).

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 9 files, 23/23 tests passed

---

## [2026-11-30] Milestone 10: App Entrypoint, Inspect CLI, PM2 Config & E2E Wiring

### Completed
- Implemented `src/index.ts` (`createPassiveGathererApp` + CLI main bootstrap) wiring DB migrations, `GathererStore`, `RawMediaStorage`, `EphemeralStatusBuffer`, `WhatsAppConnection`, `BaileysMediaDownloader`, `GathererEventHandler`, `ThrottledMediaDownloadWorker`, QR/pairing code display, and `SIGINT`/`SIGTERM` shutdown.
- Implemented `src/cli/inspect.ts` for read-only stats/recent messages inspection plus manual `accelerate <minutes> | off` runtime flag control.
- Added `ecosystem.config.cjs` configured for `forfh` VM (`exec_mode: 'fork'`, `instances: 1`, `--max-old-space-size=140`, `max_memory_restart: '160M'`).
- Added `tests/app-wiring.test.ts` verifying end-to-end passive message/image/`status@broadcast` routing, queued raw media download, and zero outbound socket calls (`sendMessage`/`readMessages`/`sendPresenceUpdate`).
- Verified zero cross-layer seam leaks (`src/whatsapp/` has no DB/gatherer imports; `src/gatherer/` & `src/db/` have no Baileys imports) and verified `package-lock.json` resolves exclusively to official `@whiskeysockets/baileys@7.0.0-rc14`.

### Verification
- `npx tsc --noEmit` -> exit 0
- `npm run build` -> exit 0
- `npm run lint` -> exit 0
- `npm test` -> 10 files, 24/24 tests passed











## Live Self-Message Verification & Desktop Linked-Device Identity (2026-11-30)

- **Live passive gatherer check:** Verified during live local testing that self-chat (`fromMe`) text messages and an image attachment were recorded in SQLite (`messages` and `media_assets`) and the throttled `NORMAL` download queue fetched the raw image to `data/media/` (`DOWNLOADED`, 437,365 bytes) without sending replies or read receipts.
- **Desktop linked-device identity (`src/whatsapp/connection.ts`, `src/config.ts`, `src/index.ts`, `.env.example`):**
  - Replaced `Browsers.ubuntu('Chrome')` with configurable `[browserName, browserPlatform, '1.0.0']`, defaulting to `['Desktop', 'Desktop', '1.0.0']` via `WA_BROWSER_NAME` and `WA_BROWSER_PLATFORM`.
  - Why: `@whiskeysockets/baileys` (`7.0.0-rc14`) derives `companion.os = browser[0]` and `companion.platformType = PlatformType.DESKTOP` from `browser[1] = 'Desktop'` only during initial pairing registration (`generateRegistrationNode`), so changing from `Google Chrome (Ubuntu)` to `Desktop` also requires clearing `auth_state/` and re-scanning the QR code.
- **Verification:** `npx tsc --noEmit`, `npm run build`, `npm run lint`, and `npm test` (10 test files, 24 tests passing) all passed after updating `tests/config.test.ts` and `tests/whatsapp-connection.test.ts`.

---

## [2026-11-30] PHASE-1-COMPLETE: Full Verification Sign-Off & Phase 2 Handoff Marker

**Milestone Marker:** `PHASE-1-COMPLETE / READY-FOR-PHASE-2`

### End-to-End Verification Summary
- **Static & Automated Suite:**
  - `npx tsc --noEmit` -> exit 0
  - `npm run build` (`tsc`) -> exit 0 (`dist/` builds cleanly)
  - `npm run lint` (`eslint src tests`) -> exit 0
  - `npm test` (`vitest run`) -> `10 passed (10)` test files, `24 passed (24)` tests
- **Architecture, Passivity & Supply-Chain Audit:**
  - Zero cross-layer seam violations across `src/whatsapp/`, `src/db/`, and `src/gatherer/`.
  - Zero outbound/mutation calls (`sendMessage`, `readMessages`, `sendPresenceUpdate`, group mutations) in `src/`.
  - Official `"@whiskeysockets/baileys": "7.0.0-rc14"` exact pin; zero third-party Baileys forks; zero OCR/STT extractors.
  - Zero secrets/auth/DB/env files tracked in Git.
- **Live Personal Account Verification (`Desktop` Linked-Device Session):**
  - Re-paired local `auth_state/` using the `Desktop` identity (`WA_BROWSER_NAME=Desktop`, `WA_BROWSER_PLATFORM=Desktop`) and verified unattended reconnect without re-scanning QR (`creds.json` has `me.id` and `me.name` updated).
  - Verified live event gathering into `data/wa.sqlite` (`2188` contacts, `368` chats, `15` messages captured across self-chat/DM/system events) and throttled `NORMAL` raw media downloads (`2` downloaded files in `data/media/`, `0` errors).
  - Verified `npm run migrate` idempotency (`skipped=[001_initial.sql]`) and `npm run inspect -- accelerate 5` / `accelerate off` runtime flag toggling.

### Phase 2 Handoff Checklist (`READY-FOR-PHASE-2`)
1. **(Ops / Optional Before Coding Phase 2):** Push `main` to `origin`, deploy Phase 1 daemon to VM `forfh` under PM2 (`ecosystem.config.cjs`), and copy or re-pair `auth_state/` cleanly on `forfh` (never running local and VM sockets simultaneously on the same `auth_state`).
2. **Phase 2 Scope (`src/mcp/`, `src/actions/`):**
   - Implement MCP server tools (read/search threads with human-resolved names, ephemeral status buffer viewer, raw media file staging for AI multimodal inspection).
   - Implement owner-commanded Baileys action tools (send text/media/quotes/mentions, explicit `readMessages` only upon takeover/reply, reactions/edits/deletes, group management, `fetchMessageHistory` backfill).
   - Candidate `/swarm` partitioning: `src/mcp/` and `src/actions/` as separate worker modules adhering to `src/whatsapp/types.ts` seams.
3. **Resume Marker for Next Session:** Start next session with `PHASE-1-COMPLETE -> Lanjut Phase 2` and inspect `AGENTS.md`, `PRD.md`, `FRD.md`, and `WORKLOG.md`.

---

## [2026-11-30] Phase 2 — Skill Curation (`tool-design`, `waprib-action-safety`)

- Audited `D:\Projects\kumpulan-skills` and `D:\Projects\kumpulan-skills-mega` for Phase 2 (`src/mcp/`, `src/actions/`, `src/ipc/`).
- Installed adapted `tool-design` skill and authored project-specific `waprib-action-safety` skill in `.agents/skills/` covering strict two-step confirmation (`prepare -> confirm`), 3 MB hybrid media staging + max-1 concurrency semaphore, outbound media path sandbox, Unix Domain Socket IPC (`0o600`), rate limiting, and audit trails.
- Rejected generic/unrelated skills (`tool-use-guardian`, `agentic-actions-auditor`, `secure-workflow-guide`, `mcp-builder-ms`, `whatsapp-automation`, `whatsapp-cloud-api`).

## [2026-11-30] Phase 2 — Architecture & Spec Alignment (PRD, FRD, AGENTS)

- Confirmed all 4 Phase 2 architectural decisions before implementation:
  1. Strict Two-Step Action Gate (`waprib_prepare_action` -> `waprib_confirm_action`) + `WAPRIB_MCP_MODE` kill switch (`read_only` / `draft_only` / `full`).
  2. Hybrid `waprib_stage_media` threshold set at **3 MB (`3,145,728` bytes)** with mandatory **max-1 semaphore concurrency lock** so `forfh` (`~214 MiB` RAM, PM2 `160M`) never stacks multi-MB buffers/base64 strings in V8 heap.
  3. **Unix Domain Socket** IPC (`data/waprib.sock`, `0o600` on Linux; named pipe on Windows) between PM2 daemon and SSH MCP stdio process — zero TCP ports listening.
  4. Upgrade to `@modelcontextprotocol/server@2.4.0` + `zod ^4.2.0` first and re-verify the entire Phase 1 test suite before writing Phase 2 code.
- Updated `AGENTS.md`, `PRD.md`, `FRD.md` (`FR-07`–`FR-13`), and `.gitignore` (`*.sock`).

## [2026-11-30] Phase 2 — Dependency Upgrade (`@modelcontextprotocol/server@2.4.0`, `zod@4.6.7`)

- Upgraded `zod` from `3.24.2` to `4.6.7`, installed `@modelcontextprotocol/server@2.4.0` (exact pin) and `@modelcontextprotocol/client@2.4.0` (devDependency for in-memory MCP integration tests).
- Replaced deprecated `z.ZodIssueCode.custom` with `'custom'` in `src/config.ts`.
- Verified full Phase 1 verification gate post-upgrade (`npx tsc --noEmit`, `npm run build`, `npm run lint`, `npm test`: 10 files, 24/24 tests passing).

## [2026-11-30] Phase 2 Module 1: Migration `002_phase2_actions.sql` & `ActionAuditStore`

- Added `migrations/002_phase2_actions.sql` introducing `pending_actions`, `action_audit_logs`, `tool_audit_logs`, and lookup indexes for contact/chat search.
- Implemented `src/actions/audit-store.ts` (`ActionAuditStore`) using write transactions, `timingSafeEqual` token hash verification, `payload_sha256` integrity validation, single-use claim transitions, expiry handling, rate-limit claim release, and tool/action audit trails.
- Verification: `npx tsc --noEmit`, `npm run lint`, and `npm test` (11 files, 26/26 tests passing).

## [2026-11-30] Phase 2 Module 2: `WhatsAppActionPort`, `BaileysActions` & `EphemeralStatusBuffer.getByKey`

- Extended `src/whatsapp/types.ts` with `WhatsAppActionPort` and `StatusBufferPort` contracts so `src/actions/`, `src/ipc/`, and `src/mcp/` never depend on Baileys internals.
- Implemented `src/whatsapp/actions.ts` (`BaileysActions`) wrapping `@whiskeysockets/baileys@7.0.0-rc14`: quoted/mentioned/typing/markRead text & streaming media `{ url }` uploads (including VN `ptt`), forward, edit, delete for everyone, react, poll, group management, `chatModify`, block/unblock, `onWhatsApp`, profile bio/picture lookup, `status@broadcast` posting, and `fetchMessageHistory`.
- Added `getByKey` lookup to `src/gatherer/status-buffer.ts` for on-demand status media staging.
- Verification: `npx tsc --noEmit`, `npm run lint`, and `npm test` (12 files, 30/30 tests passing); `rg` seam check returned 0 cross-layer imports in `src/whatsapp/`.

## [2026-11-30] Phase 2 Module 3: `ReadRepository` (`src/gatherer/read-repository.ts`)

- Implemented `ReadRepository` for read-only MCP queries and ActionGate lookups: disambiguated `resolveContact` (saved name ranking + Indonesian `08xx` <-> `628xx` + `@lid` resolution), paginated `listChats`, chronological `readMessages` enriched with quote/edit/delete/reactions/media metadata, `searchMessages`, `getMediaAsset`, `getGroupInfo`, and `getChatLastMessages`.
- Used indexed batch `IN (...)` lookups for contact & reaction resolution rather than `OR` multi-table joins.
- Verification: `npx tsc --noEmit`, `npm run lint`, and `npm test` (13 files, 32/32 tests passing).

## [2026-11-30] Phase 2 Module 4: Two-Step `ActionGate`, Path Sandbox, Rate Limiter & `ActionService`

- Extended `src/config.ts` with `mcp` (`WAPRIB_MCP_MODE`, 3 MB `stageInlineMaxBytes`, `stageDir`, `outboundMediaDir`), `ipc` (`WA_IPC_SOCKET_PATH` UDS/Windows named pipe), and `actions` (`confirmTtlSeconds`, `minCooldownMs`, `maxPerMinute`).
- Implemented `src/actions/rate-limiter.ts` (`ActionRateLimiter`), `src/actions/path-sandbox.ts` (`resolveSafeOutboundPath`), `src/actions/schemas.ts`, `src/actions/gate.ts` (`ActionGate`), and `src/actions/service.ts` (`ActionService`).
- Enforced strict Two-Step Confirmation (`prepare -> confirm` with `timingSafeEqual` token hash, immutable payload SHA-256, `read_only` / `draft_only` / `full` kill switch, pre-execution path re-verification, non-burning rate-limit handling, and atomic status media download to `data/staged/status/`).
- Verification: `npx tsc --noEmit`, `npm run lint`, and `npm test` (14 files, 35/35 tests passing); zero Baileys/MCP/handler imports inside `src/actions/`.

## [2026-11-30] Phase 2 Module 5: Unix Domain Socket / Named Pipe IPC (`src/ipc/`)

- Defined transport-agnostic `DaemonIpcPort` and `IpcRemoteError` in `src/ipc/protocol.ts`.
- Implemented `DaemonIpcServer` (`src/ipc/server.ts`) and `DaemonIpcClient` (`src/ipc/client.ts`) over local Unix Domain Socket (`data/waprib.sock`, `0o600` on Linux, probing stale sockets cleanly and unlinking on shutdown) / Windows Named Pipe, with zero listening TCP ports.
- Verification: `npx tsc --noEmit`, `npm run lint`, and `npm test` (15 files, 37/37 tests passing); zero MCP SDK or Baileys imports in `src/ipc/`.

## [2026-11-30] Phase 2 Module 6: MCP SDK v2 Server, 3 MB Hybrid Staging & Audit Logging (`src/mcp/`)

- Implemented `MediaStageService` (`src/mcp/media-stage.ts`) enforcing a strict **3 MB (`3,145,728` bytes)** hybrid threshold (`<= 3 MB` inline `ImageContent` / `EmbeddedResource`; `> 3 MB` stream-hashed & OS-copied to `data/staged/` with `scp` guide) behind a FIFO async mutex (`maxObservedConcurrency === 1`).
- Implemented `runWithToolAudit` (`src/mcp/audit-helper.ts`) recording redacted args (`confirmation_token` -> `[REDACTED]`) and latency into `tool_audit_logs`.
- Implemented 10 read-only tools (`src/mcp/tools/read-tools.ts`), 4 strict two-step action gate tools (`src/mcp/tools/action-tools.ts`), and MCP SDK v2 stdio entrypoint (`src/mcp/server.ts`).
- Verification: `npx tsc --noEmit`, `npm run lint`, and `npm test` (16 files, 39/39 tests passing); zero stdout writes or Baileys socket ownership inside `src/mcp/`.

## [2026-11-30] Phase 2 Module 7: App Integration, Pool Timeout Fix & `PHASE-2-COMPLETE`

- Wired `BaileysActions`, `ReadRepository`, `ActionAuditStore`, `ActionRateLimiter`, `ActionService`, `ActionGate`, and `DaemonIpcServer` into `src/index.ts` (keeping `src/gatherer/handler.ts` strictly isolated from `src/actions/`) with idempotent shutdown (`stop()`).
- Fixed SQLite multi-connection pooling bug in `src/db/client.ts` by passing `timeout` directly to `@libsql/client`'s `createClient({ url, timeout })` so every pooled connection inherits `busy_timeout = 5000ms` instead of failing immediately with `SQLITE_BUSY_SNAPSHOT`.
- Added `"mcp"`, `"mcp:dev"`, and `"bin": { "waprib-mcp": "dist/mcp/server.js" }` in `package.json`, updated `.env.example`, and added `tests/app-phase2-wiring.test.ts`.
- Verified live compiled daemon (`dist/index.js`) <-> local IPC <-> compiled MCP stdio (`dist/mcp/server.js`) end-to-end (`CONNECTED`, `14` tools, inline `image/jpeg` staging, `draft_only` kill-switch enforcement, and clean draft cancellation).

**Milestone Marker:** `PHASE-2-COMPLETE / READY-FOR-DEPLOY-AND-PHASE-3`

## [2026-11-30] Phase 2 Enhancement: Server-Level MCP `instructions`

- Populated `McpServer(..., { instructions: WAPRIB_MCP_INSTRUCTIONS })` in `src/mcp/server.ts` so every connecting MCP client receives explicit operational workflow rules (prompt-injection defense, `waprib_resolve_contact` before acting, mandatory `waprib_prepare_action -> waprib_confirm_action`, `WAPRIB_MCP_MODE` kill-switch behavior, 3 MB hybrid media staging, and passive read semantics).
- Updated `tests/mcp-server.test.ts` to assert `mcpClient.getInstructions()`.
- Verified `npx tsc --noEmit`, `npm run build`, `npm run lint`, and `npm test` (17 files, 40/40 tests passing).

## [2026-11-30] `forfh` RAM Audit & Real-World E2E Test Baseline

### Actual `forfh` VM Snapshot (Read-Only SSH Audit)
- **Physical RAM:** `892 MiB` total (`719 MiB` used, `69 MiB` free, `269 MiB` buff/cache, **`172 MiB` available**).
- **Swap:** `/swapfile` `8 GiB` already active (`1,047 MiB` used, `7,144 MiB` free); `/` disk `38 GiB` free of `61 GiB`.
- **Top Active Consumers:** Antigravity `language_server` + sidecar (`~111.2 MiB`), `wa-gateway` (`~84.8 MiB`), `flashpeak-bot` + `esbuild`/`tsx` (`~71.1 MiB`), `kontrakpaham` + `npm` (`~44.5 MiB`), `PM2` (`~39.1 MiB`), `forfh` + `npm` (`~36.2 MiB`), `verax-media` (`~31.3 MiB`), `fail2ban` (`~31.1 MiB`), `webhook` (`~27.0 MiB`), `flashpeak-media` (`~22.1 MiB`), OS/nginx/multipath/WALinuxAgent.

### Real-World Local E2E Test Baseline (Two-Step `prepare -> confirm` on Real Group Target)
- **Actions Verified (`10/10` PREPARED + EXECUTED, `25/25` `tool_audit_logs` OK):**
  - Read: `get_status_overview` (`23 ms`), `resolve_contact` (`9 ms`), `get_group_info` live (`401 ms`, 8 members).
  - Outbound (`confirmMs`): `send_presence` composing/paused (`7 ms` / `7 ms`), `send_text` (`1,059 ms`), `edit_message` (`337 ms`, verified `isEdited=true`), `send_text` reply/quote + typing (`1,164 ms`, verified `replyToKey`), `send_reaction` (`342 ms`), `send_media` PNG (`1,271 ms`, queued `PENDING_DOWNLOAD`), and `delete_message` x3 (`335–338 ms`, verified `isDeleted=true`).
- **Observed Local RAM Footprint:**
  - `dist/index.js` daemon: `93.89 MB` RSS idle (`98.30 MB` private, startup peak `127.86 MB`) -> `106.69 MB` after `send_media` -> `108.23 MB` RSS final (`112.20 MB` private).
  - `dist/mcp/server.js` stdio: `88.47 MB` RSS initially (`78.73 MB` private) -> `74.18 MB` RSS final (`46.74 MB` private); loads duplicate `@libsql/client` (`~19 MB`) + `@modelcontextprotocol/server`/`zod` (`~24 MB` over bare Node `33.11 MB`).
- **Observed Quirks Flagged (Not Patched Mid-Test):**
  - `fromMe` group reaction stored `reactor_jid` as group JID rather than self JID (`normalizeReactionEvent` fallback when `participant` is omitted on `fromMe`).
  - `get_group_info(refresh_from_wa=true)` does not persist fetched participants back into SQLite `group_participants`.
  - `.env` reverted to `WAPRIB_MCP_MODE=draft_only` after testing.

### Real-World Local E2E Re-Run Baseline (Corrected Target Group, UTF-8 Verified)
- **Actions Verified (`10/10` PREPARED + EXECUTED, `25/25` `tool_audit_logs` OK, `0` errors):**
  - Read: `get_status_overview` (`26 ms`), `resolve_contact` (`10 ms`), `get_group_info` live (`411 ms`, 13 participants).
  - Outbound (`confirmMs`): `send_presence` composing/paused (`9 ms` / `8 ms`), `send_text` (`1,154 ms`), `edit_message` (`393 ms`, verified `isEdited=true`), `send_text` reply/quote + typing delay `800 ms` (`1,185 ms`, verified `replyToKey`), `send_reaction` UTF-8 `✅` (`947 ms`), `send_media` PNG `1,790 B` (`1,185 ms`, `hasMedia=true`), and `delete_message` x3 (`378–398 ms`, verified `isDeleted=true`).
- **Observed Local RAM Footprint:**
  - `dist/index.js` daemon: `92.22 MB` RSS idle (`98.52 MB` private, peak `124.53 MB`) -> `92.66 MB` after reads -> `96.84 MB` after text -> `107.85 MB` after `send_media` -> `109.09 MB` RSS final (`112.91 MB` private).
  - `dist/mcp/server.js` stdio (`mcpConnectMs: 264 ms`): `87.95 MB` RSS initially (`78.18 MB` private) -> `89.03 MB` after reads -> `72.37 MB` after text -> `72.56 MB` after `send_media` -> `74.01 MB` RSS final (`46.55 MB` private).
- **Notes Verified:**
  - UTF-8 emoji (`✅`) and em-dash (`—`) transmitted and stored cleanly without mojibake when piped via UTF-8 stdio (`$OutputEncoding` / UTF-8 file read); the earlier `?` character was caused by Windows-1252 PowerShell piping in the test harness, not `waprib`.
  - Confirmed the same `reactor_jid` group-JID fallback on `fromMe` group reactions (`reactors` resolved to group display name instead of self JID).
  - `.env` reverted to `WAPRIB_MCP_MODE=draft_only`; no background daemon left running.

## [2026-11-30] RAM Optimization (Thin-Client MCP + Heap Limits + Idle Timeout) & Two Bug Fixes

- **MCP Thin-Client Refactoring (Zero `@libsql/client` / `src/db/` in MCP process):**
  - Added typed IPC read & audit routes in `src/ipc/` (`GET /archive/stats`, `POST /read/{resolve-contact,list-chats,messages,search-messages,media-asset,group-info}`, `POST /audit/tool`).
  - Removed all `createDbClient`, `runMigrations`, `ReadRepository`, `GathererStore`, and `ActionAuditStore` imports from `src/mcp/`, routing read queries, media-asset lookups (`MediaStageService` `assetLookup`), and `tool_audit_logs` strictly over daemon UDS / named pipe IPC (`tests/app-phase2-wiring.test.ts` verified full IPC E2E).
- **V8 Heap Caps & MCP Idle Auto-Exit:**
  - Set `--max-old-space-size=110` on daemon (`ecosystem.config.cjs`, `package.json` `start:prod`) and `--max-old-space-size=64` on MCP stdio (`package.json` `mcp`, `mcp:dev`).
  - Added configurable idle timeout (`WAPRIB_MCP_IDLE_TIMEOUT_MS`, default `300000` ms; `0` disables) in `src/mcp/server.ts` tracking active JSON-RPC messages and in-flight tool calls so forgotten idle MCP sessions exit cleanly without dropping active work.
  - Updated `PRD.md`, `FRD.md`, `src/config.ts`, and `.env.example`.
- **Bug Fix — `fromMe` Group Reaction Attribution (`f8f07a5`):**
  - Added `WhatsAppConnection.getSelfJid()` and shared `resolveReactorJid()` helper in `src/whatsapp/normalizer.ts` checking `msg.participant` and `selfJid` (`'me'` fallback) so `fromMe` group/DM reactions never store `@g.us` or target-message authors as `reactor_jid`.
- **Bug Fix — `group_participants` Persistence on Live Fetch:**
  - Normalized participant `lid`/`phoneNumber` fields in `src/whatsapp/actions.ts`, added `GathererStore.upsertLiveGroupMetadata()` (updating `chats`, `group_participants`, and LID-PN contact mappings), and wired `persistGroupMetadata` into IPC `POST /query/group-metadata`.
- **Post-Optimization Verification & Real Local RAM Re-Measurement (`node --max-old-space-size=110` + `64`, `draft_only`):**
  - Verification gates: `npx tsc --noEmit`, `npm run build`, `npm run lint`, `npm test` (`17/17` files, `43/43` tests passing), `SEAM_VIOLATIONS=0`, and zero `@libsql/client` / `src/db/` runtime imports in `dist/mcp/`.
  - Real `Get-Process` RAM benchmark (before vs after):
    - Daemon `dist/index.js`: `89.50–93.30 MB` RSS (`95.19–98.41 MB` private, peak `121.05 MB` vs `124.53 MB` prior) standalone -> `93.34–94.53 MB` RSS (`98.50–99.88 MB` private) after MCP reads/staging (`109.09 MB` RSS prior, `-14.6 to -15.8 MB` saved).
    - Thin-client MCP `dist/mcp/server.js`: `74.83–75.06 MB` RSS (`52.67–52.82 MB` private) connected (`87.95 MB` RSS prior, `-13 MB` at connect) -> `76.24–76.72 MB` RSS (`85.97–86.48 MB` private) after tool calls & inline image staging. Breakdown shows Windows `node` base is `43.92 MB` RSS and `@modelcontextprotocol/server@2.4.0` + `zod` + schemas account for `~25 MB`.
    - Combined active total: `164.33–171.25 MB` RSS (`180.17–183.10 MB` prior), dropping back to `~90–94 MB` RSS standalone once MCP idle timeout triggers (`0.96 s` verified with `800 ms` test override).
  - Real WA group sync verified (`waprib_get_group_info(refresh_from_wa=true)` `13` participants -> immediate `refresh_from_wa=false` returned `13` persisted participants from SQLite); `10/10` MCP tool calls recorded `OK` in `tool_audit_logs` via IPC.

## [2026-11-30] `forfh` Process Cleanup & Real-World Personal DM E2E Verification

- **`forfh` VM Headroom & Process Hygiene (`free -m`):**
  - Terminated persistent Antigravity Hub `language_server` + `sidecar_sdk` + `agy-keeper` watchdog (confirmed zero systemd/cron/PM2 autostart) and orphaned `show-qr.cjs`, raising VM physical RAM available from `185 MiB` (`172 MiB` initial audit) to **`364 MiB` available** (`528 MiB` used, `898 MiB` swap used).
  - Migrated active media service cleanly under PM2 ownership (patched PM2 fork detection using `process.env.pm_exec_path`, restarted PM2 process, verified listening on loopback port + `/health` `ok` + zero errors in consumer bot logs). Left active VPN systemd API intact.
- **Real-World DM E2E Test (`waprib_check_whatsapp_number` -> full two-step write suite -> delete):**
  - Verified recipient registration via `waprib_check_whatsapp_number` (`388 ms`, `exists=true`), profile fetch (`560 ms`), and contact lookup (`11 ms`).
  - Executed `10/10` two-step actions (`PREPARED: 10`, `EXECUTED: 10`, `27/27` `tool_audit_logs` OK, `0` errors): `send_presence` composing/paused (`6 ms`/`4 ms`), `send_text` (`895 ms`), `edit_message` (`9 ms`, `isEdited=true`), `send_text` reply/quote + `typing_delay_ms: 800` (`819 ms`, `replyToKey` verified), `send_reaction` `✅` (`11 ms`), `send_media` PNG (`834 ms`, `hasMedia=true`), and `delete_message` x3 (`6–9 ms`, `isDeleted=true`).
  - Verified Bug Fix #1 live in SQLite `message_reactions`: `fromMe` reaction stored the owner's self PN JID in `reactor_jid` and resolved cleanly to the owner's display label instead of the DM peer or group JID.
  - Observed RAM with `node --max-old-space-size=110` + `--max-old-space-size=64` across full write suite: daemon `93.17 MB` idle (`127.37 MB` startup peak) -> `106.80 MB` RSS final; MCP `75.23 MB` connect -> `63.34–65.50 MB` RSS active (`37.48–38.71 MB` private); combined active total `160.02–172.30 MB` RSS.
  - `.env` reverted to `WAPRIB_MCP_MODE=draft_only`; local daemon stopped.

## [2026-11-30] Production Deploy to `forfh` & SSH Thin-Client MCP Verification

- **PM2 Entrypoint Fix (`7674128`):** Fixed `isMainEntrypoint()` in `src/index.ts` (and tested in `tests/app-wiring.test.ts`) to match `process.env.pm_exec_path` alongside `process.argv[1]` so PM2 fork mode (`ProcessContainerFork.js`) executes the daemon cleanly (`17/17` files, `44/44` Vitest tests passing).
- **Zero-Conflict Session Cutover (`auth_state/`):**
  - Confirmed zero local node daemons running, transferred all `5,244` files in `auth_state/` over encrypted `scp` (`creds.json` SHA-256 verified identical, `chmod 700` dir / `chmod 600` files), archived local folder to `auth_state.migrated-to-forfh`, and isolated local `.env` `WA_AUTH_STATE_DIR=auth_state_local_isolated`.
  - Started `waprib-gatherer` on `forfh` via `ecosystem.config.cjs` (`--max-old-space-size=110`, `max_memory_restart: 160M`, `WAPRIB_MCP_MODE=draft_only`, `WA_SYNC_FULL_HISTORY=false`, `WA_CAPTURE_HISTORY_MESSAGES=false`) and saved PM2 list; reconnected to WhatsApp (`LIVE_ONLY`) with zero QR/pairing prompt, listening strictly on UDS `data/waprib.sock` (`0o600`, zero TCP ports).
- **Laptop -> `forfh` SSH MCP Verification & Linux RAM:**
  - Configured `"waprib"` in local Antigravity `mcp_config.json` (`ssh -T -o BatchMode=yes forfh "cd /home/azureuser/waprib && exec node --max-old-space-size=64 dist/mcp/server.js"`).
  - Verified read-only MCP over SSH (`mcpConnectMs: 2069 ms`, `14` tools, server instructions present): `waprib_get_status_overview` (`127 ms`), `waprib_list_chats` (`102 ms`), `waprib_resolve_contact` (`103 ms`), and `waprib_list_statuses` (`101 ms`) all succeeded cleanly with zero leftover remote MCP processes after disconnect.
  - Observed actual Linux RAM on `forfh`: `waprib-gatherer` `129,824–129,908 KB` (~`126.9 MiB` RSS), active SSH MCP `85,092 KB` (~`83.1 MiB` RSS); `free -m` reports **`283 MiB` available** while both active and **`298 MiB` available** at standby (compared against `364 MiB` pre-deploy baseline).



