import {
  BufferJSON,
  downloadMediaMessage,
  normalizeMessageContent,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import { pino, type LevelWithSilent, type Logger } from 'pino';
import type {
  MediaDownloadOptions,
  MediaDownloadResult,
  MediaDownloader,
} from './types.js';

export const DEFAULT_MEDIA_TIMEOUT_MS = 25_000;
export const DEFAULT_MEDIA_MAX_BYTES = 15 * 1024 * 1024;

class MediaTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Media download timed out after ${timeoutMs}ms`);
    this.name = 'MediaTimeoutError';
  }
}

export type DownloadBytesFn = (
  message: WAMessage,
  sock: Pick<WASocket, 'updateMediaMessage'> | null,
  logger: Logger
) => Promise<Buffer>;

export interface BaileysMediaDownloaderDeps {
  getSocket: () => Pick<WASocket, 'updateMediaMessage'> | null;
  defaultTimeoutMs?: number;
  defaultMaxBytes?: number;
  logLevel?: LevelWithSilent;
  downloadFn?: DownloadBytesFn;
}

interface InspectedMedia {
  mimeType: string;
  declaredBytes?: number;
  hasMedia: boolean;
}

function toNumber(val: unknown): number | undefined {
  if (val === null || val === undefined) return undefined;
  if (typeof val === 'object' && 'low' in val) {
    const n = Number((val as { low?: number }).low);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function inspectMessageMedia(msg: WAMessage): InspectedMedia {
  const unwrapped = normalizeMessageContent(msg?.message);
  if (!unwrapped) {
    return { mimeType: 'application/octet-stream', hasMedia: false };
  }

  if (unwrapped.imageMessage) {
    return {
      mimeType: unwrapped.imageMessage.mimetype || 'image/jpeg',
      declaredBytes: toNumber(unwrapped.imageMessage.fileLength),
      hasMedia: true,
    };
  }
  if (unwrapped.videoMessage) {
    return {
      mimeType: unwrapped.videoMessage.mimetype || 'video/mp4',
      declaredBytes: toNumber(unwrapped.videoMessage.fileLength),
      hasMedia: true,
    };
  }
  if (unwrapped.audioMessage) {
    return {
      mimeType: unwrapped.audioMessage.mimetype || 'audio/ogg; codecs=opus',
      declaredBytes: toNumber(unwrapped.audioMessage.fileLength),
      hasMedia: true,
    };
  }
  if (unwrapped.documentMessage) {
    return {
      mimeType: unwrapped.documentMessage.mimetype || 'application/octet-stream',
      declaredBytes: toNumber(unwrapped.documentMessage.fileLength),
      hasMedia: true,
    };
  }
  if (unwrapped.stickerMessage) {
    return {
      mimeType: unwrapped.stickerMessage.mimetype || 'image/webp',
      declaredBytes: toNumber(unwrapped.stickerMessage.fileLength),
      hasMedia: true,
    };
  }

  return { mimeType: 'application/octet-stream', hasMedia: false };
}

function reviveMessage(raw: unknown): WAMessage | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw, BufferJSON.reviver) as WAMessage;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    return raw as WAMessage;
  }
  return null;
}

function isExpiredMediaError(err: unknown): boolean {
  const status = (err as { status?: number; output?: { statusCode?: number } })?.status ??
    (err as { output?: { statusCode?: number } })?.output?.statusCode;
  if (status === 404 || status === 410) return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes('404') || msg.includes('410') || msg.includes('expired') || msg.includes('gone');
}

const defaultDownloadBytes: DownloadBytesFn = async (msg, sock, logger) => {
  const ctx = {
    logger: logger as never,
    reuploadRequest: (m: WAMessage) => {
      if (!sock) {
        return Promise.reject(new Error('WhatsApp socket unavailable for media reupload'));
      }
      return sock.updateMediaMessage(m);
    },
  };
  return (await downloadMediaMessage(msg, 'buffer', {}, ctx)) as Buffer;
};

/**
 * Bounded media downloader adapter implementing the `MediaDownloader` seam.
 * Enforces hard timeouts and pre/post byte caps without containing DB or throttling logic.
 */
export class BaileysMediaDownloader implements MediaDownloader {
  private readonly logger: Logger;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxBytes: number;
  private readonly downloadFn: DownloadBytesFn;

  constructor(private readonly deps: BaileysMediaDownloaderDeps) {
    this.logger = pino({ level: deps.logLevel ?? 'silent', base: { mod: 'wa-media' } });
    this.defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
    this.defaultMaxBytes = deps.defaultMaxBytes ?? DEFAULT_MEDIA_MAX_BYTES;
    this.downloadFn = deps.downloadFn ?? defaultDownloadBytes;
  }

  public async download(
    rawMessage: unknown,
    options: MediaDownloadOptions = {}
  ): Promise<MediaDownloadResult> {
    const msg = reviveMessage(rawMessage);
    if (!msg) {
      return {
        buffer: null,
        mimeType: null,
        skipReason: 'NO_MEDIA',
        errorMessage: 'Invalid or unparseable raw message payload',
      };
    }

    const meta = inspectMessageMedia(msg);
    if (!meta.hasMedia) {
      return {
        buffer: null,
        mimeType: null,
        skipReason: 'NO_MEDIA',
        errorMessage: 'Message contains no downloadable media attachment',
      };
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxBytes = options.maxBytes ?? this.defaultMaxBytes;

    if (meta.declaredBytes !== undefined && meta.declaredBytes > maxBytes) {
      return {
        buffer: null,
        mimeType: meta.mimeType,
        skipReason: 'TOO_LARGE',
        declaredBytes: meta.declaredBytes,
      };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const sock = this.deps.getSocket();
      const downloadPromise = this.downloadFn(msg, sock, this.logger);
      void downloadPromise.catch(() => undefined);

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new MediaTimeoutError(timeoutMs)), timeoutMs);
      });

      const buffer = await Promise.race([downloadPromise, timeoutPromise]);
      if (!buffer || buffer.length === 0) {
        return {
          buffer: null,
          mimeType: meta.mimeType,
          skipReason: 'DOWNLOAD_FAILED',
          declaredBytes: meta.declaredBytes,
          errorMessage: 'Downloaded media buffer was empty',
        };
      }

      if (buffer.length > maxBytes) {
        return {
          buffer: null,
          mimeType: meta.mimeType,
          skipReason: 'TOO_LARGE',
          declaredBytes: meta.declaredBytes,
        };
      }

      return {
        buffer,
        mimeType: meta.mimeType,
        declaredBytes: meta.declaredBytes,
      };
    } catch (err) {
      if (err instanceof MediaTimeoutError) {
        return {
          buffer: null,
          mimeType: meta.mimeType,
          skipReason: 'TIMEOUT',
          declaredBytes: meta.declaredBytes,
          errorMessage: err.message,
        };
      }
      if (isExpiredMediaError(err)) {
        return {
          buffer: null,
          mimeType: meta.mimeType,
          skipReason: 'EXPIRED',
          declaredBytes: meta.declaredBytes,
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
      return {
        buffer: null,
        mimeType: meta.mimeType,
        skipReason: 'DOWNLOAD_FAILED',
        declaredBytes: meta.declaredBytes,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
