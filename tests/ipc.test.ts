import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@libsql/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionAuditStore } from '../src/actions/audit-store.js';
import { ActionGate } from '../src/actions/gate.js';
import { ActionRateLimiter } from '../src/actions/rate-limiter.js';
import { createDbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { ReadRepository } from '../src/gatherer/read-repository.js';
import { EphemeralStatusBuffer } from '../src/gatherer/status-buffer.js';
import { GathererStore } from '../src/gatherer/store.js';
import { DaemonIpcClient } from '../src/ipc/client.js';
import { IpcRemoteError } from '../src/ipc/protocol.js';
import { DaemonIpcServer } from '../src/ipc/server.js';

function makeTestSocketPath(name: string): string {
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(`${name}-${randomUUID()}`).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\waprib-test-${hash}`;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-ipc-'));
  return path.join(dir, 'waprib.sock');
}

describe('DaemonIpcServer & DaemonIpcClient (Unix Socket / Named Pipe IPC)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('round-trips health, status buffer, live WA queries, and strict two-step prepare->confirm without TCP ports', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-ipc-db-'));
    const db: Client = await createDbClient({ url: `file:${path.join(tmpDir, 'test.sqlite')}` });
    await runMigrations(db);

    const socketPath = makeTestSocketPath('roundtrip');
    const statusBuffer = new EphemeralStatusBuffer();
    statusBuffer.add({
      provider_message_key: 'ST-1',
      author_jid: '628111@s.whatsapp.net',
      author_alt_jid: null,
      author_push_name: 'Teman',
      message_type: 'TEXT',
      text_body: 'Halo status',
      caption: null,
      has_media: false,
      mime_type: null,
      message_timestamp: new Date().toISOString(),
      received_at: new Date().toISOString(),
      raw_message_json: '{}',
    });

    const store = new GathererStore(db);
    const readRepo = new ReadRepository(db);
    const auditStore = new ActionAuditStore(db);

    await store.upsertContact({
      jid: '628111@s.whatsapp.net',
      lid: '1001@lid',
      phone_jid: '628111@s.whatsapp.net',
      saved_name: 'Teman Dekat',
      push_name: 'Teman',
      verified_name: null,
    });
    await store.saveMessage(
      {
        chat_jid: '628111@s.whatsapp.net',
        chat_type: 'DM',
        provider_message_key: 'IPC-MSG-1',
        sender_jid: '628111@s.whatsapp.net',
        sender_alt_jid: null,
        sender_push_name: 'Teman',
        is_from_me: false,
        source: 'LIVE',
        message_type: 'TEXT',
        text_body: 'Pesan untuk dibaca lewat IPC',
        caption: null,
        reply_to_key: null,
        quoted_sender_jid: null,
        quoted_text: null,
        is_view_once: false,
        is_ephemeral: false,
        is_edited: false,
        message_timestamp: '2026-11-30T01:00:00.000Z',
        received_at: '2026-11-30T01:00:01.000Z',
        media: null,
        raw_message_json: '{}',
      },
      { maxMediaBytes: 1024, maxVideoBytes: 2048 }
    );

    const dispatched: string[] = [];
    const gate = new ActionGate({
      auditStore,
      readContext: readRepo,
      statusBuffer,
      rateLimiter: new ActionRateLimiter({ minCooldownMs: 200, maxPerMinute: 10 }),
      allowedMediaDirs: [tmpDir],
      getMode: () => 'full',
      dispatcher: async (frozen) => {
        dispatched.push(frozen.action_type);
        return { summary: 'Sent via mock dispatcher', data: { ok: true } };
      },
    });

    const server = new DaemonIpcServer({
      socketPath,
      getHealth: () => ({
        connectionStatus: 'CONNECTED',
        retryCount: 0,
        syncMode: 'LIVE_ONLY',
        mcpMode: 'full',
        pid: process.pid,
        uptimeSeconds: 10,
      }),
      statusBuffer,
      waActions: {
        onWhatsApp: vi.fn(async (nums) =>
          nums.map((n) => ({ input: n, jid: `${n}@s.whatsapp.net`, exists: true, lid: null }))
        ),
        fetchProfileInfo: vi.fn(async ({ jid }) => ({
          jid,
          bioStatus: 'Ready',
          bioSetAt: null,
          profilePictureUrl: null,
        })),
        getGroupMetadata: vi.fn(async (groupJid) => ({
          groupJid,
          subject: 'Grup IPC Live',
          description: 'Synced over IPC',
          ownerJid: '628111@s.whatsapp.net',
          announceOnly: false,
          lockedSettings: false,
          ephemeralDuration: null,
          participants: [
            {
              participant_jid: '1001@lid',
              participant_alt_jid: '628111@s.whatsapp.net',
              role: 'SUPERADMIN',
            },
          ],
        })),
      },
      actionGate: gate,
      archiveStats: store,
      readRepo,
      auditStore,
      persistGroupMetadata: (meta) => store.upsertLiveGroupMetadata(meta),
    });

    await server.start();
    cleanups.push(async () => {
      await server.stop();
      db.close();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Ignore Windows handle lock.
      }
      if (process.platform !== 'win32') {
        try {
          fs.rmSync(path.dirname(socketPath), { recursive: true, force: true });
        } catch {
          // Ignore.
        }
      }
    });

    if (process.platform !== 'win32') {
      const mode = fs.statSync(socketPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const client = new DaemonIpcClient({ socketPath });

    const health = await client.getHealth();
    expect(health.connectionStatus).toBe('CONNECTED');
    expect(health.mcpMode).toBe('full');

    const stats = await client.getArchiveStats();
    expect(stats.messages).toBe(1);
    expect(stats.contacts).toBe(1);

    const resolved = await client.resolveContact({ query: 'Teman Dekat' });
    expect(resolved[0]?.jid).toBe('628111@s.whatsapp.net');

    const chats = await client.listChats({ limit: 10 });
    expect(chats.total).toBe(1);

    const msgs = await client.readMessages({ chatJid: '628111@s.whatsapp.net', limit: 10 });
    expect(msgs.items[0]?.textBody).toBe('Pesan untuk dibaca lewat IPC');

    const searched = await client.searchMessages({ query: 'dibaca lewat IPC' });
    expect(searched.total).toBe(1);

    // Live group fetch persists participants into SQLite so subsequent archive read returns them
    const liveGroup = await client.getLiveGroupMetadata('120363888@g.us');
    expect(liveGroup.participants).toHaveLength(1);
    const archivedGroup = await client.getGroupInfo('120363888@g.us');
    expect(archivedGroup?.subject).toBe('Grup IPC Live');
    expect(archivedGroup?.participants[0]).toMatchObject({
      participantJid: '1001@lid',
      displayName: 'Teman Dekat',
      role: 'SUPERADMIN',
    });

    await client.recordToolAudit({
      toolName: 'waprib_read_messages',
      argsSummaryJson: '{"chat_jid":"628111@s.whatsapp.net"}',
      outcome: 'OK',
      durationMs: 4,
      errorMessage: null,
    });
    const toolLogs = await auditStore.listToolAuditLogs(5);
    expect(toolLogs[0]?.toolName).toBe('waprib_read_messages');

    const statuses = await client.listStatuses({ limit: 10 });
    expect(statuses).toHaveLength(1);
    expect(statuses[0]!.text_body).toBe('Halo status');

    const checked = await client.checkWhatsAppNumbers(['628111']);
    expect(checked[0]!.exists).toBe(true);

    const draft = await client.prepareAction({
      action_type: 'send_text',
      chat_jid: '628111@s.whatsapp.net',
      text: 'Test via IPC',
    });
    expect(draft.status).toBe('AWAITING_CONFIRMATION');
    expect(dispatched).toEqual([]);

    // Wrong confirmation token maps cleanly to IpcRemoteError(INVALID_TOKEN)
    await expect(
      client.confirmAction({ actionId: draft.actionId, confirmationToken: 'wrong' })
    ).rejects.toMatchObject({ name: 'IpcRemoteError', errorCode: 'INVALID_TOKEN', statusCode: 403 });

    const confirmed = await client.confirmAction({
      actionId: draft.actionId,
      confirmationToken: draft.confirmationToken,
    });
    expect(confirmed.status).toBe('EXECUTED');
    expect(dispatched).toEqual(['send_text']);
  });

  it('reports DAEMON_UNAVAILABLE cleanly when socket is absent', async () => {
    const client = new DaemonIpcClient({ socketPath: makeTestSocketPath('missing'), timeoutMs: 1000 });
    await expect(client.getHealth()).rejects.toBeInstanceOf(IpcRemoteError);
    await expect(client.getHealth()).rejects.toMatchObject({ errorCode: 'DAEMON_UNAVAILABLE' });
  });
});
