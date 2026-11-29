import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RawMediaStorage, resolveSafeExtension } from '../src/gatherer/media-storage.js';
import { EphemeralStatusBuffer } from '../src/gatherer/status-buffer.js';
import type { NormalizedStatusUpdate } from '../src/whatsapp/types.js';

describe('RawMediaStorage', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('writes untouched raw bytes with SHA-256 and safe extension', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-media-'));
    dirs.push(root);

    const storage = new RawMediaStorage(root);
    const payload = Buffer.from('%PDF-1.4\nraw-binary-content');
    const result = await storage.writeRaw({
      assetId: 'asset-123',
      buffer: payload,
      mimeType: 'application/pdf',
      originalFilename: '../../evil/Kontrak_Kerja.pdf',
      createdAt: new Date('2026-11-30T01:00:00Z'),
    });

    expect(result.relativePath).toBe('2026-11/asset-123.pdf');
    expect(result.byteSize).toBe(payload.length);
    expect(result.sha256).toBe(crypto.createHash('sha256').update(payload).digest('hex'));
    expect(fs.readFileSync(result.absolutePath).equals(payload)).toBe(true);
    expect(resolveSafeExtension('audio/ogg; codecs=opus', null)).toBe('ogg');
  });
});

describe('EphemeralStatusBuffer', () => {
  function makeStatus(id: string, tsIso: string, author = '628111@s.whatsapp.net'): NormalizedStatusUpdate {
    return {
      provider_message_key: id,
      author_jid: author,
      author_alt_jid: null,
      author_push_name: 'Tester',
      message_type: 'IMAGE',
      text_body: null,
      caption: `caption-${id}`,
      has_media: true,
      mime_type: 'image/jpeg',
      message_timestamp: tsIso,
      received_at: tsIso,
      raw_message_json: '{}',
    };
  }

  it('deduplicates, bounds maxItems, and expires entries after 24h TTL', () => {
    let clock = Date.parse('2026-11-30T10:00:00Z');
    const buf = new EphemeralStatusBuffer({ ttlHours: 24, maxItems: 2, now: () => clock });

    buf.add(makeStatus('s1', '2026-11-30T08:00:00Z'));
    buf.add(makeStatus('s1', '2026-11-30T08:00:00Z')); // duplicate ignored
    expect(buf.size()).toBe(1);

    buf.add(makeStatus('s2', '2026-11-30T09:00:00Z'));
    buf.add(makeStatus('s3', '2026-11-30T09:30:00Z'));
    expect(buf.size()).toBe(2);
    expect(buf.list().map((s) => s.provider_message_key)).toEqual(['s3', 's2']);

    // Advance past s2 expiry (2026-12-01T09:00:01Z), s3 still valid
    clock = Date.parse('2026-12-01T09:05:00Z');
    expect(buf.size()).toBe(1);
    expect(buf.list()[0]!.provider_message_key).toBe('s3');
    expect(buf.getByKey('628111@s.whatsapp.net', 's3')?.provider_message_key).toBe('s3');
    expect(buf.getByKey('628111@s.whatsapp.net', 's2')).toBeNull();
  });
});
