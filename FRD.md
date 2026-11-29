# FRD — Phase 1 Functional & Technical Specification (`waprib`)

**Version:** 1.0  
**Scope:** Phase 1 Passive Gatherer, Storage, & Throttled Media Download Queue  
**Target Package:** `@whiskeysockets/baileys@7.0.0-rc14` (official npm package, exact pin)

---

## 1. Architecture & Seam Boundaries

Phase 1 decomposes into four strictly decoupled modules so each can be tested in isolation and developed independently in future `/swarm` workflows:

```text
Baileys 7 Socket ──▶ [src/whatsapp/] ──(Normalized types)──▶ [src/gatherer/] ──▶ [src/db/] (SQLite)
                       (No SQLite!)                             │                    (No WA logic!)
                                                                ├── media-storage.ts (Raw disk files)
                                                                ├── download-queue.ts (Throttled worker)
                                                                └── status-buffer.ts (24h RAM TTL)
```

### Seam Rules
- `src/whatsapp/` knows Baileys `7.0.0-rc14` protos/socket ONLY; emits `NormalizedMessage`, `NormalizedContact`, `NormalizedChat`, `NormalizedGroup`, `NormalizedReaction`, `NormalizedCall`, `NormalizedMessageEdit`, `NormalizedMessageDelete`, `NormalizedStatusUpdate`. Zero SQLite/DB imports.
- `src/db/` manages libSQL client creation, SQLite PRAGMAs (`journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`), and ordered `.sql` migrations. Zero WhatsApp/domain logic.
- `src/gatherer/` consumes `src/whatsapp/types.ts` interfaces and `Client` from `@libsql/client`; orchestrates persistence, raw disk storage, status buffering, and throttled downloads.
- `src/config.ts` validates `.env` with Zod at startup.
- `src/index.ts` wires dependencies and handles `SIGINT`/`SIGTERM` graceful shutdown.

---

## 2. Functional Requirements (Phase 1)

### FR-01: Isolated Baileys v7 Connection (`src/whatsapp/connection.ts`)
1. Pin `"@whiskeysockets/baileys": "7.0.0-rc14"` exactly in `package.json`.
2. Fetch protocol version dynamically via `await fetchLatestBaileysVersion()` before `makeWASocket()`, falling back to a logged static tuple only on network failure.
3. Persist credentials in a project-dedicated `WA_AUTH_STATE_DIR` (default `./auth_state`, `mode 0o700`) via `useMultiFileAuthState` wrapped with `makeCacheableSignalKeyStore` (for v7 `lid-mapping`, `device-list`, `tctoken`).
4. Support both QR rendering (`qrcode-terminal` via `connection.update` `qr` event — `printQRInTerminal` is removed in v7) and Pairing Code (`sock.requestPairingCode(phone)` when configured).
5. Enforce silent passive flags:
   - `markOnlineOnConnect: false`
   - `emitOwnEvents: true` (captures `fromMe` messages sent from primary phone/linked devices)
   - No calls to `sendMessage`, `readMessages`, `sendPresenceUpdate('composing')`, or group mutation methods anywhere in Phase 1.
6. Reconnect with exponential backoff + jitter; halt permanently on `DisconnectReason.loggedOut` (`401`).

