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

### Phase 1 — Passive Gatherer & Local Archive *(Current Milestone)*
- Isolated standalone Baileys `7.0.0-rc14` daemon with QR terminal & pairing-code support.
- Live-Only default mode (real-time capture of DMs, groups, `fromMe`, contacts, groups, edits, deletes, reactions, calls) while keeping Baileys v7 LID/PN bootstrap mappings intact without persisting historical message payloads.
- Optional throttled history sync mode (`WA_SYNC_FULL_HISTORY=true`) feeding historical media into a persistent SQLite download job queue (`PENDING_DOWNLOAD`).
- Randomized throttled media download worker shared identically by `LIVE` and `HISTORY_SYNC` jobs (priority orders queue pick order only, never bypasses rate limits), plus manual on-demand `accelerate` mode via `runtime_flags`.
- Raw media storage on local disk (`data/media/YYYY-MM/`) + SHA-256 + metadata in SQLite (`WAL` mode).
- In-memory 24-hour TTL buffer for `status@broadcast` (metadata/envelope only, no permanent DB/disk save).
- Read-only CLI inspector (`src/cli/inspect.ts`) + manual queue accelerate flag helper.
- Strict modular seams with full Vitest unit test coverage.

### Phase 2 — On-Demand MCP Bridge, Reader & Full Baileys Actions *(Planned)*
- MCP Server over SSH (`forfh` -> local Antigravity) providing:
  - Read tools: list/search chats, read threads with human-resolved contact/group names, inspect ephemeral status buffer, stage raw media/documents locally for multimodal inspection.
  - Action tools (executed on explicit user command): send text/media/quotes/mentions, mark chat as read (`readMessages` only upon takeover/reply), edit/delete messages, react, full group management (`add`, `kick`, `promote`, `demote`, subject/description/settings), profile/status posting, `onWhatsApp` checks, `fetchMessageHistory` on-demand backfill.

### Phase 3 — Swarm Mode Architecture *(Planned)*
- Parallel multi-agent engineering via `/swarm` across decoupled seams (`src/whatsapp/`, `src/db/`, `src/gatherer/`, future `src/mcp/`, future `src/actions/`), allowing independent workers to implement and test separate modules concurrently without file contention or core refactoring.

---

## 4. Non-Goals & Hard Constraints

- **No autonomous replies or proactive messaging:** The system must never initiate conversations or reply automatically to incoming messages.
- **No daemon-side AI / text extractors:** No LLM API calls, OCR, PDF text extraction, or speech-to-text inside the daemon; raw files are preserved as-is for the main agent.
- **No `wa-gateway` / `TurFpeak` coupling:** Separate process, separate `auth_state/`, separate database, no tournament logic.
- **Low-memory footprint:** Must run comfortably inside `forfh`'s ~214 MiB available RAM ceiling (`max_memory_restart: 160M` target in PM2).
