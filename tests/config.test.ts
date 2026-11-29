import { describe, it, expect } from 'vitest';
import { parseConfig } from '../src/config.js';

describe('parseConfig', () => {
  it('defaults to Live-Only passive settings and normal throttle bounds', () => {
    const cfg = parseConfig({});
    expect(cfg.sync.fullHistory).toBe(false);
    expect(cfg.sync.captureHistoryMessages).toBe(false);
    expect(cfg.waAuthStateDir).toBe('auth_state');
    expect(cfg.waPairingMode).toBe('qr');
    expect(cfg.waBrowserName).toBe('Desktop');
    expect(cfg.waBrowserPlatform).toBe('Desktop');
    expect(cfg.queue.normal).toEqual({
      minBatch: 5,
      maxBatch: 15,
      minFileDelayMs: 1000,
      maxFileDelayMs: 5000,
      minBatchDelayMs: 30000,
      maxBatchDelayMs: 240000,
    });
    expect(cfg.queue.accelerate.minFileDelayMs).toBeGreaterThan(0);
    expect(cfg.queue.accelerate.minBatchDelayMs).toBeGreaterThan(0);
    expect(cfg.mcp.mode).toBe('draft_only');
    expect(cfg.mcp.stageInlineMaxBytes).toBe(3 * 1024 * 1024);
    expect(cfg.mcp.idleTimeoutMs).toBe(300_000);
    expect(cfg.actions.minCooldownMs).toBe(1500);
    expect(cfg.actions.maxPerMinute).toBe(20);

    const noIdle = parseConfig({ WAPRIB_MCP_IDLE_TIMEOUT_MS: '0' });
    expect(noIdle.mcp.idleTimeoutMs).toBe(0);
  });

  it('treats string "false" accurately instead of JS truthiness', () => {
    const cfg = parseConfig({
      WA_SYNC_FULL_HISTORY: 'false',
      WA_CAPTURE_HISTORY_MESSAGES: 'false',
    });
    expect(cfg.sync.fullHistory).toBe(false);
    expect(cfg.sync.captureHistoryMessages).toBe(false);
  });

  it('rejects pairing_code mode without a valid phone number', () => {
    expect(() =>
      parseConfig({
        WA_PAIRING_MODE: 'pairing_code',
        WA_PAIRING_PHONE: '123',
      })
    ).toThrow(/WA_PAIRING_PHONE/);
  });

  it('rejects inverted throttle bounds or sub-minimum zero delays', () => {
    expect(() =>
      parseConfig({
        QUEUE_NORMAL_MIN_BATCH: '20',
        QUEUE_NORMAL_MAX_BATCH: '10',
      })
    ).toThrow(/minBatch/);

    expect(() =>
      parseConfig({
        QUEUE_ACCEL_MIN_FILE_DELAY_MS: '0',
      })
    ).toThrow();
  });
});
