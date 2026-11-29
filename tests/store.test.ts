import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { GathererStore } from '../src/gatherer/store.js';
import type { NormalizedMessage } from '../src/whatsapp/types.js';

describe('GathererStore', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupStore(): Promise<GathererStore> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-store-'));
    const db = await createDbClient({ url: `file:${path.join(tmpDir, 'test.sqlite')}` });
    await runMigrations(db);
    cleanups.push(async () => {
      db.close();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Windows handle release on exit
      }
    });
    return new GathererStore(db);
  }

  function makeMediaMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
    return {
      chat_jid: '628111@s.whatsapp.net',
      chat_type: 'DM',
      provider_message_key: 'KEY-1',
      sender_jid: '628111@s.whatsapp.net',
      sender_alt_jid: null,
      sender_push_name: 'Alice',
      is_from_me: false,
      source: 'LIVE',
      message_type: 'IMAGE',
      text_body: null,
      caption: 'foto',
      reply_to_key: null,
      quoted_sender_jid: null,
      quoted_text: null,
      is_view_once: false,
      is_ephemeral: false,
      is_edited: false,
      message_timestamp: '2026-11-30T01:00:00.000Z',
      received_at: '2026-11-30T01:00:01.000Z',
      media: {
        media_type: 'IMAGE',
        mime_type: 'image/jpeg',
        original_filename: null,
        declared_byte_size: 1024,
        duration_seconds: null,
      },
      raw_message_json: '{"key":{"id":"KEY-1"}}',
      ...overrides,
    };
  }

  it('saves messages idempotently per (chat_jid, provider_message_key) and enqueues media with LIVE > HISTORY_SYNC priority', async () => {
    const store = await setupStore();
    const limits = { maxMediaBytes: 15_000_000, maxVideoBytes: 25_000_000 };

    const hist = await store.saveMessage(
      makeMediaMessage({
        chat_jid: '628222@s.whatsapp.net',
        provider_message_key: 'HIST-1',
        source: 'HISTORY_SYNC',
        message_timestamp: '2026-11-29T10:00:00.000Z',
      }),
      limits
    );
    expect(hist.inserted).toBe(true);
    expect(hist.mediaAssetId).toBeTruthy();

    // Duplicate in same chat is ignored cleanly
    const dup = await store.saveMessage(
      makeMediaMessage({
        chat_jid: '628222@s.whatsapp.net',
        provider_message_key: 'HIST-1',
        source: 'HISTORY_SYNC',
      }),
      limits
    );
    expect(dup.inserted).toBe(false);
    expect(dup.mediaAssetId).toBeNull();

    // Live message added after history sync gets higher priority (10 vs 0)
    const live = await store.saveMessage(
      makeMediaMessage({
        chat_jid: '628111@s.whatsapp.net',
        provider_message_key: 'LIVE-1',
        source: 'LIVE',
      }),
      limits
    );
    expect(live.inserted).toBe(true);

    // Oversized declared media starts as SKIPPED_TOO_LARGE
    await store.saveMessage(
      makeMediaMessage({
        chat_jid: '628111@s.whatsapp.net',
        provider_message_key: 'BIG-1',
        media: {
          media_type: 'DOCUMENT',
          mime_type: 'application/pdf',
          original_filename: 'huge.pdf',
          declared_byte_size: 50_000_000,
          duration_seconds: null,
        },
      }),
      limits
    );

    const claimed = await store.claimNextMediaBatch(10);
    expect(claimed).toHaveLength(2);
    expect(claimed[0]!.providerMessageKey).toBe('LIVE-1');
    expect(claimed[1]!.providerMessageKey).toBe('HIST-1');

    // Stale DOWNLOADING recovery returns jobs back to PENDING_DOWNLOAD
    const recovered = await store.recoverStaleDownloadingJobs();
    expect(recovered).toBe(2);

    const stats = await store.getStats();
    expect(stats.messages).toBe(3);
    expect(stats.mediaByStatus.PENDING_DOWNLOAD).toBe(2);
    expect(stats.mediaByStatus.SKIPPED_TOO_LARGE).toBe(1);
  });

  it('tracks edits, soft-deletes, reactions, calls, and runtime accelerate flags', async () => {
    const store = await setupStore();
    const limits = { maxMediaBytes: 15_000_000, maxVideoBytes: 25_000_000 };

    await store.saveMessage(
      makeMediaMessage({
        provider_message_key: 'TXT-1',
        message_type: 'TEXT',
        text_body: 'versi awal',
        caption: null,
        media: null,
      }),
      limits
    );

    expect(
      await store.applyMessageEdit({
        chat_jid: '628111@s.whatsapp.net',
        provider_message_key: 'TXT-1',
        new_text_body: 'versi edit',
        new_caption: null,
        edited_at: '2026-11-30T01:05:00.000Z',
      })
    ).toBe(true);

    expect(
      await store.applyMessageDelete({
        chat_jid: '628111@s.whatsapp.net',
        provider_message_key: 'TXT-1',
        deleted_at: '2026-11-30T01:06:00.000Z',
      })
    ).toBe(true);

    await store.upsertReaction({
      chat_jid: '628111@s.whatsapp.net',
      message_key: 'TXT-1',
      reactor_jid: '628111@s.whatsapp.net',
      emoji: '👍',
      reacted_at: '2026-11-30T01:07:00.000Z',
    });

    await store.saveCallLog({
      call_id: 'C1',
      chat_jid: '628111@s.whatsapp.net',
      caller_jid: '628111@s.whatsapp.net',
      caller_pn: '628111@s.whatsapp.net',
      is_group: false,
      is_video: false,
      status: 'offer',
      occurred_at: '2026-11-30T01:08:00.000Z',
    });

    const recent = await store.getRecentMessages(5);
    expect(recent[0]!.textPreview).toBe('versi edit');

    const nowMs = Date.parse('2026-11-30T02:00:00.000Z');
    expect(await store.isAccelerateModeActive(nowMs)).toBe(false);
    await store.setRuntimeFlag('accelerate_until', '2026-11-30T02:10:00.000Z');
    expect(await store.isAccelerateModeActive(nowMs)).toBe(true);
    await store.clearRuntimeFlag('accelerate_until');
    expect(await store.isAccelerateModeActive(nowMs)).toBe(false);
  });
});
