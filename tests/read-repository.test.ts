import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@libsql/client';
import { afterEach, describe, expect, it } from 'vitest';
import { createDbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { GathererStore } from '../src/gatherer/store.js';
import { ReadRepository } from '../src/gatherer/read-repository.js';

describe('ReadRepository (Phase 2 context & contact resolution)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupRepos(): Promise<{ db: Client; store: GathererStore; readRepo: ReadRepository }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-read-'));
    const db = await createDbClient({ url: `file:${path.join(tmpDir, 'test.sqlite')}` });
    await runMigrations(db);
    cleanups.push(async () => {
      db.close();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Ignore Windows lock cleanup.
      }
    });
    return { db, store: new GathererStore(db), readRepo: new ReadRepository(db) };
  }

  it('resolves contacts by saved name, Indonesian 08xx phone, LID mapping, and ranks disambiguated candidates', async () => {
    const { store, readRepo } = await setupRepos();
    await store.upsertContact({
      jid: '628111111111@s.whatsapp.net',
      lid: '1001@lid',
      phone_jid: '628111111111@s.whatsapp.net',
      saved_name: 'Budi Kantor',
      push_name: 'budi_k',
      verified_name: null,
    });
    await store.upsertContact({
      jid: '628222222222@s.whatsapp.net',
      lid: '1002@lid',
      phone_jid: '628222222222@s.whatsapp.net',
      saved_name: 'Budi Rumah',
      push_name: 'budi_r',
      verified_name: null,
    });

    const byName = await readRepo.resolveContact({ query: 'Budi' });
    expect(byName).toHaveLength(2);
    expect(byName.map((c) => c.savedName)).toEqual(
      expect.arrayContaining(['Budi Kantor', 'Budi Rumah'])
    );

    const exact = await readRepo.resolveContact({ query: 'Budi Kantor' });
    expect(exact[0]?.jid).toBe('628111111111@s.whatsapp.net');
    expect(exact[0]?.matchReason).toBe('exact_saved_name');

    const byLocalPhone = await readRepo.resolveContact({ query: '08111111111' });
    expect(byLocalPhone[0]?.jid).toBe('628111111111@s.whatsapp.net');
  });

  it('reads chronological message slices enriched with resolved names, quotes, reactions, media, and lastMessages', async () => {
    const { store, readRepo } = await setupRepos();

    await store.upsertContact({
      jid: '628111111111@s.whatsapp.net',
      lid: '1001@lid',
      phone_jid: '628111111111@s.whatsapp.net',
      saved_name: 'Budi Kantor',
      push_name: 'Budi',
      verified_name: null,
    });

    await store.upsertGroup({
      group_jid: '999@g.us',
      subject: 'Proyek Alpha',
      description: 'Tim internal',
      ephemeral_expiration: 86400,
      participants: [
        { participant_jid: '1001@lid', participant_alt_jid: '628111111111@s.whatsapp.net', role: 'ADMIN' },
      ],
      raw_metadata_json: '{}',
    });

    const m1 = await store.saveMessage(
      {
        chat_jid: '999@g.us',
        chat_type: 'GROUP',
        provider_message_key: 'K1',
        sender_jid: '1001@lid',
        sender_alt_jid: '628111111111@s.whatsapp.net',
        sender_push_name: 'Budi',
        is_from_me: false,
        source: 'LIVE',
        message_type: 'DOCUMENT',
        text_body: null,
        caption: 'Kontrak final',
        reply_to_key: 'K0',
        quoted_sender_jid: '1001@lid',
        quoted_text: 'Draft sebelumnya',
        is_view_once: false,
        is_ephemeral: false,
        is_edited: false,
        message_timestamp: '2026-11-30T01:00:00.000Z',
        received_at: '2026-11-30T01:00:01.000Z',
        media: {
          media_type: 'DOCUMENT',
          mime_type: 'application/pdf',
          original_filename: 'kontrak.pdf',
          declared_byte_size: 4096,
          duration_seconds: null,
        },
        raw_message_json: JSON.stringify({
          key: { remoteJid: '999@g.us', id: 'K1', fromMe: false, participant: '1001@lid' },
          messageTimestamp: 1795975200,
        }),
      },
      { maxMediaBytes: 15_000_000, maxVideoBytes: 25_000_000 }
    );

    await store.markMediaDownloaded(m1.mediaAssetId!, {
      localPath: '2026-11/doc1.pdf',
      sha256: 'abc123',
      actualByteSize: 4096,
    });

    await store.upsertReaction({
      chat_jid: '999@g.us',
      message_key: 'K1',
      reactor_jid: '1001@lid',
      emoji: '👍',
      reacted_at: '2026-11-30T01:01:00.000Z',
    });

    const thread = await readRepo.readMessages({ chatJid: '999@g.us', limit: 20 });
    expect(thread.chatName).toBe('Proyek Alpha');
    expect(thread.items).toHaveLength(1);
    const item = thread.items[0]!;
    expect(item.senderName).toBe('Budi Kantor');
    expect(item.quotedSenderName).toBe('Budi Kantor');
    expect(item.reactions).toEqual([{ emoji: '👍', count: 1, reactors: ['Budi Kantor'] }]);
    expect(item.media?.originalFilename).toBe('kontrak.pdf');
    expect(item.media?.downloadStatus).toBe('DOWNLOADED');

    const search = await readRepo.searchMessages({ query: 'kontrak.pdf' });
    expect(search.total).toBe(1);
    expect(search.items[0]!.chatName).toBe('Proyek Alpha');

    const lastMsgs = await readRepo.getChatLastMessages('999@g.us');
    expect(lastMsgs[0]).toEqual({
      key: { remoteJid: '999@g.us', id: 'K1', fromMe: false, participant: '1001@lid' },
      messageTimestamp: 1795975200,
    });

    const groupInfo = await readRepo.getGroupInfo('999@g.us');
    expect(groupInfo?.participants[0]).toMatchObject({
      displayName: 'Budi Kantor',
      role: 'ADMIN',
    });
  });

  it('persists live group metadata, group_participants, and LID-PN mappings without clobbering saved names', async () => {
    const { store, readRepo } = await setupRepos();
    await store.upsertContact({
      jid: '628111111111@s.whatsapp.net',
      lid: '1001@lid',
      phone_jid: '628111111111@s.whatsapp.net',
      saved_name: 'Budi Kantor',
      push_name: null,
      verified_name: null,
    });

    await store.upsertLiveGroupMetadata({
      groupJid: '120363999@g.us',
      subject: 'Grup Live Tes',
      description: 'Deskripsi live',
      ownerJid: '628111111111@s.whatsapp.net',
      announceOnly: false,
      lockedSettings: false,
      ephemeralDuration: 86400,
      participants: [
        {
          participant_jid: '1001@lid',
          participant_alt_jid: '628111111111@s.whatsapp.net',
          role: 'SUPERADMIN',
        },
        {
          participant_jid: '628222222222@s.whatsapp.net',
          participant_alt_jid: '2002@lid',
          role: 'MEMBER',
        },
      ],
    });

    const stored = await readRepo.getGroupInfo('120363999@g.us');
    expect(stored?.subject).toBe('Grup Live Tes');
    expect(stored?.description).toBe('Deskripsi live');
    expect(stored?.participants).toHaveLength(2);
    expect(stored?.participants[0]).toMatchObject({
      participantJid: '1001@lid',
      displayName: 'Budi Kantor',
      role: 'SUPERADMIN',
    });

    const mapped = await readRepo.resolveContact({ query: '2002@lid' });
    expect(mapped[0]?.phoneJid).toBe('628222222222@s.whatsapp.net');
  });
});
