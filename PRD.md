# PRD — `waprib` (Personal WhatsApp Reader & On-Demand Agent Home)

**Version:** 1.0  
**Date:** 2026-11-30  
**Target Deployment:** Azure Linux VM (`forfh`, ~214 MiB available RAM, ~38 GiB free disk)  
**Repository:** `https://github.com/algojogacor/waprib` (Public portfolio; zero personal credentials/data committed)

---

## 1. Problem Statement

Personal WhatsApp conversations contain important tasks, files, receipts, voice notes, group decisions, and follow-ups scattered across DMs and groups. An AI assistant (such as Antigravity) cannot read or organize what happened unless it has structured access to the full conversation context—including raw images, documents, audio, and video—just like a human looking at WhatsApp.

At the same time, deploying an always-on autonomous WhatsApp bot on a **personal primary number** is dangerous: unsolicited auto-replies, background AI spam, burst media scraping, or credential mixing with existing tournament bots (`TurFpeak` / `wa-gateway`) risks account bans and privacy leaks.

---

## 2. Product Goal & Core Principles

Build a lightweight, modular WhatsApp personal-account daemon ("home for the agent") that:

1. **Stays 100% Passive When Uncommanded:** When the owner does not instruct the AI agent, the daemon only gathers incoming/outgoing events locally. Zero autonomous replies, zero background AI calls, zero online/blue-tick leakage (`markOnlineOnConnect: false`).
2. **Captures Human-Equivalent Context:** Stores all DMs, groups, `fromMe` messages, reply/quote chains, edits, deletes, reactions, calls, contacts, group membership, and **raw media files** (without daemon-side text extractors/OCR/STT—the main multimodal agent inspects raw files directly).
3. **Protects Account & Credentials:**
   - Dedicated isolated `auth_state/` (completely separate from `wa-gateway` and `TurFpeak`).
   - Official `@whiskeysockets/baileys` (`7.0.0-rc14`, exact pin) with zero third-party npm forks.
   - Live-Only default for initial days (`syncFullHistory: false`), plus randomized human-paced throttling for queued media downloads.
4. **Enables Seamless On-Demand Agency (Phase 2+):** Later connects to the owner's AI agent via MCP so the agent can inspect chats, view raw media, draft replies, or execute full Baileys actions upon explicit owner command.

---

## 3. Phased Scope

### Phase 1 — Passive Gatherer & Local Archive *(Complete — `PHASE-1-COMPLETE`)*
- Isolated standalone Baileys `7.0.0-rc14` daemon with QR terminal & pairing-code support (`Desktop` linked-device identity).
- Live-Only default mode (real-time capture of DMs, groups, `fromMe`, contacts, groups, edits, deletes, reactions, calls) while keeping Baileys v7 LID/PN bootstrap mappings intact without persisting historical message payloads.
- Optional throttled history sync mode (`WA_SYNC_FULL_HISTORY=true`) feeding historical media into a persistent SQLite download job queue (`PENDING_DOWNLOAD`).
- Randomized throttled media download worker shared identically by `LIVE` and `HISTORY_SYNC` jobs (priority orders queue pick order only, never bypasses rate limits), plus manual on-demand `accelerate` mode via `runtime_flags`.
- Raw media storage on local disk (`data/media/YYYY-MM/`) + SHA-256 + metadata in SQLite (`WAL` mode).
- In-memory 24-hour TTL buffer for `status@broadcast` (metadata/envelope only, no permanent DB/disk save).
- Read-only CLI inspector (`src/cli/inspect.ts`) + manual queue accelerate flag helper.
- Strict modular seams with full Vitest unit test coverage.

### Phase 2 — On-Demand MCP Bridge, Reader & Explicit Two-Step Actions *(Current Milestone)*
- **Deployment & IPC Topology (`forfh` -> local AI agent):**
  - PM2 daemon (`dist/index.js`, 1 instance, `--max-old-space-size=110`) remains the sole owner of `auth_state/`, SQLite `@libsql/client`, the single Baileys socket, RAM `EphemeralStatusBuffer`, and passive SQLite event ingestion.
  - Owner connects from local workstation via SSH (`ssh forfh "node --max-old-space-size=64 .../dist/mcp/server.js"`) speaking MCP SDK v2 (`@modelcontextprotocol/server@2.4.0` + `zod ^4.2.0`) over stdio with idle timeout auto-exit (`WAPRIB_MCP_IDLE_TIMEOUT_MS`, default `300000` ms).
  - Stdio MCP server operates as a DB-free thin client (zero `@libsql/client` handles in MCP RAM), routing read queries, archive stats, tool audit logs, live WA queries, and confirmed actions over a local-only **Unix Domain Socket** (`data/waprib.sock`, `chmod 0o600` on Linux; named pipe on Windows; **zero listening TCP ports**).
