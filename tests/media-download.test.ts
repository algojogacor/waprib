import { describe, it, expect, vi } from 'vitest';
import { BufferJSON } from '@whiskeysockets/baileys';
import { BaileysMediaDownloader } from '../src/whatsapp/media-download.js';

describe('BaileysMediaDownloader', () => {
  it('revives serialized BufferJSON message and returns raw bytes within limits', async () => {
    const serialized = JSON.stringify(
      {
        key: { remoteJid: '628111@s.whatsapp.net', id: 'IMG-1' },
        message: {
          imageMessage: {
            mimetype: 'image/png',
            fileLength: 4,
            mediaKey: Uint8Array.from([9, 8, 7]),
          },
        },
      },
      BufferJSON.replacer
    );

    const downloadFn = vi.fn(async (msg) => {
      expect(Buffer.isBuffer(msg.message?.imageMessage?.mediaKey)).toBe(true);
      return Buffer.from([1, 2, 3, 4]);
    });

    const downloader = new BaileysMediaDownloader({
      getSocket: () => null,
      logLevel: 'silent',
      downloadFn,
    });

    const res = await downloader.download(serialized, { maxBytes: 1024, timeoutMs: 500 });
    expect(res.skipReason).toBeUndefined();
    expect(res.mimeType).toBe('image/png');
    expect(res.buffer?.equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
  });

  it('rejects declared oversized attachments before transferring a single byte', async () => {
    const downloadFn = vi.fn(async () => Buffer.from([1]));
    const downloader = new BaileysMediaDownloader({
      getSocket: () => null,
      logLevel: 'silent',
      downloadFn,
    });

    const res = await downloader.download(
      {
        key: { remoteJid: '628111@s.whatsapp.net', id: 'VID-BIG' },
        message: {
          videoMessage: { mimetype: 'video/mp4', fileLength: 30_000_000 },
        },
      },
      { maxBytes: 25_000_000 }
    );

    expect(res.buffer).toBeNull();
    expect(res.skipReason).toBe('TOO_LARGE');
    expect(downloadFn).not.toHaveBeenCalled();
  });

  it('aborts stalled downloads on timeout and classifies 410 errors as EXPIRED', async () => {
    const hangingDownloader = new BaileysMediaDownloader({
      getSocket: () => null,
      logLevel: 'silent',
      downloadFn: () => new Promise(() => {}),
    });

    const timeoutRes = await hangingDownloader.download(
      {
        key: { remoteJid: '628111@s.whatsapp.net', id: 'DOC-HANG' },
        message: { documentMessage: { mimetype: 'application/pdf', fileLength: 100 } },
      },
      { timeoutMs: 30 }
    );
    expect(timeoutRes.buffer).toBeNull();
    expect(timeoutRes.skipReason).toBe('TIMEOUT');

    const expiredDownloader = new BaileysMediaDownloader({
      getSocket: () => null,
      logLevel: 'silent',
      downloadFn: async () => {
        const err = new Error('HTTP 410 Gone') as Error & { status?: number };
        err.status = 410;
        throw err;
      },
    });

    const expiredRes = await expiredDownloader.download({
      key: { remoteJid: '628111@s.whatsapp.net', id: 'AUD-OLD' },
      message: { audioMessage: { mimetype: 'audio/ogg', fileLength: 100 } },
    });
    expect(expiredRes.buffer).toBeNull();
    expect(expiredRes.skipReason).toBe('EXPIRED');
  });
});
