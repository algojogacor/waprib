import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino, type Logger } from 'pino';
import qrcode from 'qrcode-terminal';
import type { Client } from '@libsql/client';
import { ActionAuditStore } from './actions/audit-store.js';
import { ActionGate } from './actions/gate.js';
import { ActionRateLimiter } from './actions/rate-limiter.js';
import { ActionService } from './actions/service.js';
import { loadDotEnv, parseConfig, type AppConfig } from './config.js';
import { createDbClient } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { ThrottledMediaDownloadWorker } from './gatherer/download-queue.js';
import { GathererEventHandler } from './gatherer/handler.js';
import { RawMediaStorage } from './gatherer/media-storage.js';
import { ReadRepository } from './gatherer/read-repository.js';
import { EphemeralStatusBuffer } from './gatherer/status-buffer.js';
import { GathererStore } from './gatherer/store.js';
import { DaemonIpcServer } from './ipc/server.js';
import { BaileysActions } from './whatsapp/actions.js';
import {
  WhatsAppConnection,
  type WhatsAppConnectionConfig,
} from './whatsapp/connection.js';
import {
  BaileysMediaDownloader,
  type DownloadBytesFn,
} from './whatsapp/media-download.js';
import { createWhatsAppNormalizer } from './whatsapp/normalizer.js';

