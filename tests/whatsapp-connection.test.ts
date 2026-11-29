import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { DisconnectReason, proto, type AuthenticationState, type UserFacingSocketConfig, type WASocket } from '@whiskeysockets/baileys';
import {
  WhatsAppConnection,
  buildHistorySyncPredicate,
  shouldIgnorePassiveJid,
} from '../src/whatsapp/connection.js';

function makeMockAuth(): { state: AuthenticationState; saveCreds: () => Promise<void> } {
  return {
    state: {
      creds: { registered: false } as unknown as AuthenticationState['creds'],
      keys: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    saveCreds: async () => {},
  };
}

describe('WhatsAppConnection (Baileys v7 passive lifecycle)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTmpDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-auth-'));
    tempDirs.push(d);
    return d;
  }

  it('calls fetchLatestBaileysVersion, enforces markOnlineOnConnect=false, and configures Live-Only predicate', async () => {
    const capturedConfigs: Array<Partial<UserFacingSocketConfig>> = [];
    const ev = new EventEmitter();

    const conn = new WhatsAppConnection({
      authStateDir: makeTmpDir(),
      syncFullHistory: false,
      logLevel: 'silent',
      customAuthStateProvider: async () => makeMockAuth(),
      customVersionFetcher: async () => ({ version: [2, 3000, 999999], isLatest: true }),
      customSocketFactory: (cfg) => {
        capturedConfigs.push(cfg);
        return {
          ev,
          user: { id: '628111111111:4@s.whatsapp.net', name: 'Tester' },
          authState: cfg.auth,
          end: vi.fn(),
          requestPairingCode: vi.fn(async () => 'ABCD-1234'),
        } as unknown as WASocket;
      },
    });

    await conn.connect();
    expect(conn.getSelfJid()).toBe('628111111111@s.whatsapp.net');

    expect(capturedConfigs).toHaveLength(1);
    const cfg = capturedConfigs[0]!;
    expect(cfg.version).toEqual([2, 3000, 999999]);
    expect(cfg.browser).toEqual(['Desktop', 'Desktop', '1.0.0']);
    expect(cfg.markOnlineOnConnect).toBe(false);
    expect(cfg.emitOwnEvents).toBe(true);
    expect(cfg.syncFullHistory).toBe(false);

    // Live-Only predicate: allows LID bootstrap metadata, blocks FULL/RECENT/ON_DEMAND/STATUS_V3
    const livePred = buildHistorySyncPredicate(false);
    expect(livePred({ syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP })).toBe(true);
    expect(livePred({ syncType: proto.HistorySync.HistorySyncType.PUSH_NAME })).toBe(true);
    expect(livePred({ syncType: proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA })).toBe(true);
    expect(livePred({ syncType: proto.HistorySync.HistorySyncType.RECENT })).toBe(false);
    expect(livePred({ syncType: proto.HistorySync.HistorySyncType.FULL })).toBe(false);
    expect(livePred({ syncType: proto.HistorySync.HistorySyncType.ON_DEMAND })).toBe(false);
    expect(livePred({ syncType: proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3 })).toBe(false);

    // Full-history predicate allows FULL & RECENT when enabled
    const fullPred = buildHistorySyncPredicate(true);
    expect(fullPred({ syncType: proto.HistorySync.HistorySyncType.FULL })).toBe(true);
    expect(fullPred({ syncType: proto.HistorySync.HistorySyncType.RECENT })).toBe(true);

    // Passive JID filter preserves status@broadcast while dropping newsletters/other broadcasts
    expect(shouldIgnorePassiveJid('status@broadcast')).toBe(false);
    expect(shouldIgnorePassiveJid('123@g.us')).toBe(false);
    expect(shouldIgnorePassiveJid('123@newsletter')).toBe(true);
    expect(shouldIgnorePassiveJid('123@broadcast')).toBe(true);

    await conn.disconnect();

    const customConfigs: Array<Partial<UserFacingSocketConfig>> = [];
    const customConn = new WhatsAppConnection({
      authStateDir: makeTmpDir(),
      browserName: 'waprib',
      browserPlatform: 'Desktop',
      logLevel: 'silent',
      customAuthStateProvider: async () => makeMockAuth(),
      customVersionFetcher: async () => ({ version: [2, 3000, 999999], isLatest: true }),
      customSocketFactory: (socketCfg) => {
        customConfigs.push(socketCfg);
        return {
          ev: new EventEmitter(),
          authState: socketCfg.auth,
          end: vi.fn(),
          requestPairingCode: vi.fn(async () => 'ABCD-1234'),
        } as unknown as WASocket;
      },
    });
    await customConn.connect();
    expect(customConfigs[0]?.browser).toEqual(['waprib', 'Desktop', '1.0.0']);
    await customConn.disconnect();
  });

  it('requests pairing code on QR when pairingMode=pairing_code and stops reconnect on 401 loggedOut', async () => {
    const authDir = makeTmpDir();
    const ev = new EventEmitter();
    const requestPairingCode = vi.fn(async () => '1234-5678');

    const conn = new WhatsAppConnection({
      authStateDir: authDir,
      pairingMode: 'pairing_code',
      pairingPhone: '6281234567890',
      logLevel: 'silent',
      customAuthStateProvider: async () => makeMockAuth(),
      customVersionFetcher: async () => ({ version: [2, 3000, 100000], isLatest: true }),
      customSocketFactory: (cfg) =>
        ({
          ev,
          authState: cfg.auth,
          end: vi.fn(),
          requestPairingCode,
        }) as unknown as WASocket,
    });

    const pairingCodes: string[] = [];
    const loggedOutSpy = vi.fn();
    conn.on('pairing_code', (c: string) => pairingCodes.push(c));
    conn.on('logged_out', loggedOutSpy);

    await conn.connect();
    ev.emit('connection.update', { qr: 'mock-qr-string' });
    await new Promise((r) => setTimeout(r, 20));

    expect(requestPairingCode).toHaveBeenCalledWith('6281234567890');
    expect(pairingCodes).toEqual(['1234-5678']);
    expect(fs.existsSync(path.join(authDir, 'PAIRING_CODE.txt'))).toBe(true);

    ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } as unknown as Error },
    });

    expect(conn.getStatus()).toBe('LOGGED_OUT');
    expect(loggedOutSpy).toHaveBeenCalledTimes(1);

    await conn.disconnect();
  });
});
