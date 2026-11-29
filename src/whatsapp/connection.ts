import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import NodeCache from '@cacheable/node-cache';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  proto,
  useMultiFileAuthState,
  type AuthenticationState,
  type ConnectionState,
  type UserFacingSocketConfig,
  type WASocket,
  type WAVersion,
} from '@whiskeysockets/baileys';
import { pino, type LevelWithSilent, type Logger } from 'pino';
import type { ConnectionStatus, WhatsAppEventSource } from './types.js';

export const FALLBACK_WA_VERSION: WAVersion = [2, 3000, 1043857760];

export interface WhatsAppConnectionConfig {
  authStateDir?: string;
  pairingMode?: 'qr' | 'pairing_code';
  pairingPhone?: string;
  browserName?: string;
  browserPlatform?: string;
  syncFullHistory?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  maxRetries?: number;
  logLevel?: LevelWithSilent;
  customSocketFactory?: (config: Partial<UserFacingSocketConfig>) => Promise<WASocket> | WASocket;
  customAuthStateProvider?: (
    dir: string
  ) => Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;
  customVersionFetcher?: () => Promise<{ version: WAVersion; isLatest: boolean }>;
}

/**
 * Builds the Baileys v7 `shouldSyncHistoryMessage` filter.
 *
 * Verified against Baileys 7.0.0-rc14 (`Socket/socket.ts`, `Socket/chats.ts`):
 * Returning false for ALL sync types suppresses initial LID-PN mappings and causes
 * session instability warnings. In Live-Only mode (`fullHistory=false`), we allow
 * only lightweight bootstrap/identity sync types and block FULL, RECENT, ON_DEMAND,
 * and INITIAL_STATUS_V3.
 */
export function buildHistorySyncPredicate(
  fullHistory: boolean
): (msg: proto.Message.IHistorySyncNotification) => boolean {
  const liveOnlyAllowed = new Set<number>([
    proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
    proto.HistorySync.HistorySyncType.PUSH_NAME,
    proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA,
  ]);

  const fullAllowed = new Set<number>([
    ...liveOnlyAllowed,
    proto.HistorySync.HistorySyncType.RECENT,
    proto.HistorySync.HistorySyncType.FULL,
    proto.HistorySync.HistorySyncType.ON_DEMAND,
  ]);

  return ({ syncType }: proto.Message.IHistorySyncNotification): boolean => {
    if (syncType === null || syncType === undefined) return false;
    return fullHistory ? fullAllowed.has(syncType) : liveOnlyAllowed.has(syncType);
  };
}

/**
 * Ignores newsletters and non-status broadcasts while preserving `status@broadcast`
 * so the ephemeral status buffer can observe story updates.
 */
export function shouldIgnorePassiveJid(jid: string | undefined | null): boolean {
  if (!jid) return true;
  if (jid.endsWith('@newsletter')) return true;
  if (jid.endsWith('@broadcast') && jid !== 'status@broadcast') return true;
  return false;
}

/**
 * Passive standalone Baileys v7 socket lifecycle manager.
 * Guarantees zero outbound messaging/presence-composing/read-receipt calls in Phase 1.
 */
export class WhatsAppConnection extends EventEmitter implements WhatsAppEventSource {
  private readonly config: {
    authStateDir: string;
    pairingMode: 'qr' | 'pairing_code';
    pairingPhone: string;
    browserName: string;
    browserPlatform: string;
    syncFullHistory: boolean;
    reconnectBaseDelayMs: number;
    reconnectMaxDelayMs: number;
    maxRetries: number;
    logLevel: LevelWithSilent;
    customSocketFactory?: WhatsAppConnectionConfig['customSocketFactory'];
    customAuthStateProvider?: WhatsAppConnectionConfig['customAuthStateProvider'];
    customVersionFetcher?: WhatsAppConnectionConfig['customVersionFetcher'];
  };

  private status: ConnectionStatus = 'IDLE';
  private retryCount = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private sock: WASocket | null = null;
  private isExplicitDisconnect = false;
  private pairingRequestedForSocket = false;
  private readonly msgRetryCounterCache = new NodeCache();
  private readonly logger: Logger;
  private readonly baileysLogger: Logger;

