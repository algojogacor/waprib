import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from '@libsql/client';
import { createDbClient } from './client.js';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

function resolveMigrationsDir(customDir?: string): string {
  if (customDir) return customDir;
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const fromSrc = path.resolve(__dirname, '../../migrations');
  if (fs.existsSync(fromSrc)) return fromSrc;
  return path.resolve(process.cwd(), 'migrations');
}

/**
 * Runs pending SQL migrations in alphabetical order and records them in `_migrations`.
 */
export async function runMigrations(
  db: Client,
  customMigrationsDir?: string
): Promise<MigrationResult> {
  const migrationsDir = resolveMigrationsDir(customMigrationsDir);
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  await db.execute(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const existing = await db.execute('SELECT id FROM _migrations');
  const appliedIds = new Set(
    existing.rows.map((row) => String((row as Record<string, unknown>).id ?? row[0]))
  );

  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const id = path.basename(file, '.sql');
    if (appliedIds.has(id)) {
      skipped.push(file);
      continue;
    }

    const sqlContent = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    await db.executeMultiple(sqlContent);
    await db.execute({
      sql: 'INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)',
      args: [id, file, new Date().toISOString()],
    });
    applied.push(file);
  }

  return { applied, skipped };
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  (process.argv[1]!.endsWith('migrate.ts') || process.argv[1]!.endsWith('migrate.js'));

if (isDirectCli) {
  const dbUrl = process.env.DB_URL || 'file:data/wa.sqlite';
  createDbClient({ url: dbUrl })
    .then(async (db) => {
      try {
        const res = await runMigrations(db);
        console.log(`Migrations complete: applied=[${res.applied.join(', ')}], skipped=[${res.skipped.join(', ')}]`);
      } finally {
        db.close();
      }
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
