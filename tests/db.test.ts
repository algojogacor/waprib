import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import type { Client } from '@libsql/client';

describe('db client & migrations', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupTempDb(): Promise<Client> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-db-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');
    const db = await createDbClient({ url: `file:${dbPath}` });
    cleanups.push(async () => {
      db.close();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Windows libSQL native handle may release only on process exit.
      }
    });
    return db;
  }

  it('applies ordered migrations idempotently and enables WAL + foreign_keys', async () => {
    const db = await setupTempDb();

    const first = await runMigrations(db);
    expect(first.applied).toEqual(['001_initial.sql', '002_phase2_actions.sql']);
    expect(first.skipped).toEqual([]);

    const second = await runMigrations(db);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(['001_initial.sql', '002_phase2_actions.sql']);

    const fk = await db.execute('PRAGMA foreign_keys;');
    expect(Number(Object.values(fk.rows[0]!)[0])).toBe(1);

    const jm = await db.execute('PRAGMA journal_mode;');
    expect(String(Object.values(jm.rows[0]!)[0]).toLowerCase()).toBe('wal');

    const tables = await db.execute(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    );
    const names = tables.rows.map((r) => String((r as Record<string, unknown>).name));
    expect(names).toEqual(
      expect.arrayContaining([
        '_migrations',
        'action_audit_logs',
        'call_logs',
        'chats',
        'contacts',
        'group_participants',
        'media_assets',
        'message_reactions',
        'messages',
        'pending_actions',
        'runtime_flags',
        'tool_audit_logs',
      ])
    );
  });

  it('enforces composite UNIQUE (chat_jid, provider_message_key) on messages and media_assets', async () => {
    const db = await setupTempDb();
    await runMigrations(db);
    const now = new Date().toISOString();

    await db.execute({
      sql: `INSERT INTO messages (
              id, chat_jid, provider_message_key, sender_jid, message_type,
              message_timestamp, received_at, raw_message_json, created_at
            ) VALUES (?, ?, ?, ?, 'IMAGE', ?, ?, '{}', ?)`,
      args: ['m1', 'chatA@s.whatsapp.net', 'KEY-1', 'chatA@s.whatsapp.net', now, now, now],
    });

    // Same provider_message_key in a DIFFERENT chat must succeed
    await db.execute({
      sql: `INSERT INTO messages (
              id, chat_jid, provider_message_key, sender_jid, message_type,
              message_timestamp, received_at, raw_message_json, created_at
            ) VALUES (?, ?, ?, ?, 'IMAGE', ?, ?, '{}', ?)`,
      args: ['m2', 'chatB@s.whatsapp.net', 'KEY-1', 'chatB@s.whatsapp.net', now, now, now],
    });

    // Same (chat_jid, provider_message_key) must fail UNIQUE constraint
    await expect(
      db.execute({
        sql: `INSERT INTO messages (
                id, chat_jid, provider_message_key, sender_jid, message_type,
                message_timestamp, received_at, raw_message_json, created_at
              ) VALUES (?, ?, ?, ?, 'IMAGE', ?, ?, '{}', ?)`,
        args: ['m3', 'chatA@s.whatsapp.net', 'KEY-1', 'chatA@s.whatsapp.net', now, now, now],
      })
    ).rejects.toThrow();

    await db.execute({
      sql: `INSERT INTO media_assets (
              id, message_id, chat_jid, provider_message_key, media_type,
              mime_type, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'IMAGE', 'image/jpeg', ?, ?)`,
      args: ['a1', 'm1', 'chatA@s.whatsapp.net', 'KEY-1', now, now],
    });

    await expect(
      db.execute({
        sql: `INSERT INTO media_assets (
                id, message_id, chat_jid, provider_message_key, media_type,
                mime_type, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 'IMAGE', 'image/jpeg', ?, ?)`,
        args: ['a2', 'm1', 'chatA@s.whatsapp.net', 'KEY-1', now, now],
      })
    ).rejects.toThrow();
  });
});
