---
name: nodejs-best-practices
description: "Node.js 22+/24+ ESM daemon principles tailored for waprib: strict module seams, async safety, bounded memory on low-RAM VMs, and zero framework bloat."
---

# Node.js Best Practices (Tailored for waprib)

## Runtime & Module System

- **Runtime:** Node.js >= 20 (target Node 22/24 on VM `forfh` with ~214 MiB available RAM).
- **Module System:** Pure ESM (`"type": "module"`, `"module": "NodeNext"`). Use `.js` extensions on relative TypeScript imports.
- **Zero Heavy Frameworks (Phase 1):** Use Node built-ins (`node:crypto`, `node:fs`, `node:path`, `node:events`) plus pinned minimal dependencies (`@whiskeysockets/baileys`, `@libsql/client`, `pino`, `qrcode-terminal`, `zod`).

## Layered Seam Rules

- **`src/whatsapp/`**: Transport, event normalization, and bounded media byte fetching ONLY. Must NEVER import `src/db/` or `@libsql/client`.
- **`src/db/`**: libSQL connection lifecycle, SQLite PRAGMAs (`WAL`, `foreign_keys = ON`), and ordered SQL migrations ONLY. Must NEVER hold domain/WhatsApp logic.
- **`src/gatherer/`**: Store persistence, raw media disk writer, ephemeral status buffer, throttled download worker, and Baileys-event-to-store wiring. Must depend on `src/whatsapp/types.ts` interfaces rather than Baileys internals.
- **`src/cli/`**: Thin entrypoint / read-only inspection / manual queue flag triggers.

## Async & Resource Safety

- Always attach `.catch()` or `try/catch` to timers, socket event listeners, and async loops so unhandled rejections never crash the daemon silently.
- Bound every external I/O operation (media download timeout, file size cap, queue batch size).
- Never load large media buffers into memory across batches; stream or process one file at a time and let GC reclaim it.
- Implement graceful `SIGINT` / `SIGTERM` shutdown that stops queue timers, closes Baileys socket cleanly, and closes SQLite client.
