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


---

## 3. Phase 2 Functional & Technical Specification (`FR-07` – `FR-13`)

### FR-07: Single-Socket Topology, Thin-Client MCP & Unix Domain Socket IPC (`src/ipc/`, `src/index.ts`, `src/mcp/server.ts`)
1. **Sole Socket & SQLite Owner:** Only the PM2 daemon (`dist/index.js`, `--max-old-space-size=110`) opens `auth_state/`, calls `makeWASocket()`, and holds `@libsql/client`. The SSH-invoked MCP stdio process (`dist/mcp/server.js`, `--max-old-space-size=64`) is a DB-free thin client with configurable idle timeout (`WAPRIB_MCP_IDLE_TIMEOUT_MS`, default `300000` ms).
2. **Local IPC Transport:**
   - Daemon exposes a local HTTP-over-socket server via Node's `node:http`:
     - Linux (`forfh`): Unix Domain Socket at `WA_IPC_SOCKET_PATH` (default `data/waprib.sock`) with file mode `0o600` (owner read/write only) and **zero listening TCP ports**.
     - Windows (local dev/tests): named pipe (`\\.\pipe\waprib-ipc-<hash>` or configured path).
   - On daemon startup, stale inactive Unix sockets are probed/unlinked safely; if another live daemon already responds on the socket, startup fails fast rather than colliding on `auth_state/`.
   - Graceful `SIGINT`/`SIGTERM` shutdown closes the IPC server and unlinks the Unix socket file.
3. **IPC Endpoints (Internal Typed JSON Protocol):**
   - `GET /health`, `GET /archive/stats`, `GET /statuses`, `GET /actions/pending` -> daemon connection health, SQLite counts, RAM `EphemeralStatusBuffer`, pending drafts.
   - `POST /read/{resolve-contact,list-chats,messages,search-messages,media-asset,group-info}` & `POST /audit/tool` -> thin-client archived SQLite queries and `tool_audit_logs` persistence.
   - `POST /query/{on-whatsapp,profile,group-metadata}` -> live Baileys queries (`group-metadata` also persists refreshed chat & `group_participants` rows into SQLite).
   - `POST /actions/{prepare,confirm,cancel}` -> strict two-step draft/confirm/cancel workflow guarded by `ActionGate` and `ActionRateLimiter`.

### FR-08: Phase 2 Schema (`migrations/002_phase2_actions.sql`, `src/actions/audit-store.ts`)
1. `pending_actions`:
   - `id TEXT PRIMARY KEY` (UUID), `action_type TEXT NOT NULL`, `target_jid TEXT`, `payload_json TEXT NOT NULL`, `payload_sha256 TEXT NOT NULL`, `preview_text TEXT NOT NULL`, `risk_level TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH'))`, `confirmation_token_hash TEXT NOT NULL`, `status TEXT NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED', 'EXECUTED', 'FAILED', 'CANCELLED', 'EXPIRED'))`, `error_message TEXT`, `expires_at TEXT NOT NULL`, `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`, `executed_at TEXT`.
2. `action_audit_logs`:
   - `id TEXT PRIMARY KEY`, `pending_action_id TEXT REFERENCES pending_actions(id)`, `action_type TEXT NOT NULL`, `target_jid TEXT`, `outcome TEXT NOT NULL CHECK (outcome IN ('PREPARED', 'EXECUTED', 'CANCELLED', 'REJECTED', 'RATE_LIMITED', 'FAILED'))`, `summary TEXT NOT NULL`, `error_message TEXT`, `created_at TEXT NOT NULL`.
3. `tool_audit_logs`:
   - `id TEXT PRIMARY KEY`, `tool_name TEXT NOT NULL`, `args_summary_json TEXT NOT NULL`, `outcome TEXT NOT NULL CHECK (outcome IN ('OK', 'ERROR'))`, `duration_ms INTEGER NOT NULL`, `error_message TEXT`, `created_at TEXT NOT NULL`.
4. Read-lookup indexes on `contacts(saved_name)`, `contacts(push_name)`, `chats(name)`, and `messages(message_timestamp DESC)`.