- **Read & Context MCP Tools (`readOnlyHint: true`):**
  - Disambiguated saved-contact/group/LID/phone name resolution (`waprib_resolve_contact`) so saved names map unambiguously to canonical JIDs.
  - Chat listing & message thread inspection (`waprib_list_chats`, `waprib_read_messages`, `waprib_search_messages`) with resolved sender names, reply/quote chains, edit/delete flags, aggregated reactions, media asset metadata, and message keys.
  - **Hybrid 3 MB Raw Media Staging (`waprib_stage_media`) with Concurrency Guard:**
    - `<= 3 MB` (`3,145,728` bytes): returns inline MCP `ImageContent` (images/stickers display visually) or `EmbeddedResource` blob (audio/documents/small files) without OCR/STT extraction.
    - `> 3 MB`: copies raw file to `data/staged/` via stream/OS copy (never loads multi-MB video/docs into V8 heap) and returns remote path, SHA-256, MIME type, byte size, and ready-to-run `scp` command.
    - Enforces **max-1 concurrent staging lock (semaphore)** so simultaneous requests serialize rather than stacking multi-MB base64 payloads in `forfh`'s ~214 MiB available RAM.
  - On-demand `status@broadcast` buffer listing (`waprib_list_statuses`), group participant/metadata view (`waprib_get_group_info`), WhatsApp registration check (`waprib_check_whatsapp_number`), and profile bio/photo lookup (`waprib_get_profile_info`).
- **Explicit-Only Full Baileys Actions (`src/actions/`):**
  - **Strict Architectural Isolation:** `src/gatherer/handler.ts` never imports `src/actions/`. Incoming messages can never auto-trigger replies, blue ticks, or mutations.
  - **Mandatory Two-Step Gate (`waprib_prepare_action` -> `waprib_confirm_action`):**
    - `waprib_prepare_action` validates parameters, resolves contact names, verifies outbound file path safety, freezes an immutable `pending_actions` draft + SHA-256 payload digest + one-time random `confirmation_token` (5m TTL), and returns a human-readable preview (`AWAITING_CONFIRMATION`).
    - `waprib_confirm_action` executes against Baileys ONLY when `WAPRIB_MCP_MODE=full` and valid `action_id` + `confirmation_token` are consumed atomically, protected by an outbound cooldown/burst rate limiter and logged to `action_audit_logs` + `tool_audit_logs`.
  - **Capabilities:** Send text/reply/quote/mention, send media (image/video/document/audio/VN `ptt`/viewOnce) with strict outbound path sandbox blocking `.env`/`auth_state/`/`*.sqlite*`, forward, edit, delete for everyone, emoji react, poll, explicit `mark_read` (`readMessages` upon takeover or attached to reply) & typing/recording presence, group management (`add`/`remove`/`promote`/`demote`, subject/description/settings, invite codes/accept/leave), chat modify (`archive`/`pin`/`mute`), block/unblock contacts, on-demand status media download (`data/staged/status/`), post status, and `fetchMessageHistory` backfill.
- **Hard Operational Controls:** `WAPRIB_MCP_MODE` (`read_only` | `draft_only` | `full`) server-level kill-switch and complete audit logging of every MCP tool invocation and WhatsApp action.

### Phase 3 — Swarm Mode Architecture *(Planned)*
- Parallel multi-agent engineering via `/swarm` across decoupled seams (`src/whatsapp/`, `src/db/`, `src/gatherer/`, future `src/mcp/`, future `src/actions/`), allowing independent workers to implement and test separate modules concurrently without file contention or core refactoring.

---

## 4. Non-Goals & Hard Constraints

- **No autonomous replies or proactive messaging:** Incoming messages handled by `src/gatherer/` must never initiate replies, read receipts, or mutations automatically; all Phase 2 actions execute strictly via explicit owner-approved `prepare -> confirm` triggers.
- **No daemon-side AI / text extractors:** No LLM API calls, OCR, PDF text extraction, or speech-to-text inside the daemon or MCP server; raw files are preserved as-is for the main agent.
- **No `wa-gateway` / `TurFpeak` coupling:** Separate process, separate `auth_state/`, separate database, no tournament logic.
- **Low-memory footprint:** Must run comfortably inside `forfh`'s ~214 MiB available RAM ceiling (`max_memory_restart: 160M` target in PM2).
