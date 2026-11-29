# waprib (wa-reader-and-answer)

Passive WhatsApp personal-account gatherer and local raw-media archiver designed as a modular foundation ("home") for on-demand AI agents.

## Design Principles

- **Passive by default:** Connects via official `@whiskeysockets/baileys` (`7.0.0-rc14`), logs chats and raw media into local SQLite + disk, and sends **zero** autonomous messages or read receipts.
- **Strict module seams:** Transport/normalization (`src/whatsapp/`), database lifecycle (`src/db/`), and gathering/queuing (`src/gatherer/`) are strictly isolated for testability and future Swarm parallelization.
- **No daemon-side AI extractors:** Media and documents (images, PDFs, Office files, audio, video, stickers) are stored as raw files with metadata (`mime_type`, `byte_size`, `sha256`).
- **Account safety first:** Randomized batch throttling for queued media downloads (`PENDING_DOWNLOAD`) and isolated local `auth_state/`.

## Phases

1. **Phase 1 (Current):** Passive Live-Only gatherer + optional throttled history sync + randomized media job queue.
2. **Phase 2:** On-demand MCP server bridge over SSH for agent reading, drafting, and explicit Baileys user actions.
3. **Phase 3:** Parallel Swarm workflows (`/swarm`) across isolated module boundaries.

## Documentation

- [AGENTS.md](./AGENTS.md) — Rules, module boundaries, and verification checklist for coding agents
- [PRD.md](./PRD.md) — Product requirements, phases, and non-goals
- [FRD.md](./FRD.md) — Phase 1 technical specification, schema, and queue behavior
- [WORKLOG.md](./WORKLOG.md) — Chronological engineering log and architecture decisions
