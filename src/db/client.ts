import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createClient, type Client } from '@libsql/client';

export interface DbClientOptions {
  url: string;
  busyTimeoutMs?: number;
}

/**
 * Ensures the parent directory for file-backed SQLite URLs exists before opening.
 */
function ensureLocalDbDir(url: string): void {
  if (!url.startsWith('file:')) return;
  const rawPath = url.slice('file:'.length).split('?')[0];
  if (!rawPath || rawPath === ':memory:') return;
  const dir = path.dirname(path.resolve(rawPath));
  mkdirSync(dir, { recursive: true });
}

/**
 * Creates a libSQL client and applies SQLite concurrency/integrity PRAGMAs.
 */
export async function createDbClient(options: DbClientOptions): Promise<Client> {
  ensureLocalDbDir(options.url);
  const timeoutMs = options.busyTimeoutMs ?? 5000;
  const db = createClient({ url: options.url, timeout: timeoutMs });

  await db.execute('PRAGMA foreign_keys = ON;');
  await db.execute(`PRAGMA busy_timeout = ${timeoutMs};`);
  if (options.url !== ':memory:' && !options.url.includes(':memory:')) {
    await db.execute('PRAGMA journal_mode = WAL;');
    await db.execute('PRAGMA synchronous = NORMAL;');
  }

  return db;
}
