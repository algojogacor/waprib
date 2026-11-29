---
name: sqlite-throttled-queue
description: "SQLite-backed randomized throttled media download job queue with shared LIVE/HISTORY rate limits and manual accelerate mode."
---

# SQLite Throttled Media Queue

## Core Rules

1. **Enqueue First, Never Inline Burst-Download:** Media messages insert a `media_assets` row with `download_status = 'PENDING_DOWNLOAD'` (idempotent on `UNIQUE(chat_jid, provider_message_key)`).
2. **Priority Orders Only, Never Bypasses Throttle:** `priority` (`LIVE = 10`, `HISTORY_SYNC = 0`) controls `ORDER BY priority DESC, created_at ASC` when claiming jobs. **Both** `LIVE` and `HISTORY_SYNC` share the exact same randomized batch size and delay scheduler.
3. **Randomized Human-Safe Pacing:**
   - **Normal Mode (Default):** Batch size random `5..15` files; delay between files random `1000..5000 ms`; delay between batches random `30000..240000 ms` (`30s..4m`).
   - **Manual Accelerate Mode:** Triggered ONLY manually via `runtime_flags` (`accelerate_until` ISO timestamp in the future, never auto-enabled). Narrows delays (e.g. `400..1200 ms` intra-file, `5000..15000 ms` inter-batch) and enlarges batch (`20..35`), **always keeping positive random jitter (never 0ms / instant burst)**.
4. **Atomic Claim & Crash Recovery:**
   - Claim rows atomically (`UPDATE ... WHERE id IN (...) AND download_status = 'PENDING_DOWNLOAD'`).
   - On worker startup, reset orphaned `DOWNLOADING` rows back to `PENDING_DOWNLOAD`.
5. **Raw Storage Only:** Write downloaded bytes untouched to `data/media/YYYY-MM/<asset_id>.<ext>`, compute `sha256` & `actual_byte_size`, update `media_assets`. Zero text extraction, OCR, or transcription.