### FR-09: Read Repository, Name Disambiguation & Context Enrichment (`src/gatherer/read-repository.ts`)
1. **Disambiguated Contact & Chat Resolution (`resolveContact`):**
   - Matches saved names (`contacts.saved_name`), verified names, push names, group/chat names (`chats.name`), phone JIDs (`08xx` <-> `628xx` normalized digits), and `@lid` mappings.
   - Ranks exact saved name > prefix saved name > substring saved name > exact phone > push/chat name, returning structured candidates so callers never guess when multiple contacts share a name.
2. **Thread Context Reader (`readMessages` & `searchMessages`):**
   - Accepts `chat_jid` (or exact unambiguous saved contact name), `limit` (default 20, max 100), `offset`, `before`, `after`, and returns chronological or latest-page messages enriched with:
     - human-resolved sender display name,
     - quote/reply metadata (`reply_to_key`, `quoted_sender_name`, `quoted_text`),
     - `is_edited`/`edited_at`, `is_deleted`/`deleted_at`, `is_view_once`, `is_ephemeral`,
     - aggregated reactions (`emoji`, count, reactor names),
     - media asset metadata (`asset_id`, `media_type`, `mime_type`, `original_filename`, `actual_byte_size`, `download_status`, `local_path`).
3. **`lastMessages` Lookup:** Exposes `getChatLastMessages(chatJid)` returning parsed `{ key, messageTimestamp }` pairs from stored `raw_message_json` (`BufferJSON.reviver`) required by Baileys `chatModify` (`archive`, `markRead`).

### FR-10: Hybrid 3 MB Media Staging & Concurrency Guard (`src/mcp/media-stage.ts`)
1. **Strict 3 MB Hybrid Threshold (`WA_STAGE_INLINE_MAX_BYTES = 3145728`):**
   - Target media must exist in `data/media/` (`download_status = 'DOWNLOADED'`) or `data/staged/status/` and pass realpath boundary validation.
   - If `byteSize <= 3,145,728` bytes:
     - `IMAGE` / `STICKER` (with valid image MIME): returns inline MCP `ImageContent` (`type: "image"`, base64, `mimeType`) plus metadata & SHA-256.
     - Other media (`AUDIO`, `DOCUMENT`, small `VIDEO`): returns inline MCP `EmbeddedResource` blob (`uri: "waprib://media/<asset_id>"`, `mimeType`, `blob` base64) plus metadata & SHA-256 (zero text/OCR/STT extraction).
   - If `byteSize > 3,145,728` bytes (or `mode = 'stage_only'`):
     - Copies raw file cleanly via `fs.promises.copyFile` to `data/staged/<asset_id>_<sanitized_filename>` (zero full-file heap buffering), verifies SHA-256/size, and returns remote path on `forfh`, SHA-256, `mimeType`, `byte_size`, and ready-to-run `scp` command.
2. **Mandatory Max-1 Concurrency Guard:**
   - All staging & base64 encoding runs through a single in-process async mutex/semaphore (`maxConcurrent = 1`) so concurrent `waprib_stage_media` requests queue sequentially and never stack large Buffers/base64 strings inside `forfh`'s ~214 MiB available RAM (`max_memory_restart: 160M`).

### FR-11: Strict Two-Step Action Gate, Path Sandbox & Outbound Rate Limiter (`src/actions/`)
1. **Zero Autonomous Coupling:** `src/gatherer/` has zero imports from `src/actions/`.
2. **Mode Kill-Switch (`WAPRIB_MCP_MODE`):**
   - `read_only`: rejects all `prepare_action` and `confirm_action` requests.
   - `draft_only`: allows `prepare_action`, blocks `confirm_action`.
   - `full`: enables both `prepare_action` and `confirm_action`.
