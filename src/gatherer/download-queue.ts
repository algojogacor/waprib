import { pino, type LevelWithSilent, type Logger } from 'pino';
import type { ThrottleProfile } from '../config.js';
import type { MediaDownloader } from '../whatsapp/types.js';
import type { RawMediaWriteInput, RawMediaWriteResult } from './media-storage.js';
import type { QueuedMediaJob } from './store.js';

export interface MediaQueueStore {
  recoverStaleDownloadingJobs(): Promise<number>;
  isAccelerateModeActive(nowMs?: number): Promise<boolean>;
  claimNextMediaBatch(limit: number, nowIso?: string): Promise<QueuedMediaJob[]>;
  markMediaDownloaded(
    assetId: string,
    info: { localPath: string; actualByteSize: number; sha256: string; mimeType?: string | null }
  ): Promise<void>;
  markMediaAttemptResult(
    assetId: string,
    result: {
      status: 'PENDING_DOWNLOAD' | 'SKIPPED_TOO_LARGE' | 'TIMEOUT' | 'EXPIRED' | 'FAILED';
      lastError?: string | null;
      nextAttemptAt?: string | null;
    }
  ): Promise<void>;
}

export interface RawMediaWriter {
  writeRaw(input: RawMediaWriteInput): Promise<RawMediaWriteResult>;
}

export interface DownloadQueueConfig {
  pollIntervalMs: number;
  maxAttempts: number;
  downloadTimeoutMs: number;
  maxMediaBytes: number;
  maxVideoBytes: number;
  normal: ThrottleProfile;
  accelerate: ThrottleProfile;
  logLevel?: LevelWithSilent;
}

export interface DownloadQueueDeps {
  store: MediaQueueStore;
  storage: RawMediaWriter;
  downloader: MediaDownloader;
  config: DownloadQueueConfig;
  rng?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface BatchRunOutcome {
  mode: 'NORMAL' | 'ACCELERATED';
  claimed: number;
  downloaded: number;
  requeued: number;
  failedOrSkipped: number;
  fileDelaysMs: number[];
  nextDelayMs: number;
}

export function randomIntInclusive(min: number, max: number, rng: () => number = Math.random): number {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  if (hi <= lo) return lo;
  return Math.floor(rng() * (hi - lo + 1)) + lo;
}

function defaultAbortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Randomized throttled media download worker.
 *
 * `priority` (LIVE vs HISTORY_SYNC) controls SQL claim order only; BOTH share the
 * exact same randomized batch size, intra-batch file delay, and inter-batch delay.
 */
export class ThrottledMediaDownloadWorker {
  private readonly logger: Logger;
  private readonly rng: () => number;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private running = false;

