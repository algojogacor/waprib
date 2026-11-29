import fs from 'node:fs';
import path from 'node:path';

const FORBIDDEN_SEGMENTS = ['.env', 'auth_state', 'pairing_qr', 'pairing_code'];
const FORBIDDEN_EXTENSIONS = ['.sqlite', '.sqlite-wal', '.sqlite-shm', '.db', '.db-wal', '.db-shm'];

function isForbiddenTarget(realPath: string): boolean {
  const lower = realPath.toLowerCase();
  const base = path.basename(lower);
  if (base === 'creds.json' || base.endsWith('-creds.json')) return true;
  if (FORBIDDEN_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  const segments = lower.split(/[\\/]+/);
  return segments.some((seg) => FORBIDDEN_SEGMENTS.some((bad) => seg.startsWith(bad)));
}

/**
 * Resolves and validates an outbound media file path strictly inside configured staging roots.
 * Blocks symlink escapes, directories, credentials, SQLite databases, and `.env` files.
 */
export function resolveSafeOutboundPath(inputPath: string, allowedDirs: string[]): string {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new Error('file_path must not be empty');
  }
  if (allowedDirs.length === 0) {
    throw new Error('No outbound media directories configured');
  }

  const resolvedInput = path.resolve(trimmed);
  if (!fs.existsSync(resolvedInput)) {
    throw new Error(`Outbound media file does not exist: ${trimmed}`);
  }

  const realTarget = fs.realpathSync(resolvedInput);
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`Outbound media path is not a regular file: ${trimmed}`);
  }
  if (isForbiddenTarget(realTarget)) {
    throw new Error('Access denied: target path matches protected credentials, env, or database files');
  }

  const normalizedAllowedRoots = allowedDirs
    .map((dir) => path.resolve(dir))
    .filter((dir) => fs.existsSync(dir))
    .map((dir) => fs.realpathSync(dir));

  const insideAllowed = normalizedAllowedRoots.some((rootReal) => {
    const rel = path.relative(rootReal, realTarget);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });

  if (!insideAllowed) {
    throw new Error(
      `Access denied: outbound file must reside inside allowed directories (${allowedDirs.join(', ')})`
    );
  }

  return realTarget;
}
