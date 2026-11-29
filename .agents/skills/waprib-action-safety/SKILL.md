---
name: waprib-action-safety
description: Mandatory Phase 2 security, anti-ban, memory, and explicit-approval architecture rules for `waprib` MCP and WhatsApp action modules (`src/mcp/`, `src/actions/`, `src/ipc/`).
---

# `waprib` Phase 2 Action Safety & Guardrails

Read alongside `AGENTS.md`, `PRD.md`, and `FRD.md` before modifying `src/mcp/`, `src/actions/`, `src/ipc/`, or `src/whatsapp/actions.ts`.

## 1. Zero Autonomous Execution (Architectural Isolation)

- `src/gatherer/` MUST NEVER import `src/actions/` or `src/whatsapp/actions.ts`. Incoming WhatsApp messages (`messages.upsert`) can only persist to SQLite and RAM `EphemeralStatusBuffer`; they can never trigger replies, reads, or mutations directly.
- Every outbound/mutating WhatsApp operation MUST flow through the **Two-Step Action Gate** (`src/actions/gate.ts`):
  1. **Prepare (`waprib_prepare_action`):** Resolves and validates inputs, verifies path/rate constraints, freezes an immutable payload + SHA-256 digest + random one-time `confirmation_token` + short TTL (5m) in SQLite `pending_actions`, and returns a clear human-readable preview (`AWAITING_CONFIRMATION`). Zero WhatsApp side effects occur here.
  2. **Confirm (`waprib_confirm_action`):** Re-validates mode kill-switch, token match (`timingSafeEqual`), TTL, single-use consumption (`status = 'PENDING'` atomic claim), and rate limiter before calling `WhatsAppActionPort`.
- Respect `WAPRIB_MCP_MODE`:
  - `read_only`: reject both `prepare` and `confirm` mutating operations.
  - `draft_only`: permit `prepare`, block `confirm` execution.
  - `full`: permit `prepare` + `confirm` upon explicit user approval.

## 2. Outbound Media Path Sandbox (Prompt-Injection Defense)

Before `send_media` reads any local file path:
- Canonicalize with `fs.realpathSync()` (after verifying file exists and is a regular file, not directory/FIFO/device).
- Verify real path stays strictly inside configured allowlisted directories (`WAPRIB_OUTBOUND_MEDIA_DIR`, `data/staged/`) using `path.relative()` boundary checks (`!rel.startsWith('..') && !path.isAbsolute(rel)`).
- Explicitly deny `.env*`, `auth_state*`, `*.sqlite*`, `*.db*`, `*creds.json*`, and `PAIRING_*`.

## 3. Low-RAM Media Staging Guard (`forfh` ~214 MiB Free RAM / 160M PM2 Cap)

- Hybrid threshold in `waprib_stage_media` is strictly **3 MB (`3,145,728` bytes)**:
  - `<= 3 MB`: return inline MCP `ImageContent` (images/stickers) or `EmbeddedResource` blob (`audio/doc/small media`) plus metadata & SHA-256.
  - `> 3 MB`: stage via streaming/OS `copyFile` to `data/staged/` (never `readFile` + `toString('base64')` on multi-MB video/docs in RAM) and return `forfh` path, SHA-256, byte size, and ready-to-run `scp` command.
- **Mandatory Concurrency Semaphore:** Serialize heavy media staging/encoding behind a max-1 async lock so concurrent `stage_media` calls never allocate overlapping multi-MB buffers/base64 strings in V8 heap.

## 4. Unix Domain Socket IPC & Stdio Hygiene

- Only the PM2 daemon (`dist/index.js`) owns `auth_state/` and the Baileys `WASocket`.
- Local IPC uses Unix Domain Socket on Linux (`data/waprib.sock`, `chmod 0o600`, zero listening TCP ports) or named pipe on Windows (`\\.\pipe\waprib-ipc`).
- Inside `src/mcp/` (stdio transport over SSH), NEVER write logs to `process.stdout` (`stdout` is strictly JSON-RPC). Route diagnostics to `process.stderr` and SQLite audit tables.

## 5. Anti-Ban Rate Limiting & Immutable Audit Trail

- Enforce positive minimum inter-action delay and per-minute burst caps in `src/actions/rate-limiter.ts`.
- Log every tool call in `tool_audit_logs` and every prepared/confirmed/failed action in `action_audit_logs` without storing plaintext secrets or raw confirmation tokens in audit logs.
