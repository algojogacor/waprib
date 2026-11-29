import type { NormalizedStatusUpdate, StatusBufferPort } from '../whatsapp/types.js';

export interface StatusBufferOptions {
  ttlHours?: number;
  maxItems?: number;
  now?: () => number;
}

interface BufferedEntry {
  expiresAtMs: number;
  item: NormalizedStatusUpdate;
}

/**
 * In-memory ephemeral buffer for `status@broadcast` updates.
 * Never persists statuses to SQLite or downloads status media to disk in Phase 1.
 */
export class EphemeralStatusBuffer implements StatusBufferPort {
  private readonly ttlMs: number;
  private readonly maxItems: number;
  private readonly now: () => number;
  private entries: BufferedEntry[] = [];
  private indexByKey = new Map<string, number>();

  constructor(options: StatusBufferOptions = {}) {
    this.ttlMs = (options.ttlHours ?? 24) * 60 * 60 * 1000;
    this.maxItems = options.maxItems ?? 500;
    this.now = options.now ?? Date.now;
  }

  public add(item: NormalizedStatusUpdate): void {
    const nowMs = this.now();
    this.pruneExpired(nowMs);

    const key = `${item.author_jid}:${item.provider_message_key}`;
    if (this.indexByKey.has(key)) {
      return;
    }

    const msgTimeMs = Date.parse(item.message_timestamp);
    const baseMs = Number.isFinite(msgTimeMs) ? msgTimeMs : nowMs;
    const expiresAtMs = baseMs + this.ttlMs;
    if (expiresAtMs <= nowMs) {
      return;
    }

    this.entries.push({ expiresAtMs, item });
    if (this.entries.length > this.maxItems) {
      this.entries.splice(0, this.entries.length - this.maxItems);
    }
    this.rebuildIndex();
  }

  public list(filter?: { authorJid?: string; limit?: number }): NormalizedStatusUpdate[] {
    this.pruneExpired(this.now());
    let items = this.entries.map((e) => e.item);
    if (filter?.authorJid) {
      items = items.filter(
        (i) => i.author_jid === filter.authorJid || i.author_alt_jid === filter.authorJid
      );
    }
    const sorted = [...items].reverse();
    return filter?.limit ? sorted.slice(0, filter.limit) : sorted;
  }

  public size(): number {
    this.pruneExpired(this.now());
    return this.entries.length;
  }

  public getByKey(authorJid: string, providerMessageKey: string): NormalizedStatusUpdate | null {
    this.pruneExpired(this.now());
    const idx = this.indexByKey.get(`${authorJid}:${providerMessageKey}`);
    if (idx !== undefined) {
      return this.entries[idx]?.item ?? null;
    }
    const found = this.entries.find(
      (e) =>
        e.item.provider_message_key === providerMessageKey &&
        (e.item.author_jid === authorJid || e.item.author_alt_jid === authorJid)
    );
    return found?.item ?? null;
  }

  public clear(): void {
    this.entries = [];
    this.indexByKey.clear();
  }

  private pruneExpired(nowMs: number): void {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.expiresAtMs > nowMs);
    if (this.entries.length !== before) {
      this.rebuildIndex();
    }
  }

  private rebuildIndex(): void {
    this.indexByKey.clear();
    this.entries.forEach((e, idx) => {
      this.indexByKey.set(`${e.item.author_jid}:${e.item.provider_message_key}`, idx);
    });
  }
}
