import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@libsql/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ActionAuditStore } from '../src/actions/audit-store.js';
import { createDbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

describe('ActionAuditStore & 002_phase2_actions.sql', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupStore(): Promise<{ db: Client; store: ActionAuditStore }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-audit-'));
    const db = await createDbClient({ url: `file:${path.join(tmpDir, 'test.sqlite')}` });
    await runMigrations(db);
    cleanups.push(async () => {
      db.close();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Ignore locked Windows libSQL file handle on temp exit.
      }
    });
    return { db, store: new ActionAuditStore(db) };
  }

  it('enforces single-use token verification, payload integrity, and audit logging', async () => {
    const { db, store } = await setupStore();
    const payload = JSON.stringify({ kind: 'send_text', chatJid: '6281@s.whatsapp.net', text: 'Halo' });
    const tokenHash = sha256('secret-token-123');
    const createdAt = '2026-11-30T01:00:00.000Z';
    const expiresAt = '2026-11-30T01:05:00.000Z';

    await store.createPendingAction({
      id: 'act-1',
      actionType: 'send_text',
      targetJid: '6281@s.whatsapp.net',
      payloadJson: payload,
      payloadSha256: sha256(payload),
      previewText: 'Send text to 6281: Halo',
      riskLevel: 'MEDIUM',
      confirmationTokenHash: tokenHash,
      expiresAt,
      createdAt,
    });

    const wrong = await store.claimPendingAction('act-1', sha256('wrong-token'), '2026-11-30T01:01:00.000Z');
    expect(wrong.status).toBe('INVALID_TOKEN');

    const claimed = await store.claimPendingAction('act-1', tokenHash, '2026-11-30T01:02:00.000Z');
    expect(claimed.status).toBe('CLAIMED');

    // Second claim attempt must fail (single-use)
    const replay = await store.claimPendingAction('act-1', tokenHash, '2026-11-30T01:02:10.000Z');
    expect(replay).toEqual({ status: 'ALREADY_PROCESSED', currentStatus: 'CONFIRMED' });

    await store.completePendingAction('act-1', 'EXECUTED', 'Sent message MSG-99', null, '2026-11-30T01:02:11.000Z');
    const finalRow = await store.getPendingAction('act-1');
    expect(finalRow?.status).toBe('EXECUTED');
    expect(finalRow?.executedAt).toBe('2026-11-30T01:02:11.000Z');

    // Tamper check on second draft
    await store.createPendingAction({
      id: 'act-2',
      actionType: 'send_text',
      targetJid: '6281@s.whatsapp.net',
      payloadJson: payload,
      payloadSha256: sha256(payload),
      previewText: 'Send text',
      riskLevel: 'MEDIUM',
      confirmationTokenHash: tokenHash,
      expiresAt,
      createdAt,
    });
    await db.execute({
      sql: `UPDATE pending_actions SET payload_json = ? WHERE id = 'act-2'`,
      args: [JSON.stringify({ kind: 'send_text', chatJid: '6299@s.whatsapp.net', text: 'Hacked' })],
    });
    const tampered = await store.claimPendingAction('act-2', tokenHash, '2026-11-30T01:02:20.000Z');
    expect(tampered.status).toBe('PAYLOAD_TAMPERED');

    const audits = await store.listActionAuditLogs(20);
    expect(audits.map((a) => a.outcome)).toEqual(
      expect.arrayContaining(['PREPARED', 'REJECTED', 'EXECUTED'])
    );
  });

  it('expires stale pending drafts, supports cancellation, and records tool audit logs', async () => {
    const { store } = await setupStore();
    const payload = JSON.stringify({ kind: 'mark_read', chatJid: '6281@s.whatsapp.net' });
    const tokenHash = sha256('tok-exp');

    await store.createPendingAction({
      id: 'act-exp',
      actionType: 'mark_read',
      targetJid: '6281@s.whatsapp.net',
      payloadJson: payload,
      payloadSha256: sha256(payload),
      previewText: 'Mark chat read',
      riskLevel: 'LOW',
      confirmationTokenHash: tokenHash,
      expiresAt: '2026-11-30T01:05:00.000Z',
      createdAt: '2026-11-30T01:00:00.000Z',
    });

    const expired = await store.claimPendingAction('act-exp', tokenHash, '2026-11-30T01:06:00.000Z');
    expect(expired.status).toBe('EXPIRED');

    await store.createPendingAction({
      id: 'act-cancel',
      actionType: 'mark_read',
      targetJid: '6281@s.whatsapp.net',
      payloadJson: payload,
      payloadSha256: sha256(payload),
      previewText: 'Mark chat read',
      riskLevel: 'LOW',
      confirmationTokenHash: tokenHash,
      expiresAt: '2026-11-30T01:10:00.000Z',
      createdAt: '2026-11-30T01:00:00.000Z',
    });
    const cancelRes = await store.cancelPendingAction('act-cancel', '2026-11-30T01:01:00.000Z');
    expect(cancelRes).toEqual({ cancelled: true });

    await store.recordToolAudit({
      toolName: 'waprib_read_messages',
      argsSummaryJson: JSON.stringify({ chat_jid: '6281@s.whatsapp.net', limit: 20 }),
      outcome: 'OK',
      durationMs: 12,
      errorMessage: null,
    });
    const toolLogs = await store.listToolAuditLogs(10);
    expect(toolLogs).toHaveLength(1);
    expect(toolLogs[0]!.toolName).toBe('waprib_read_messages');
  });
});
