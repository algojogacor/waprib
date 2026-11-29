---
name: error-handling-patterns
description: "Resilient error handling for TypeScript daemons: typed errors, bounded retries, exponential backoff with jitter, and crash-safe recovery."
---

# Error Handling Patterns (TypeScript Daemon)

## Core Principles

1. **Never Swallow Errors Silently:** No empty `catch {}`. Always either return a typed discriminated result (`{ ok: false, reason }` / `{ buffer: null, skipReason }`) or log structured context via `pino` with correlation/message IDs.
2. **Distinguish Transient vs Terminal Failures:**
   - **Transient:** Network timeout, temporary HTTP 5xx, SQLite `SQLITE_BUSY` -> retry with bounded attempts + exponential backoff + jitter.
   - **Terminal:** `DisconnectReason.loggedOut` (401), media > size cap (`TOO_LARGE`), invalid auth/media key gone (`EXPIRED`) -> halt or mark terminal state; never tight-loop retry.
3. **Timeout + Race Safety:** When racing a promise against `setTimeout` (`Promise.race`), always attach `.catch(() => undefined)` to the losing promise and clear the timer in `finally`.
4. **Crash-Safe Persistent Queues:** Any row claimed as `DOWNLOADING` must record `locked_at`. On startup, recover stale `DOWNLOADING` locks back to `PENDING_DOWNLOAD` so a process crash never leaves orphaned jobs.
5. **Isolate Event Loop:** An error normalizing or storing one message must not crash the WebSocket listener for subsequent messages.
