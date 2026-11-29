import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

function defaultIpcSocketPath(cwd: string = process.cwd()): string {
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\waprib-ipc-${hash}`;
  }
  return 'data/waprib.sock';
}

const strictBool = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0', ''])])
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return defaultValue;
      if (typeof val === 'boolean') return val;
      return val === 'true' || val === '1';
    });

const throttleProfileSchema = z
  .object({
    minBatch: z.coerce.number().int().min(1).max(100),
    maxBatch: z.coerce.number().int().min(1).max(100),
    minFileDelayMs: z.coerce.number().int().min(100),
    maxFileDelayMs: z.coerce.number().int().min(100),
    minBatchDelayMs: z.coerce.number().int().min(500),
    maxBatchDelayMs: z.coerce.number().int().min(500),
  })
  .superRefine((p, ctx) => {
    if (p.minBatch > p.maxBatch) {
      ctx.addIssue({
        code: 'custom',
        path: ['minBatch'],
        message: 'minBatch must be <= maxBatch',
      });
    }
    if (p.minFileDelayMs > p.maxFileDelayMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['minFileDelayMs'],
        message: 'minFileDelayMs must be <= maxFileDelayMs',
      });
    }
    if (p.minBatchDelayMs > p.maxBatchDelayMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['minBatchDelayMs'],
        message: 'minBatchDelayMs must be <= maxBatchDelayMs',
      });
    }
  });

export const AppConfigSchema = z
  .object({
    nodeEnv: z.enum(['development', 'production', 'test']).default('production'),
    logLevel: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    dbUrl: z.string().min(1).default('file:data/wa.sqlite'),
    mediaDir: z.string().min(1).default('data/media'),
    waAuthStateDir: z.string().min(1).default('auth_state'),
    waPairingMode: z.enum(['qr', 'pairing_code']).default('qr'),
    waPairingPhone: z
      .string()
      .optional()
      .transform((v) => (v ? v.replace(/\D/g, '') : '')),
    waBrowserName: z.string().min(1).default('Desktop'),
    waBrowserPlatform: z.string().min(1).default('Desktop'),
    reconnect: z
      .object({
        baseDelayMs: z.coerce.number().int().min(500).default(2000),
        maxDelayMs: z.coerce.number().int().min(1000).default(60000),
        maxRetries: z.coerce.number().int().min(1).max(100).default(20),
      })
      .superRefine((r, ctx) => {
        if (r.baseDelayMs > r.maxDelayMs) {
          ctx.addIssue({
            code: 'custom',
            path: ['baseDelayMs'],
            message: 'reconnect.baseDelayMs must be <= maxDelayMs',
          });
        }
      }),
    sync: z.object({
      fullHistory: strictBool(false),
      captureHistoryMessages: strictBool(false),
    }),
    statusBuffer: z.object({
      ttlHours: z.coerce.number().int().min(1).max(48).default(24),
      maxItems: z.coerce.number().int().min(10).max(5000).default(500),
    }),
    media: z.object({
      downloadTimeoutMs: z.coerce.number().int().min(1000).default(25000),
      maxBytes: z.coerce.number().int().min(1024).default(15 * 1024 * 1024),
      maxVideoBytes: z.coerce.number().int().min(1024).default(25 * 1024 * 1024),
    }),
    queue: z.object({
      pollIntervalMs: z.coerce.number().int().min(500).default(5000),
      maxAttempts: z.coerce.number().int().min(1).max(10).default(3),
      normal: throttleProfileSchema,
      accelerate: throttleProfileSchema,
    }),
    mcp: z.object({
      mode: z.enum(['read_only', 'draft_only', 'full']).default('draft_only'),
      stageInlineMaxBytes: z.coerce
        .number()
        .int()
        .min(64 * 1024)
        .max(10 * 1024 * 1024)
        .default(3 * 1024 * 1024),
      stageDir: z.string().min(1).default('data/staged'),
      outboundMediaDir: z.string().min(1).default('data/outbound'),
      idleTimeoutMs: z.coerce.number().int().min(0).max(86_400_000).default(300_000),
    }),
    ipc: z.object({
      socketPath: z.string().min(1).default(defaultIpcSocketPath()),
    }),
    actions: z.object({
      confirmTtlSeconds: z.coerce.number().int().min(30).max(3600).default(300),
      minCooldownMs: z.coerce.number().int().min(250).max(60000).default(1500),
      maxPerMinute: z.coerce.number().int().min(1).max(120).default(20),
    }),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.waPairingMode === 'pairing_code' && cfg.waPairingPhone.length < 8) {
      ctx.addIssue({
        code: 'custom',
        path: ['waPairingPhone'],
        message: 'WA_PAIRING_PHONE (min 8 digits) is required when WA_PAIRING_MODE=pairing_code',
      });
    }
  });

export type ThrottleProfile = z.infer<typeof throttleProfileSchema>;
export type AppConfig = z.infer<typeof AppConfigSchema>;

/**
 * Loads key=value pairs from a local .env file without overriding existing process.env vars.
 */
export function loadDotEnv(cwd: string = process.cwd()): void {
  const envPath = path.resolve(cwd, '.env');
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    const val = line.slice(eqIndex + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function parseConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return AppConfigSchema.parse({
    nodeEnv: env.NODE_ENV || undefined,
    logLevel: env.LOG_LEVEL || undefined,
    dbUrl: env.DB_URL || undefined,
    mediaDir: env.MEDIA_DIR || undefined,
    waAuthStateDir: env.WA_AUTH_STATE_DIR || undefined,
    waPairingMode: env.WA_PAIRING_MODE || undefined,
    waPairingPhone: env.WA_PAIRING_PHONE || undefined,
    waBrowserName: env.WA_BROWSER_NAME || undefined,
    waBrowserPlatform: env.WA_BROWSER_PLATFORM || undefined,
    reconnect: {
      baseDelayMs: env.WA_RECONNECT_BASE_DELAY_MS || undefined,
      maxDelayMs: env.WA_RECONNECT_MAX_DELAY_MS || undefined,
      maxRetries: env.WA_RECONNECT_MAX_RETRIES || undefined,
    },
    sync: {
      fullHistory: env.WA_SYNC_FULL_HISTORY,
      captureHistoryMessages: env.WA_CAPTURE_HISTORY_MESSAGES,
    },
    statusBuffer: {
      ttlHours: env.STATUS_BUFFER_TTL_HOURS || undefined,
      maxItems: env.STATUS_BUFFER_MAX_ITEMS || undefined,
    },
    media: {
      downloadTimeoutMs: env.MEDIA_DOWNLOAD_TIMEOUT_MS || undefined,
      maxBytes: env.MEDIA_MAX_BYTES || undefined,
      maxVideoBytes: env.MEDIA_MAX_VIDEO_BYTES || undefined,
    },
    queue: {
      pollIntervalMs: env.QUEUE_POLL_INTERVAL_MS || undefined,
      maxAttempts: env.QUEUE_MAX_ATTEMPTS || undefined,
      normal: {
        minBatch: env.QUEUE_NORMAL_MIN_BATCH || 5,
        maxBatch: env.QUEUE_NORMAL_MAX_BATCH || 15,
        minFileDelayMs: env.QUEUE_NORMAL_MIN_FILE_DELAY_MS || 1000,
        maxFileDelayMs: env.QUEUE_NORMAL_MAX_FILE_DELAY_MS || 5000,
        minBatchDelayMs: env.QUEUE_NORMAL_MIN_BATCH_DELAY_MS || 30000,
        maxBatchDelayMs: env.QUEUE_NORMAL_MAX_BATCH_DELAY_MS || 240000,
      },
      accelerate: {
        minBatch: env.QUEUE_ACCEL_MIN_BATCH || 20,
        maxBatch: env.QUEUE_ACCEL_MAX_BATCH || 35,
        minFileDelayMs: env.QUEUE_ACCEL_MIN_FILE_DELAY_MS || 400,
        maxFileDelayMs: env.QUEUE_ACCEL_MAX_FILE_DELAY_MS || 1200,
        minBatchDelayMs: env.QUEUE_ACCEL_MIN_BATCH_DELAY_MS || 5000,
        maxBatchDelayMs: env.QUEUE_ACCEL_MAX_BATCH_DELAY_MS || 15000,
      },
    },
    mcp: {
      mode: env.WAPRIB_MCP_MODE || undefined,
      stageInlineMaxBytes: env.WA_STAGE_INLINE_MAX_BYTES || undefined,
      stageDir: env.WA_STAGE_DIR || undefined,
      outboundMediaDir: env.WAPRIB_OUTBOUND_MEDIA_DIR || undefined,
      idleTimeoutMs: env.WAPRIB_MCP_IDLE_TIMEOUT_MS || undefined,
    },
    ipc: {
      socketPath: env.WA_IPC_SOCKET_PATH || undefined,
    },
    actions: {
      confirmTtlSeconds: env.WA_ACTION_CONFIRM_TTL_SECONDS || undefined,
      minCooldownMs: env.WA_ACTION_MIN_COOLDOWN_MS || undefined,
      maxPerMinute: env.WA_ACTION_MAX_PER_MINUTE || undefined,
    },
  });
}
