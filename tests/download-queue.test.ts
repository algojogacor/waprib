import { describe, it, expect, vi } from 'vitest';
import {
  ThrottledMediaDownloadWorker,
  type DownloadQueueConfig,
  type MediaQueueStore,
  type RawMediaWriter,
} from '../src/gatherer/download-queue.js';
import type { QueuedMediaJob } from '../src/gatherer/store.js';
import type { MediaDownloader } from '../src/whatsapp/types.js';

function makeConfig(): DownloadQueueConfig {
  return {
    pollIntervalMs: 5000,
    maxAttempts: 3,
    downloadTimeoutMs: 25_000,
    maxMediaBytes: 15_000_000,
    maxVideoBytes: 25_000_000,
    normal: {
      minBatch: 5,
      maxBatch: 15,
      minFileDelayMs: 1000,
      maxFileDelayMs: 5000,
      minBatchDelayMs: 30_000,
      maxBatchDelayMs: 240_000,
    },
    accelerate: {
      minBatch: 20,
      maxBatch: 35,
      minFileDelayMs: 400,
      maxFileDelayMs: 1200,
      minBatchDelayMs: 5000,
      maxBatchDelayMs: 15_000,
    },
    logLevel: 'silent',
  };
}

function makeJob(id: string, priority: number, attempts = 1): QueuedMediaJob {
  return {
    assetId: id,
    messageId: `msg-${id}`,
    chatJid: '628111@s.whatsapp.net',
    providerMessageKey: `key-${id}`,
    mediaType: 'IMAGE',
    originalFilename: null,
    mimeType: 'image/jpeg',
    priority,
    attempts,
    createdAt: '2026-11-30T00:00:00.000Z',
    rawMessageJson: '{}',
  };
}

describe('ThrottledMediaDownloadWorker', () => {
  it('enforces the exact same randomized normal throttle bounds for LIVE and HISTORY_SYNC jobs', async () => {
    const sleepCalls: number[] = [];
    const jobs = [makeJob('live-1', 10), makeJob('hist-1', 0)];
    let accel = false;

    const store: MediaQueueStore = {
      recoverStaleDownloadingJobs: vi.fn(async () => 0),
      isAccelerateModeActive: vi.fn(async () => accel),
      claimNextMediaBatch: vi.fn(async (limit) => {
        if (!accel) {
          expect(limit).toBeGreaterThanOrEqual(5);
          expect(limit).toBeLessThanOrEqual(15);
        } else {
          expect(limit).toBeGreaterThanOrEqual(20);
          expect(limit).toBeLessThanOrEqual(35);
        }
        return jobs.splice(0, limit);
      }),
      markMediaDownloaded: vi.fn(async () => {}),
      markMediaAttemptResult: vi.fn(async () => {}),
    };

    const storage: RawMediaWriter = {
      writeRaw: vi.fn(async ({ assetId, buffer }) => ({
        relativePath: `2026-11/${assetId}.jpg`,
        absolutePath: `/tmp/${assetId}.jpg`,
        byteSize: buffer.length,
        sha256: 'abc',
      })),
    };

    const downloader: MediaDownloader = {
      download: vi.fn(async () => ({ buffer: Buffer.from([1, 2, 3]), mimeType: 'image/jpeg' })),
    };

    const worker = new ThrottledMediaDownloadWorker({
      store,
      storage,
      downloader,
      config: makeConfig(),
      rng: () => 0.5,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const outcome = await worker.processOneBatch();
    expect(outcome.mode).toBe('NORMAL');
    expect(outcome.claimed).toBe(2);
    expect(outcome.downloaded).toBe(2);
    expect(outcome.fileDelaysMs).toHaveLength(1);
    expect(outcome.fileDelaysMs[0]).toBeGreaterThanOrEqual(1000);
    expect(outcome.fileDelaysMs[0]).toBeLessThanOrEqual(5000);
    expect(outcome.nextDelayMs).toBeGreaterThanOrEqual(30_000);
    expect(outcome.nextDelayMs).toBeLessThanOrEqual(240_000);
    expect(sleepCalls).toEqual(outcome.fileDelaysMs);

    // Switch to manual accelerate mode: narrower delays, larger batch, STILL non-zero jitter
    accel = true;
    jobs.push(makeJob('hist-2', 0), makeJob('hist-3', 0));
    const accelOutcome = await worker.processOneBatch();
    expect(accelOutcome.mode).toBe('ACCELERATED');
    expect(accelOutcome.fileDelaysMs[0]).toBeGreaterThanOrEqual(400);
    expect(accelOutcome.fileDelaysMs[0]).toBeLessThanOrEqual(1200);
    expect(accelOutcome.nextDelayMs).toBeGreaterThanOrEqual(5000);
    expect(accelOutcome.nextDelayMs).toBeLessThanOrEqual(15_000);
    expect(store.claimNextMediaBatch).toHaveBeenLastCalledWith(
      expect.any(Number),
      expect.any(String)
    );
    const secondLimit = vi.mocked(store.claimNextMediaBatch).mock.calls[1]![0];
    expect(secondLimit).toBeGreaterThanOrEqual(20);
    expect(secondLimit).toBeLessThanOrEqual(35);
  });

  it('requeues transient TIMEOUT errors below maxAttempts and marks terminal failures cleanly', async () => {
    const retryStore: MediaQueueStore = {
      recoverStaleDownloadingJobs: vi.fn(async () => 1),
      isAccelerateModeActive: vi.fn(async () => false),
      claimNextMediaBatch: vi.fn(async () => [
        makeJob('j-retry', 10, 1),
        makeJob('j-maxed', 10, 3),
        makeJob('j-expired', 0, 1),
      ]),
      markMediaDownloaded: vi.fn(async () => {}),
      markMediaAttemptResult: vi.fn(async () => {}),
    };

    const downloader: MediaDownloader = {
      download: vi
        .fn()
        .mockResolvedValueOnce({ buffer: null, mimeType: 'image/jpeg', skipReason: 'TIMEOUT' })
        .mockResolvedValueOnce({ buffer: null, mimeType: 'image/jpeg', skipReason: 'TIMEOUT' })
        .mockResolvedValueOnce({ buffer: null, mimeType: 'audio/ogg', skipReason: 'EXPIRED' }),
    };

    const worker = new ThrottledMediaDownloadWorker({
      store: retryStore,
      storage: { writeRaw: vi.fn() },
      downloader,
      config: makeConfig(),
      sleep: async () => {},
      now: () => Date.parse('2026-11-30T00:00:00.000Z'),
    });

    await worker.start();
    await worker.stop();
    expect(retryStore.recoverStaleDownloadingJobs).toHaveBeenCalledTimes(1);

    const out = await worker.processOneBatch();
    expect(out.requeued).toBe(1);
    expect(out.failedOrSkipped).toBe(2);

    expect(retryStore.markMediaAttemptResult).toHaveBeenNthCalledWith(1, 'j-retry', {
      status: 'PENDING_DOWNLOAD',
      lastError: 'TIMEOUT',
      nextAttemptAt: '2026-11-30T00:01:00.000Z',
    });
    expect(retryStore.markMediaAttemptResult).toHaveBeenNthCalledWith(2, 'j-maxed', {
      status: 'TIMEOUT',
      lastError: 'TIMEOUT',
    });
    expect(retryStore.markMediaAttemptResult).toHaveBeenNthCalledWith(3, 'j-expired', {
      status: 'EXPIRED',
      lastError: 'WhatsApp media CDN expired',
    });
  });
});
