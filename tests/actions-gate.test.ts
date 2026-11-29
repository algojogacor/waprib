import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@libsql/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionAuditStore } from '../src/actions/audit-store.js';
import { ActionGate, type McpRuntimeMode } from '../src/actions/gate.js';
import { resolveSafeOutboundPath } from '../src/actions/path-sandbox.js';
import { ActionRateLimiter } from '../src/actions/rate-limiter.js';
import { ActionService } from '../src/actions/service.js';
import { createDbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { EphemeralStatusBuffer } from '../src/gatherer/status-buffer.js';
import type { WhatsAppActionPort } from '../src/whatsapp/types.js';

describe('ActionGate, ActionRateLimiter, PathSandbox & ActionService', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupHarness(initialMode: McpRuntimeMode = 'full') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-gate-'));
    const outboundDir = path.join(tmpDir, 'outbound');
    const stageDir = path.join(tmpDir, 'staged');
    fs.mkdirSync(outboundDir, { recursive: true });
    fs.mkdirSync(stageDir, { recursive: true });

    const db: Client = await createDbClient({ url: `file:${path.join(tmpDir, 'test.sqlite')}` });
    await runMigrations(db);
    cleanups.push(async () => {
      db.close();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Ignore Windows libSQL handle cleanup lag.
      }
    });

    let mode = initialMode;
    let clock = Date.parse('2026-11-30T01:00:00.000Z');

    const waActions: WhatsAppActionPort = {
      sendText: vi.fn(async ({ chatJid }) => ({
        providerMessageKey: 'OUT-1',
        chatJid,
        timestampIso: new Date(clock).toISOString(),
      })),
      sendMedia: vi.fn(async ({ chatJid }) => ({
        providerMessageKey: 'OUT-MEDIA-1',
        chatJid,
        timestampIso: new Date(clock).toISOString(),
      })),
      forwardMessage: vi.fn(),
      editMessage: vi.fn(),
      deleteMessage: vi.fn(),
      sendReaction: vi.fn(),
      sendPoll: vi.fn(),
      markRead: vi.fn(),
      sendPresence: vi.fn(),
      getGroupMetadata: vi.fn(),
      groupParticipantsUpdate: vi.fn(),
      groupUpdateSubject: vi.fn(),
      groupUpdateDescription: vi.fn(),
      groupSettingUpdate: vi.fn(),
      groupInviteCode: vi.fn(),
      groupRevokeInvite: vi.fn(),
      groupAcceptInvite: vi.fn(),
      groupLeave: vi.fn(),
      onWhatsApp: vi.fn(),
      fetchProfileInfo: vi.fn(),
      chatModify: vi.fn(),
      updateBlockStatus: vi.fn(),
      postStatus: vi.fn(),
      fetchMessageHistory: vi.fn(),
    };

    const statusBuffer = new EphemeralStatusBuffer({ now: () => clock });
    const service = new ActionService({
      waActions,
      mediaDownloader: {
        download: vi.fn(async () => ({
          buffer: Buffer.from('status-jpg-bytes'),
          mimeType: 'image/jpeg',
        })),
      },
      stageDir,
      maxStatusMediaBytes: 15_000_000,
    });

    const gate = new ActionGate({
      auditStore: new ActionAuditStore(db),
      readContext: {
        getMessageRawContext: vi.fn(async (chatJid, key) => ({
          id: 'm1',
          chatJid,
          providerMessageKey: key,
          senderJid: chatJid,
          isFromMe: true,
          messageType: 'TEXT',
          textBody: 'original',
          caption: null,
          isDeleted: false,
          messageTimestamp: new Date(clock).toISOString(),
          rawMessageJson: JSON.stringify({ key: { remoteJid: chatJid, id: key, fromMe: true } }),
          keyRef: { remoteJid: chatJid, id: key, fromMe: true },
          epochSeconds: 1795975200,
        })),
        getChatLastMessages: vi.fn(async (chatJid) => [
          { key: { remoteJid: chatJid, id: 'LAST-1', fromMe: false }, messageTimestamp: 1795975200 },
        ]),
      },
      statusBuffer,
      rateLimiter: new ActionRateLimiter({ minCooldownMs: 1000, maxPerMinute: 2, now: () => clock }),
      allowedMediaDirs: [outboundDir, stageDir],
      getMode: () => mode,
      confirmTtlSeconds: 120,
      now: () => clock,
      dispatcher: (frozen) => service.dispatch(frozen),
    });

    return {
      tmpDir,
      outboundDir,
      stageDir,
      gate,
      waActions,
      statusBuffer,
      setMode: (m: McpRuntimeMode) => {
        mode = m;
      },
      advanceMs: (ms: number) => {
        clock += ms;
      },
    };
  }

  it('requires two-step prepare->confirm, enforces draft_only/read_only kill-switches, and blocks invalid tokens', async () => {
    const h = await setupHarness('draft_only');

    const draft = await h.gate.prepareAction({
      action_type: 'send_text',
      chat_jid: '628111@s.whatsapp.net',
      text: 'Halo pak',
      quoted_message_key: 'IN-1',
    });
    expect(draft.status).toBe('AWAITING_CONFIRMATION');
    expect(h.waActions.sendText).not.toHaveBeenCalled();

    // draft_only blocks execution
    await expect(
      h.gate.confirmAction({ actionId: draft.actionId, confirmationToken: draft.confirmationToken })
    ).rejects.toThrow(/WAPRIB_MCP_MODE=draft_only/);
    expect(h.waActions.sendText).not.toHaveBeenCalled();

    // Wrong token is rejected cleanly even in full mode
    h.setMode('full');
    await expect(
      h.gate.confirmAction({ actionId: draft.actionId, confirmationToken: 'bad-token' })
    ).rejects.toThrow(/Invalid confirmation token/);
    expect(h.waActions.sendText).not.toHaveBeenCalled();

    // Correct token executes once and rejects replay
    const execRes = await h.gate.confirmAction({
      actionId: draft.actionId,
      confirmationToken: draft.confirmationToken,
    });
    expect(execRes.status).toBe('EXECUTED');
    expect(h.waActions.sendText).toHaveBeenCalledTimes(1);

    await expect(
      h.gate.confirmAction({ actionId: draft.actionId, confirmationToken: draft.confirmationToken })
    ).rejects.toThrow(/already EXECUTED/);

    // read_only blocks even prepare
    h.setMode('read_only');
    await expect(
      h.gate.prepareAction({ action_type: 'send_text', chat_jid: '628111@s.whatsapp.net', text: 'x' })
    ).rejects.toThrow(/read_only/);
  });

  it('rate limits bursts without burning the pending draft token', async () => {
    const h = await setupHarness('full');

    const d1 = await h.gate.prepareAction({
      action_type: 'send_text',
      chat_jid: '628111@s.whatsapp.net',
      text: 'Msg 1',
    });
    const d2 = await h.gate.prepareAction({
      action_type: 'send_text',
      chat_jid: '628111@s.whatsapp.net',
      text: 'Msg 2',
    });

    await h.gate.confirmAction({ actionId: d1.actionId, confirmationToken: d1.confirmationToken });

    // Immediate second confirm hits 1000ms cooldown, keeping d2 PENDING for retry
    await expect(
      h.gate.confirmAction({ actionId: d2.actionId, confirmationToken: d2.confirmationToken })
    ).rejects.toThrow(/Retry in 1000ms/);

    h.advanceMs(1000);
    const secondRes = await h.gate.confirmAction({
      actionId: d2.actionId,
      confirmationToken: d2.confirmationToken,
    });
    expect(secondRes.status).toBe('EXECUTED');
  });

  it('blocks outbound media path escapes, .env, auth_state, and sqlite files; downloads buffered status media safely', async () => {
    const h = await setupHarness('full');

    const secretEnv = path.join(h.tmpDir, '.env');
    const sqliteFile = path.join(h.outboundDir, 'leak.sqlite');
    const outsideFile = path.join(h.tmpDir, 'outside.txt');
    const validPdf = path.join(h.outboundDir, 'invoice.pdf');
    fs.writeFileSync(secretEnv, 'SECRET=1');
    fs.writeFileSync(sqliteFile, 'db');
    fs.writeFileSync(outsideFile, 'no');
    fs.writeFileSync(validPdf, '%PDF-1.4');

    expect(() => resolveSafeOutboundPath(secretEnv, [h.outboundDir])).toThrow(/Access denied/);
    expect(() => resolveSafeOutboundPath(sqliteFile, [h.outboundDir])).toThrow(/Access denied/);
    expect(() => resolveSafeOutboundPath(outsideFile, [h.outboundDir])).toThrow(/Access denied/);
    expect(resolveSafeOutboundPath(validPdf, [h.outboundDir])).toBe(fs.realpathSync(validPdf));

    // Buffered status download
    h.statusBuffer.add({
      provider_message_key: 'ST-9',
      author_jid: '628111@s.whatsapp.net',
      author_alt_jid: null,
      author_push_name: 'Teman',
      message_type: 'IMAGE',
      text_body: null,
      caption: 'Story',
      has_media: true,
      mime_type: 'image/jpeg',
      message_timestamp: '2026-11-30T01:00:00.000Z',
      received_at: '2026-11-30T01:00:00.000Z',
      raw_message_json: JSON.stringify({ key: { id: 'ST-9', remoteJid: 'status@broadcast' } }),
    });

    const dlDraft = await h.gate.prepareAction({
      action_type: 'download_status_media',
      author_jid: '628111@s.whatsapp.net',
      provider_message_key: 'ST-9',
    });
    const dlExec = await h.gate.confirmAction({
      actionId: dlDraft.actionId,
      confirmationToken: dlDraft.confirmationToken,
    });
    const stagedPath = String(dlExec.data.stagedPath);
    expect(fs.existsSync(stagedPath)).toBe(true);
    expect(stagedPath.startsWith(path.resolve(h.stageDir, 'status'))).toBe(true);
  });
});