### FR-02: Sync Mode — Live-Only Default vs Throttled History (`src/whatsapp/connection.ts`, `src/gatherer/handler.ts`)
Verified against Baileys `7.0.0-rc14` source (`Socket/socket.ts`, `Socket/chats.ts`, `Utils/process-message.ts`, `Utils/validate-connection.ts`):
1. **Default Mode (`WA_SYNC_FULL_HISTORY=false`, `WA_CAPTURE_HISTORY_MESSAGES=false`):**
   - `syncFullHistory: false` prevents requesting `HistorySyncType.FULL` during device registration.
   - `shouldSyncHistoryMessage` permits only lightweight identity/bootstrap sync types (`INITIAL_BOOTSTRAP`, `PUSH_NAME`, `NON_BLOCKING_DATA`) and rejects `FULL`, `RECENT`, `ON_DEMAND`, and `INITIAL_STATUS_V3`. *(Disabling all sync types triggers Baileys' `DANGER` warning and blocks initial LID-PN Signal mappings.)*
   - In `handler.ts`, when `captureHistoryMessages === false`, `messaging-history.set` persists **only** `contacts`, `chats`, and `lidPnMappings`, and discards historical `messages` so SQLite `messages` & `media_assets` remain 100% Live-Only.
2. **History Sync Mode (when explicitly enabled later via `WA_SYNC_FULL_HISTORY=true` & `WA_CAPTURE_HISTORY_MESSAGES=true`):**
   - Permits `FULL` and `RECENT` in `shouldSyncHistoryMessage` and persists historical `messages` in SQLite chunks (`source = 'HISTORY_SYNC'`).
   - All media attached to historical messages MUST be queued as `PENDING_DOWNLOAD` (`priority = 0`) and NEVER downloaded synchronously inside the sync event.

### FR-03: Message, Identity & Event Normalization (`src/whatsapp/normalizer.ts`, `src/gatherer/handler.ts`)
1. Unwrap nested v7 containers via `normalizeMessageContent()` (`ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `documentWithCaptionMessage`, `editedMessage`, `associatedChildMessage`, `groupStatusMessage`, `groupStatusMessageV2`) while capturing `is_view_once`, `is_ephemeral`, and `is_edited` wrapper flags beforehand.
2. Capture ALL DM and Group chats, including `fromMe` (`is_from_me = 1`).
3. Ignore `@newsletter` and non-status `@broadcast` JIDs; route `status@broadcast` exclusively to the ephemeral buffer (FR-04).
4. Normalize PN/LID addresses using `jidNormalizedUser()` and preserve `sender_alt_jid` from `key.participantAlt` / `key.remoteJidAlt`, plus `contacts.upsert`, `contacts.update`, `lid-mapping.update`, `chats.upsert`, `chats.update`, `groups.upsert`, `groups.update`, and `group-participants.update`.
5. Normalize and persist:
   - `TEXT`, `IMAGE`, `VIDEO`, `AUDIO`, `DOCUMENT`, `STICKER`, `LOCATION`, `CONTACT`, `POLL`, `REACTION`, `SYSTEM`, `OTHER`
   - Reply/quote context (`reply_to_key`, `quoted_sender_jid`, `quoted_text`)
   - Message edits (`messages.update` / `editedMessage` -> update `text_body`, `is_edited = 1`, `edited_at`)
   - Message deletions (`messages.delete` / `protocolMessage` REVOKE -> soft-mark `is_deleted = 1`, `deleted_at` without deleting the historical row)
   - Reactions (`messages.reaction` -> upsert `message_reactions`)
   - Call events (`call` -> insert `call_logs`)

### FR-04: Ephemeral Status Buffer (`src/gatherer/status-buffer.ts`)
1. Messages arriving on `status@broadcast` are stored ONLY in an in-memory ring buffer with a 24-hour TTL and bounded max entry count (e.g., 500 entries).
2. Auto-prune expired entries lazily on insert/read and optionally on a light periodic sweep.
3. Never write `status@broadcast` messages to SQLite or download their media to disk during Phase 1.

### FR-05: Raw Media Storage & Throttled Download Job Queue (`src/whatsapp/media-download.ts`, `src/gatherer/media-storage.ts`, `src/gatherer/download-queue.ts`)
1. **No Extractors:** Save raw binary bytes untouched to `data/media/YYYY-MM/<asset_id>.<ext>` (safe MIME-derived or sanitized extension). Compute `sha256` and `actual_byte_size`. Never parse PDFs, run OCR, or transcribe audio.
2. **Bounded Download Guard:** Enforce per-file timeout (default `25000 ms`) and max byte limits (photo/audio/document/sticker `<= 15 MiB`, video `<= 25 MiB`) both on declared `fileLength` before download and actual buffer length after download.
3. **Persistent Queue & Shared Throttle Rate:**
   - Every incoming media message (`LIVE` or `HISTORY_SYNC`) is inserted idempotently into `media_assets` with `download_status = 'PENDING_DOWNLOAD'` (or `SKIPPED_TOO_LARGE` immediately if `declared_byte_size > maxBytes`).
   - `LIVE` gets `priority = 10`; `HISTORY_SYNC` gets `priority = 0`.
   - **CRITICAL INVARIANT:** `priority` affects **only** SQL claim order (`ORDER BY priority DESC, created_at ASC`). Both `LIVE` and `HISTORY_SYNC` run through the **exact same throttled batch scheduler**:
     - **Normal Mode (Default):**
       - Batch size: random integer in `[5, 15]` (configurable, default `5..15`).
       - Intra-batch delay between files: random integer in `[1000, 5000] ms` (`1–5s`).
       - Inter-batch delay: random integer in `[30000, 240000] ms` (`30s–4m`).
     - **Manual Accelerate Mode (`accelerate_until` in `runtime_flags`):**
       - Activated ONLY via explicit manual action (CLI flag/command setting `runtime_flags.accelerate_until` to a future ISO timestamp; never auto-triggered).
       - Batch size: random integer in `[20, 35]`.
       - Intra-batch delay: random integer in `[400, 1200] ms`.
       - Inter-batch delay: random integer in `[5000, 15000] ms`.
       - Randomization MUST remain strictly positive (`> 0 ms`); zero-delay instant bursts are forbidden.
       - Automatically reverts to Normal Mode once `Date.now() >= Date.parse(accelerate_until)`.
4. **Retries & Crash Recovery:**
   - Claim jobs atomically (`PENDING_DOWNLOAD` -> `DOWNLOADING`, setting `locked_at`).
   - On startup, recover stale/interrupted `DOWNLOADING` rows back to `PENDING_DOWNLOAD`.
   - Retry transient failures up to `maxAttempts` (default 3) with backoff; mark terminal failures (`SKIPPED_TOO_LARGE`, `TIMEOUT`, `EXPIRED`, `FAILED`).

### FR-06: SQLite Schema & Idempotency (`migrations/001_initial.sql`, `src/gatherer/store.ts`)
- Tables: `_migrations`, `contacts`, `chats`, `group_participants`, `messages`, `media_assets`, `message_reactions`, `call_logs`, `runtime_flags`.
- Idempotency enforced by composite `UNIQUE (chat_jid, provider_message_key)` on `messages` and `media_assets` (and composite PK on `message_reactions`).
- Read-only CLI `src/cli/inspect.ts` displays table counts, queue status breakdown, current mode (`NORMAL` vs `ACCELERATED`), and latest messages, plus an explicit subcommand to toggle/clear manual accelerate mode (`accelerate <minutes>` / `accelerate off`).