export interface PassiveGathererApp {
  config: AppConfig;
  db: Client;
  store: GathererStore;
  readRepo: ReadRepository;
  auditStore: ActionAuditStore;
  actionGate: ActionGate;
  ipcServer: DaemonIpcServer;
  statusBuffer: EphemeralStatusBuffer;
  connection: WhatsAppConnection;
  handler: GathererEventHandler;
  downloadWorker: ThrottledMediaDownloadWorker;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateAppOverrides {
  connectionConfig?: Partial<WhatsAppConnectionConfig>;
  downloadFn?: DownloadBytesFn;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  printQr?: boolean;
}

export async function createPassiveGathererApp(
  config: AppConfig,
  overrides: CreateAppOverrides = {}
): Promise<PassiveGathererApp> {
  const logger: Logger = pino({ level: config.logLevel, base: { mod: 'app' } });
  const db = await createDbClient({ url: config.dbUrl });
  const migrationResult = await runMigrations(db);
  logger.info(
    { applied: migrationResult.applied, skipped: migrationResult.skipped },
    'Database migrations ready'
  );

  const store = new GathererStore(db);
  const readRepo = new ReadRepository(db);
  const auditStore = new ActionAuditStore(db);
  const storage = new RawMediaStorage(config.mediaDir);
  const statusBuffer = new EphemeralStatusBuffer({
    ttlHours: config.statusBuffer.ttlHours,
    maxItems: config.statusBuffer.maxItems,
  });

  const connection = new WhatsAppConnection({
    authStateDir: config.waAuthStateDir,
    pairingMode: config.waPairingMode,
    pairingPhone: config.waPairingPhone,
    browserName: config.waBrowserName,
    browserPlatform: config.waBrowserPlatform,
    syncFullHistory: config.sync.fullHistory,
    reconnectBaseDelayMs: config.reconnect.baseDelayMs,
    reconnectMaxDelayMs: config.reconnect.maxDelayMs,
    maxRetries: config.reconnect.maxRetries,
    logLevel: config.logLevel,
    ...overrides.connectionConfig,
  });

  const normalizer = createWhatsAppNormalizer({
    getSelfJid: () => connection.getSelfJid(),
  });
  const downloader = new BaileysMediaDownloader({
    getSocket: () => connection.getSocket(),
    defaultTimeoutMs: config.media.downloadTimeoutMs,
    defaultMaxBytes: config.media.maxBytes,
    logLevel: config.logLevel,
    downloadFn: overrides.downloadFn,
  });

  const handler = new GathererEventHandler({
    source: connection,
    normalizer,
    store,
    statusBuffer,
    limits: {
      maxMediaBytes: config.media.maxBytes,
      maxVideoBytes: config.media.maxVideoBytes,
    },
    captureHistoryMessages: config.sync.captureHistoryMessages,
    logLevel: config.logLevel,
  });
  handler.bind();

  const downloadWorker = new ThrottledMediaDownloadWorker({
    store,
    storage,
    downloader,
    config: {
      pollIntervalMs: config.queue.pollIntervalMs,
      maxAttempts: config.queue.maxAttempts,
      downloadTimeoutMs: config.media.downloadTimeoutMs,
      maxMediaBytes: config.media.maxBytes,
      maxVideoBytes: config.media.maxVideoBytes,
      normal: config.queue.normal,
      accelerate: config.queue.accelerate,
      logLevel: config.logLevel,
    },
    sleep: overrides.sleep,
  });

  if (overrides.printQr !== false) {
    connection.on('qr', (qr: string) => {
      if (config.waPairingMode === 'qr') {
        console.log('\n=== SCAN QR CODE WHATSAPP (Perangkat Tertaut) ===');
        qrcode.generate(qr, { small: true });
        console.log(`QR also saved in ${config.waAuthStateDir}/PAIRING_QR.txt\n`);
      }
    });
    connection.on('pairing_code', (code: string) => {
      console.log(`\n=== WA PAIRING CODE: ${code} ===\n`);
    });
  }

  connection.on('connected', () => {
    logger.info(
      {
        mode: config.sync.fullHistory || config.sync.captureHistoryMessages ? 'HISTORY_SYNC' : 'LIVE_ONLY',
        authDir: config.waAuthStateDir,
        mediaDir: config.mediaDir,
      },
      'WhatsApp passive gatherer connected'
    );
  });

  connection.on('logged_out', () => {
    logger.error('WhatsApp session logged out. Delete auth_state and re-pair manually.');
  });

  const startedAtMs = Date.now();
  const waActions = new BaileysActions({
    getSocket: () => connection.getSocket(),
  });
  const actionService = new ActionService({
    waActions,
    mediaDownloader: downloader,
    stageDir: config.mcp.stageDir,
    maxStatusMediaBytes: config.media.maxVideoBytes,
  });
  const rateLimiter = new ActionRateLimiter({
    minCooldownMs: config.actions.minCooldownMs,
    maxPerMinute: config.actions.maxPerMinute,
  });
  const actionGate = new ActionGate({
    auditStore,
    readContext: readRepo,
    statusBuffer,
    rateLimiter,
    allowedMediaDirs: [config.mcp.outboundMediaDir, config.mcp.stageDir],
    getMode: () => config.mcp.mode,
    confirmTtlSeconds: config.actions.confirmTtlSeconds,
    dispatcher: (frozen) => actionService.dispatch(frozen),
  });
  const ipcServer = new DaemonIpcServer({
    socketPath: config.ipc.socketPath,
    getHealth: () => ({
      connectionStatus: connection.getStatus(),
      retryCount: connection.getRetryCount(),
      syncMode:
        config.sync.fullHistory || config.sync.captureHistoryMessages
          ? 'HISTORY_SYNC'
          : 'LIVE_ONLY',
      mcpMode: config.mcp.mode,
      pid: process.pid,
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
    }),
    statusBuffer,
    waActions,
    actionGate,
    archiveStats: store,
    readRepo,
    auditStore,
    persistGroupMetadata: (meta) => store.upsertLiveGroupMetadata(meta),
  });

  let stopped = false;

  return {
    config,
    db,
    store,
    readRepo,
    auditStore,
    actionGate,
    ipcServer,
    statusBuffer,
    connection,
    handler,
    downloadWorker,
    async start() {
      fs.mkdirSync(config.mcp.stageDir, { recursive: true });
      fs.mkdirSync(config.mcp.outboundMediaDir, { recursive: true });
      await ipcServer.start();
      logger.info(
        { socketPath: config.ipc.socketPath, mcpMode: config.mcp.mode },
        'Daemon local IPC listening'
      );
      await downloadWorker.start();
      await connection.connect();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await ipcServer.stop();
      await downloadWorker.stop();
      await handler.flush();
      await connection.disconnect();
      db.close();
    },
  };
}

function normalizeComparablePath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isMainEntrypoint(
  argv1: string | undefined = process.argv[1],
  pmExecPath: string | undefined = process.env.pm_exec_path,
  moduleUrl: string = import.meta.url
): boolean {
  const selfPath = normalizeComparablePath(fileURLToPath(moduleUrl));
  if (argv1 && normalizeComparablePath(argv1) === selfPath) {
    return true;
  }
  return Boolean(pmExecPath && normalizeComparablePath(pmExecPath) === selfPath);
}

if (isMainEntrypoint()) {
  loadDotEnv();
  const config = parseConfig();
  createPassiveGathererApp(config)
    .then(async (app) => {
      const shutdown = async (signal: string) => {
        console.log(`\n[waprib] Received ${signal}, shutting down cleanly...`);
        await app.stop();
        process.exit(0);
      };
      process.on('SIGINT', () => void shutdown('SIGINT'));
      process.on('SIGTERM', () => void shutdown('SIGTERM'));
      await app.start();
    })
    .catch((err) => {
      console.error('[waprib] Fatal startup error:', err);
      process.exit(1);
    });
}