  constructor(config: WhatsAppConnectionConfig = {}) {
    super();
    this.setMaxListeners(30);

    const logLevel = config.logLevel ?? 'info';
    this.logger = pino({ level: logLevel, base: { mod: 'wa-conn' } });
    this.baileysLogger = pino({ level: logLevel === 'trace' ? 'trace' : 'warn', base: { mod: 'baileys' } });

    this.config = {
      authStateDir: config.authStateDir || 'auth_state',
      pairingMode: config.pairingMode ?? 'qr',
      pairingPhone: (config.pairingPhone || '').replace(/\D/g, ''),
      browserName: config.browserName?.trim() || 'Desktop',
      browserPlatform: config.browserPlatform?.trim() || 'Desktop',
      syncFullHistory: config.syncFullHistory ?? false,
      reconnectBaseDelayMs: config.reconnectBaseDelayMs ?? 2000,
      reconnectMaxDelayMs: config.reconnectMaxDelayMs ?? 60000,
      maxRetries: config.maxRetries ?? 20,
      logLevel,
      customSocketFactory: config.customSocketFactory,
      customAuthStateProvider: config.customAuthStateProvider,
      customVersionFetcher: config.customVersionFetcher,
    };
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public getRetryCount(): number {
    return this.retryCount;
  }

  public getSocket(): WASocket | null {
    return this.sock;
  }

  public getSelfJid(): string | null {
    const rawId = this.sock?.user?.id ?? this.sock?.authState?.creds?.me?.id;
    if (!rawId) return null;
    try {
      return jidNormalizedUser(rawId);
    } catch {
      return rawId;
    }
  }

  public async connect(): Promise<WASocket> {
    if ((this.status === 'CONNECTING' || this.status === 'CONNECTED') && this.sock) {
      return this.sock;
    }

    this.isExplicitDisconnect = false;
    this.pairingRequestedForSocket = false;
    this.setStatus('CONNECTING');

    try {
      if (!existsSync(this.config.authStateDir)) {
        mkdirSync(this.config.authStateDir, { recursive: true, mode: 0o700 });
      }

      const { state, saveCreds } = this.config.customAuthStateProvider
        ? await this.config.customAuthStateProvider(this.config.authStateDir)
        : await useMultiFileAuthState(this.config.authStateDir);

      let version: WAVersion = FALLBACK_WA_VERSION;
      try {
        const fetched = this.config.customVersionFetcher
          ? await this.config.customVersionFetcher()
          : await fetchLatestBaileysVersion();
        version = fetched.version;
        this.logger.info({ version, isLatest: fetched.isLatest }, 'Resolved WA Web protocol version');
      } catch (err) {
        this.logger.warn({ err, fallback: FALLBACK_WA_VERSION }, 'fetchLatestBaileysVersion failed; using fallback');
      }

      const socketConfig: Partial<UserFacingSocketConfig> = {
        version,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.baileysLogger as never),
        },
        logger: this.baileysLogger as never,
        browser: [this.config.browserName, this.config.browserPlatform, '1.0.0'],
        markOnlineOnConnect: false,
        emitOwnEvents: true,
        syncFullHistory: this.config.syncFullHistory,
        shouldSyncHistoryMessage: buildHistorySyncPredicate(this.config.syncFullHistory),
        msgRetryCounterCache: this.msgRetryCounterCache as never,
        keepAliveIntervalMs: 25_000,
        connectTimeoutMs: 30_000,
        defaultQueryTimeoutMs: 60_000,
        generateHighQualityLinkPreview: false,
        shouldIgnoreJid: shouldIgnorePassiveJid,
      };

      const sock = this.config.customSocketFactory
        ? await this.config.customSocketFactory(socketConfig)
        : makeWASocket(socketConfig as UserFacingSocketConfig);

      this.sock = sock;
      this.bindSocketEvents(sock, saveCreds);
      return sock;
    } catch (err) {
      this.logger.error({ err }, 'Error initializing Baileys socket');
      if (!this.isExplicitDisconnect) {
        this.setStatus('DISCONNECTED');
        this.scheduleReconnect(false);
      }
      throw err;
    }
  }

  public async disconnect(): Promise<void> {
    this.isExplicitDisconnect = true;
    this.clearReconnectTimer();

    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch (err) {
        this.logger.warn({ err }, 'Error closing socket during disconnect');
      }
      this.sock = null;
    }

    this.setStatus('DISCONNECTED');
  }

  public handleConnectionUpdate(update: Partial<ConnectionState>, sockRef?: WASocket | null): void {
    const { connection, lastDisconnect, qr } = update;
    const activeSock = sockRef ?? this.sock;

    if (qr) {
      try {
        writeFileSync(
          path.join(this.config.authStateDir, 'PAIRING_QR.txt'),
          `${new Date().toISOString()}\n${qr}\n`,
          { encoding: 'utf8', mode: 0o600 }
        );
      } catch (err) {
        this.logger.warn({ err }, 'Could not persist PAIRING_QR.txt');
      }
      this.emit('qr', qr);

      if (
        this.config.pairingMode === 'pairing_code' &&
        this.config.pairingPhone &&
        activeSock &&
        !activeSock.authState?.creds?.registered &&
        !this.pairingRequestedForSocket
      ) {
        this.pairingRequestedForSocket = true;
        void activeSock
          .requestPairingCode(this.config.pairingPhone)
          .then((code) => {
            try {
              writeFileSync(
                path.join(this.config.authStateDir, 'PAIRING_CODE.txt'),
                `${new Date().toISOString()}\n${code}\n`,
                { encoding: 'utf8', mode: 0o600 }
              );
            } catch (err) {
              this.logger.warn({ err }, 'Could not persist PAIRING_CODE.txt');
            }
            this.emit('pairing_code', code);
          })
          .catch((err) => {
            this.pairingRequestedForSocket = false;
            this.logger.error({ err }, 'Failed to request pairing code');
          });
      }
    }

    if (connection === 'open') {
      this.retryCount = 0;
      this.clearReconnectTimer();
      this.setStatus('CONNECTED');
      this.emit('connected');
    } else if (connection === 'close') {
      this.handleConnectionClose(lastDisconnect);
    }

    this.emit('connection.update', update);
  }

  private bindSocketEvents(sock: WASocket, saveCreds: () => Promise<void>): void {
    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
        this.emit('creds.update');
      } catch (err) {
        this.logger.error({ err }, 'Failed saving auth creds');
      }
    });

    sock.ev.on('connection.update', (update) => {
      this.handleConnectionUpdate(update, sock);
    });

    const forwardedEvents = [
      'messages.upsert',
      'messages.update',
      'messages.delete',
      'messages.reaction',
      'messaging-history.set',
      'contacts.upsert',
      'contacts.update',
      'lid-mapping.update',
      'chats.upsert',
      'chats.update',
      'groups.upsert',
      'groups.update',
      'group-participants.update',
      'call',
    ] as const;

    for (const eventName of forwardedEvents) {
      sock.ev.on(eventName, (payload: unknown) => {
        this.emit(eventName, payload);
      });
    }
  }

  private handleConnectionClose(lastDisconnect?: { error?: Error | undefined; date?: Date | undefined }): void {
    if (this.isExplicitDisconnect) {
      return;
    }

    const err = lastDisconnect?.error as { output?: { statusCode?: number }; statusCode?: number } | undefined;
    const statusCode = err?.output?.statusCode ?? err?.statusCode;

    if (statusCode === DisconnectReason.loggedOut) {
      this.setStatus('LOGGED_OUT');
      this.logger.error('Session logged out (401). Stopping auto-reconnect.');
      this.emit('logged_out', lastDisconnect?.error);
      return;
    }

    this.setStatus('DISCONNECTED');
    this.scheduleReconnect(statusCode === DisconnectReason.restartRequired);
  }

  private scheduleReconnect(immediate: boolean): void {
    if (this.isExplicitDisconnect || this.status === 'LOGGED_OUT') {
      return;
    }
    this.clearReconnectTimer();

    if (this.retryCount >= this.config.maxRetries) {
      this.logger.error({ retryCount: this.retryCount }, 'Max reconnect retries exceeded');
      this.emit('max_retries_reached', { retryCount: this.retryCount });
      return;
    }

    const delayMs = immediate
      ? 0
      : Math.min(
          this.config.reconnectBaseDelayMs * Math.pow(2, this.retryCount) + Math.floor(Math.random() * 500),
          this.config.reconnectMaxDelayMs
        );

    this.setStatus('RECONNECTING');
    this.reconnectTimer = setTimeout(() => {
      this.retryCount += 1;
      void this.connect().catch((err) => {
        this.logger.error({ err }, 'Reconnect attempt failed');
      });
    }, delayMs);
  }

  private setStatus(next: ConnectionStatus): void {
    const prev = this.status;
    this.status = next;
    if (prev !== next) {
      this.emit('status_change', { from: prev, to: next });
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