  constructor(private readonly deps: DownloadQueueDeps) {
    this.logger = pino({ level: deps.config.logLevel ?? 'info', base: { mod: 'media-queue' } });
    this.rng = deps.rng ?? Math.random;
    this.sleepFn = deps.sleep ?? defaultAbortableSleep;
    this.now = deps.now ?? Date.now;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public async start(): Promise<void> {
    if (this.running) return;
    const recovered = await this.deps.store.recoverStaleDownloadingJobs();
    if (recovered > 0) {
      this.logger.info({ recovered }, 'Recovered interrupted DOWNLOADING jobs back to PENDING_DOWNLOAD');
    }

    this.running = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    this.loopPromise = this.runLoop(signal);
  }

  public async stop(): Promise<void> {
    this.running = false;
    this.abortController?.abort();
    if (this.loopPromise) {
      await this.loopPromise.catch(() => undefined);
      this.loopPromise = null;
    }
    this.abortController = null;
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    while (this.running && !signal.aborted) {
      let delayMs = this.deps.config.pollIntervalMs;
      try {
        const outcome = await this.processOneBatch(signal);
        delayMs = outcome.nextDelayMs;
      } catch (err) {
        this.logger.error({ err }, 'Unexpected error in throttled media queue batch');
        delayMs = this.deps.config.pollIntervalMs;
      }
      if (!this.running || signal.aborted) break;
      await this.sleepFn(delayMs, signal);
    }
  }

  public async processOneBatch(signal: AbortSignal = new AbortController().signal): Promise<BatchRunOutcome> {
    const nowMs = this.now();
    const accelerated = await this.deps.store.isAccelerateModeActive(nowMs);
    const mode: 'NORMAL' | 'ACCELERATED' = accelerated ? 'ACCELERATED' : 'NORMAL';
    const profile = accelerated ? this.deps.config.accelerate : this.deps.config.normal;

    const batchLimit = randomIntInclusive(profile.minBatch, profile.maxBatch, this.rng);
    const jobs = await this.deps.store.claimNextMediaBatch(batchLimit, new Date(nowMs).toISOString());

    if (jobs.length === 0) {
      return {
        mode,
        claimed: 0,
        downloaded: 0,
        requeued: 0,
        failedOrSkipped: 0,
        fileDelaysMs: [],
        nextDelayMs: this.deps.config.pollIntervalMs,
      };
    }

    let downloaded = 0;
    let requeued = 0;
    let failedOrSkipped = 0;
    const fileDelaysMs: number[] = [];

    for (let i = 0; i < jobs.length; i++) {
      if (signal.aborted) break;
      const job = jobs[i]!;
      const maxBytes =
        job.mediaType === 'VIDEO'
          ? this.deps.config.maxVideoBytes
          : this.deps.config.maxMediaBytes;

      const result = await this.deps.downloader.download(job.rawMessageJson, {
        timeoutMs: this.deps.config.downloadTimeoutMs,
        maxBytes,
      });

      if (result.buffer) {
        const stored = await this.deps.storage.writeRaw({
          assetId: job.assetId,
          buffer: result.buffer,
          mimeType: result.mimeType || job.mimeType,
          originalFilename: job.originalFilename,
          createdAt: new Date(job.createdAt),
        });
        await this.deps.store.markMediaDownloaded(job.assetId, {
          localPath: stored.relativePath,
          actualByteSize: stored.byteSize,
          sha256: stored.sha256,
          mimeType: result.mimeType || job.mimeType,
        });
        downloaded += 1;
      } else {
        const reason = result.skipReason;
        if (reason === 'TOO_LARGE') {
          await this.deps.store.markMediaAttemptResult(job.assetId, {
            status: 'SKIPPED_TOO_LARGE',
            lastError: result.errorMessage || `Exceeded byte cap ${maxBytes}`,
          });
          failedOrSkipped += 1;
        } else if (reason === 'EXPIRED') {
          await this.deps.store.markMediaAttemptResult(job.assetId, {
            status: 'EXPIRED',
            lastError: result.errorMessage || 'WhatsApp media CDN expired',
          });
          failedOrSkipped += 1;
        } else if (reason === 'NO_MEDIA') {
          await this.deps.store.markMediaAttemptResult(job.assetId, {
            status: 'FAILED',
            lastError: result.errorMessage || 'No media payload',
          });
          failedOrSkipped += 1;
        } else if (job.attempts < this.deps.config.maxAttempts) {
          const backoffMs = 60_000 * Math.pow(2, Math.max(0, job.attempts - 1));
          const nextAt = new Date(this.now() + backoffMs).toISOString();
          await this.deps.store.markMediaAttemptResult(job.assetId, {
            status: 'PENDING_DOWNLOAD',
            lastError: result.errorMessage || reason || 'Transient error',
            nextAttemptAt: nextAt,
          });
          requeued += 1;
        } else {
          await this.deps.store.markMediaAttemptResult(job.assetId, {
            status: reason === 'TIMEOUT' ? 'TIMEOUT' : 'FAILED',
            lastError: result.errorMessage || reason || 'Max attempts reached',
          });
          failedOrSkipped += 1;
        }
      }

      if (i < jobs.length - 1 && !signal.aborted) {
        const fileDelay = randomIntInclusive(
          profile.minFileDelayMs,
          profile.maxFileDelayMs,
          this.rng
        );
        fileDelaysMs.push(fileDelay);
        await this.sleepFn(fileDelay, signal);
      }
    }

    const nextDelayMs = randomIntInclusive(
      profile.minBatchDelayMs,
      profile.maxBatchDelayMs,
      this.rng
    );

    this.logger.info(
      {
        mode,
        claimed: jobs.length,
        downloaded,
        requeued,
        failedOrSkipped,
        nextBatchDelayMs: nextDelayMs,
      },
      'Completed throttled media download batch'
    );

    return {
      mode,
      claimed: jobs.length,
      downloaded,
      requeued,
      failedOrSkipped,
      fileDelaysMs,
      nextDelayMs,
    };
  }
}