3. **Two-Step Execution Flow (`src/actions/gate.ts`):**
   - `prepareAction(input)`: validates discriminated Zod action payload, checks outbound media path sandbox (if `send_media`), checks `WAPRIB_MCP_MODE != 'read_only'`, generates random 24-byte `confirmation_token`, hashes token (`sha256`) before storing in `pending_actions` with immutable `payload_json`, `payload_sha256`, `expires_at` (`now + ttlSeconds`, default 300s), and returns `{ action_id, confirmation_token, status: 'AWAITING_CONFIRMATION', risk_level, preview_text, expires_at }`.
   - `confirmAction({ action_id, confirmation_token })`: verifies `WAPRIB_MCP_MODE === 'full'`, atomically claims `PENDING` un-expired draft matching `timingSafeEqual(sha256(token), confirmation_token_hash)`, verifies `payload_sha256`, acquires outbound rate-limiter slot, invokes `WhatsAppActionPort` via IPC/service, updates status to `EXECUTED` or `FAILED`, and logs immutable entry in `action_audit_logs`.
4. **Outbound Path Sandbox (`send_media`):** Canonicalizes local `file_path` via `fs.realpathSync`, verifies regular file inside configured allowlist (`WAPRIB_OUTBOUND_MEDIA_DIR` and `data/staged/`), and hard-blocks `.env*`, `auth_state*`, `*.sqlite*`, `*.db*`, and `*creds.json*`.
5. **Anti-Ban Outbound Rate Limiter (`src/actions/rate-limiter.ts`):** Enforces configurable minimum inter-action interval (default `1500 ms`) and sliding-window burst quota (default max `20` outbound actions / `60s`), rejecting excess bursts with actionable `retryAfterMs`.

### FR-12: Baileys v7 Full Action Port (`src/whatsapp/types.ts`, `src/whatsapp/actions.ts`)
Defines `WhatsAppActionPort` in `src/whatsapp/types.ts` and implements it in `src/whatsapp/actions.ts` wrapping `@whiskeysockets/baileys@7.0.0-rc14`:
- **Messaging & Presence:** `sendText` (reply/quote via `quotedRawMessageJson` revived with `BufferJSON.reviver`, `mentions`, optional `markReadKeys` / `sendTypingMs`), `sendMedia` (`image`, `video`, `document`, `audio` + `ptt` VN, `sticker`, `viewOnce`), `forwardMessage` (`{ forward, force }`), `editMessage` (`{ text, edit: key }`), `deleteMessage` (`{ delete: key }`), `sendReaction` (`{ react: { text, key } }`), `sendPoll` (`{ poll: { name, values, selectableCount } }`), `markRead` (`readMessages`), `sendPresence` (`composing`/`recording`/`paused`/`available`/`unavailable`).
- **Status & History:** `postStatus` (`sendMessage('status@broadcast', ..., { statusJidList, backgroundColor, font })`), `fetchMessageHistory`.
- **Groups:** `groupMetadata`, `groupParticipantsUpdate` (`add`/`remove`/`promote`/`demote`), `groupUpdateSubject`, `groupUpdateDescription`, `groupSettingUpdate` (`announcement`/`not_announcement`/`locked`/`unlocked`), `groupInviteCode`, `groupRevokeInvite`, `groupAcceptInvite`, `groupLeave`.
- **Contacts & Chats:** `onWhatsApp`, `fetchStatus`, `profilePictureUrl`, `chatModify` (`archive`/`pin`/`mute` with automatic `lastMessages` binding), `updateBlockStatus` (`block`/`unblock`).

### FR-13: MCP SDK v2 Server & Tool Catalog (`src/mcp/`)
Built with `@modelcontextprotocol/server@2.4.0` (`McpServer`, `serveStdio`) and `zod ^4.2.0`:
- **Stdio Transport Hygiene:** Zero logs ever written to `process.stdout`; operational diagnostics go to `process.stderr`, and every tool call records timing + status into `tool_audit_logs`.
- **Read Tools (`readOnlyHint: true`):**
  `waprib_get_status_overview`, `waprib_resolve_contact`, `waprib_list_chats`, `waprib_read_messages`, `waprib_search_messages`, `waprib_stage_media`, `waprib_list_statuses`, `waprib_get_group_info`, `waprib_check_whatsapp_number`, `waprib_get_profile_info`.
- **Action Gate Tools:**
  `waprib_prepare_action` (`readOnlyHint: true`, dry-run draft preview), `waprib_confirm_action` (`readOnlyHint: false`, `destructiveHint: true`, `openWorldHint: true`), `waprib_cancel_action`, `waprib_list_pending_actions`.
