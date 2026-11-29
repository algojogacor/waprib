import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { AuthenticationState, UserFacingSocketConfig, WASocket } from '@whiskeysockets/baileys';
import { pathToFileURL } from 'node:url';
import { parseConfig } from '../src/config.js';
import { createPassiveGathererApp, isMainEntrypoint } from '../src/index.js';

describe('PassiveGathererApp integration wiring', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('captures DM, fromMe, raw image queue, and ephemeral status without calling any outbound socket method', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-e2e-'));
    const authDir = path.join(tmpDir, 'auth_state');
    const mediaDir = path.join(tmpDir, 'media');
    const dbPath = path.join(tmpDir, 'wa.sqlite');

    const ev = new EventEmitter();
    const sendMessage = vi.fn();
    const readMessages = vi.fn();
    const sendPresenceUpdate = vi.fn();

    const cfg = parseConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DB_URL: `file:${dbPath}`,
      MEDIA_DIR: mediaDir,
      WA_AUTH_STATE_DIR: authDir,
      WA_SYNC_FULL_HISTORY: 'false',
      WA_CAPTURE_HISTORY_MESSAGES: 'false',
    });

    const app = await createPassiveGathererApp(cfg, {
      printQr: false,
      sleep: async () => {},
      downloadFn: async () => Buffer.from('RAW_JPEG_BYTES'),
      connectionConfig: {
        customAuthStateProvider: async () => ({
          state: {
            creds: { registered: true } as unknown as AuthenticationState['creds'],
            keys: { get: async () => ({}), set: async () => {} },
          },
          saveCreds: async () => {},
        }),
        customVersionFetcher: async () => ({ version: [2, 3000, 1043857760], isLatest: true }),
        customSocketFactory: (socketCfg: Partial<UserFacingSocketConfig>) =>
          ({
            ev,
            authState: socketCfg.auth,
            end: vi.fn(),
            sendMessage,
            readMessages,
            sendPresenceUpdate,
          }) as unknown as WASocket,
      },
    });

    cleanups.push(async () => {
      await app.stop();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Windows handle release
      }
    });

    await app.connection.connect();

    // 1. Outgoing fromMe text
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'OUT-1' },
          messageTimestamp: 1732900000,
          message: { conversation: 'Halo dari HP utama' },
        },
      ],
    });

    // 2. Incoming DM image
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'IN-IMG-1' },
          pushName: 'Rekan Kerja',
          messageTimestamp: 1732900010,
          message: {
            imageMessage: {
              mimetype: 'image/jpeg',
              caption: 'Foto dokumen fisik',
              fileLength: 14,
              mediaKey: Uint8Array.from([1, 2, 3]),
            },
          },
        },
      ],
    });

    // 3. Status/story update (must stay ephemeral in RAM only)
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: 'status@broadcast', participant: '628222@s.whatsapp.net', id: 'ST-1' },
          pushName: 'Teman',
          messageTimestamp: Math.floor(Date.now() / 1000),
          message: { conversation: 'Status harian' },
        },
      ],
    });

    await app.handler.flush();

    const beforeQueue = await app.store.getStats();
    expect(beforeQueue.messages).toBe(2);
    expect(beforeQueue.mediaByStatus.PENDING_DOWNLOAD).toBe(1);
    expect(app.statusBuffer.size()).toBe(1);

    const batchOutcome = await app.downloadWorker.processOneBatch();
    expect(batchOutcome.downloaded).toBe(1);

    const afterQueue = await app.store.getStats();
    expect(afterQueue.mediaByStatus.DOWNLOADED).toBe(1);

    const recent = await app.store.getRecentMessages(5);
    expect(recent).toHaveLength(2);
    expect(recent[0]!.mediaPath).toMatch(/^\d{4}-\d{2}\/.+\.jpg$/);
    const savedBytes = fs.readFileSync(path.join(mediaDir, recent[0]!.mediaPath!));
    expect(savedBytes.equals(Buffer.from('RAW_JPEG_BYTES'))).toBe(true);

    // Passive invariant: zero outbound WA socket calls
    expect(sendMessage).not.toHaveBeenCalled();
    expect(readMessages).not.toHaveBeenCalled();
    expect(sendPresenceUpdate).not.toHaveBeenCalled();
  });

  it('detects both direct execution and PM2 fork pm_exec_path as main entrypoint', () => {
    const entryFile = path.resolve('dist/index.js');
    const moduleUrl = pathToFileURL(entryFile).href;
    expect(isMainEntrypoint(entryFile, undefined, moduleUrl)).toBe(true);
    expect(
      isMainEntrypoint(
        '/usr/local/lib/node_modules/pm2/lib/ProcessContainerFork.js',
        entryFile,
        moduleUrl
      )
    ).toBe(true);
    expect(
      isMainEntrypoint('/tmp/other-script.js', '/tmp/another-app.js', moduleUrl)
    ).toBe(false);
  });
});
