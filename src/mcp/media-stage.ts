import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MediaAssetDetail } from '../gatherer/read-repository.js';
import type { DaemonIpcPort } from '../ipc/protocol.js';

export const DEFAULT_STAGE_INLINE_MAX_BYTES = 3 * 1024 * 1024; // 3 MB

/**
 * Simple in-process FIFO async mutex ensuring at most 1 staging operation runs at a time.
 * Prevents stacking multiple multi-MB base64/buffer allocations in V8 heap on low-RAM VMs.
 */
class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  public async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const nextLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.tail;
    this.tail = prev.then(() => nextLock, () => nextLock);
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

function isWithinRoot(rootReal: string, fileReal: string): boolean {
  const rel = path.relative(rootReal, fileReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function computeFileSha256Stream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sanitizeStageFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.slice(0, 96) || 'attachment.bin';
}

export interface StageMediaInput {
  assetId?: string;
  chatJid?: string;
  providerMessageKey?: string;
  stagedStatusPath?: string;
  deliveryMode?: 'auto' | 'stage_only';
  remoteHostAlias?: string;
}

export interface StageMediaResult {
  delivery: 'inline_image' | 'inline_resource' | 'staged_path';
  assetId: string;
  mediaType: string;
  mimeType: string;
  originalFilename: string | null;
  byteSize: number;
  sha256: string;
  inlineBase64?: string;
  resourceUri?: string;
  stagedPath?: string;
  scpCommand?: string;
}

export interface MediaStageServiceOptions {
  assetLookup: Pick<DaemonIpcPort, 'getMediaAsset'>;
  mediaDir: string;
  stageDir: string;
  inlineMaxBytes?: number;
  onBeforeStageWork?: (sourcePath: string) => Promise<void> | void;
}

/**
 * 3 MB Hybrid Raw Media Stager with mandatory max-1 concurrency guard.
 * - Files <= 3 MB: returns inline ImageContent (visual) or EmbeddedResource blob (audio/doc/small media).
 * - Files > 3 MB: copies raw file to `data/staged/` via OS/stream copy + streaming SHA-256 + `scp` guide.
 */
export class MediaStageService {
  private readonly mutex = new AsyncMutex();
  private readonly inlineMaxBytes: number;
  private activeCount = 0;
  private maxObservedConcurrency = 0;

  constructor(private readonly options: MediaStageServiceOptions) {
    this.inlineMaxBytes = options.inlineMaxBytes ?? DEFAULT_STAGE_INLINE_MAX_BYTES;
  }

  public getConcurrencyStats(): { activeCount: number; maxObservedConcurrency: number } {
    return {
      activeCount: this.activeCount,
      maxObservedConcurrency: this.maxObservedConcurrency,
    };
  }

  public async stageMedia(input: StageMediaInput): Promise<StageMediaResult> {
    return this.mutex.runExclusive(async () => {
      this.activeCount += 1;
      if (this.activeCount > this.maxObservedConcurrency) {
        this.maxObservedConcurrency = this.activeCount;
      }

      try {
        let sourceReal: string;
        let assetId: string;
        let mediaType: string;
        let mimeType: string;
        let originalFilename: string | null;

        if (input.stagedStatusPath) {
          const statusRoot = path.resolve(this.options.stageDir, 'status');
          if (!fs.existsSync(statusRoot)) {
            throw new Error('No staged status media directory exists yet');
          }
          const resolvedStatus = path.resolve(input.stagedStatusPath);
          if (!fs.existsSync(resolvedStatus)) {
            throw new Error(`Staged status file not found: ${input.stagedStatusPath}`);
          }
          const rootReal = fs.realpathSync(statusRoot);
          sourceReal = fs.realpathSync(resolvedStatus);
          if (!isWithinRoot(rootReal, sourceReal)) {
            throw new Error('Access denied: status file must reside inside data/staged/status');
          }
          assetId = path.basename(sourceReal);
          originalFilename = assetId;
          const lower = sourceReal.toLowerCase();
          mimeType = lower.endsWith('.mp4')
            ? 'video/mp4'
            : lower.endsWith('.png')
              ? 'image/png'
              : lower.endsWith('.webp')
                ? 'image/webp'
                : 'image/jpeg';
          mediaType = mimeType.startsWith('video/') ? 'VIDEO' : 'IMAGE';
        } else {
          const asset: MediaAssetDetail | null = await this.options.assetLookup.getMediaAsset({
            assetId: input.assetId,
            chatJid: input.chatJid,
            providerMessageKey: input.providerMessageKey,
          });
          if (!asset) {
            throw new Error(
              'Media asset not found. Provide valid asset_id or (chat_jid + provider_message_key).'
            );
          }
          if (asset.downloadStatus !== 'DOWNLOADED' || !asset.localPath) {
            throw new Error(
              `Media asset "${asset.assetId}" is not downloaded yet (status=${asset.downloadStatus}).`
            );
          }

          const mediaRoot = path.resolve(this.options.mediaDir);
          const candidatePath = path.resolve(mediaRoot, asset.localPath);
          if (!fs.existsSync(candidatePath)) {
            throw new Error(`Archived raw media file missing on disk: ${asset.localPath}`);
          }
          const rootReal = fs.realpathSync(mediaRoot);
          sourceReal = fs.realpathSync(candidatePath);
          if (!isWithinRoot(rootReal, sourceReal)) {
            throw new Error('Access denied: resolved media file escapes configured MEDIA_DIR');
          }

          assetId = asset.assetId;
          mediaType = asset.mediaType;
          mimeType = asset.mimeType;
          originalFilename = asset.originalFilename;
        }

        if (this.options.onBeforeStageWork) {
          await this.options.onBeforeStageWork(sourceReal);
        }

        const stat = fs.statSync(sourceReal);
        if (!stat.isFile()) {
          throw new Error('Target media path is not a regular file');
        }
        const byteSize = stat.size;
        const sha256 = await computeFileSha256Stream(sourceReal);

        const shouldInline =
          input.deliveryMode !== 'stage_only' && byteSize <= this.inlineMaxBytes;

        if (shouldInline) {
          const buf = await fs.promises.readFile(sourceReal);
          const base64 = buf.toString('base64');
          const isVisualImage =
            (mediaType === 'IMAGE' || mediaType === 'STICKER') &&
            mimeType.toLowerCase().startsWith('image/');

          return {
            delivery: isVisualImage ? 'inline_image' : 'inline_resource',
            assetId,
            mediaType,
            mimeType,
            originalFilename,
            byteSize,
            sha256,
            inlineBase64: base64,
            resourceUri: `waprib://media/${encodeURIComponent(assetId)}`,
          };
        }

        const stageRoot = path.resolve(this.options.stageDir);
        fs.mkdirSync(stageRoot, { recursive: true });
        const ext = path.extname(sourceReal);
        const preferredName = originalFilename
          ? sanitizeStageFilename(originalFilename)
          : `${sanitizeStageFilename(assetId)}${ext}`;
        const destName = preferredName.startsWith(assetId)
          ? preferredName
          : `${sanitizeStageFilename(assetId)}_${preferredName}`;
        const destPath = path.join(stageRoot, destName);
        if (path.resolve(destPath) !== sourceReal) {
          await fs.promises.copyFile(sourceReal, destPath);
        }

        const hostAlias = input.remoteHostAlias?.trim() || 'forfh';
        const scpCommand = `scp ${hostAlias}:"${destPath}" ./`;

        return {
          delivery: 'staged_path',
          assetId,
          mediaType,
          mimeType,
          originalFilename,
          byteSize,
          sha256,
          stagedPath: destPath,
          scpCommand,
        };
      } finally {
        this.activeCount -= 1;
      }
    });
  }
}
