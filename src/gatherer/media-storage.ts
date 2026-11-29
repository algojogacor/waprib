import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface RawMediaWriteInput {
  assetId: string;
  buffer: Buffer;
  mimeType: string;
  originalFilename?: string | null;
  createdAt?: Date;
}

export interface RawMediaWriteResult {
  relativePath: string;
  absolutePath: string;
  byteSize: number;
  sha256: string;
}

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'video/quicktime': 'mov',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/zip': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

export function resolveSafeExtension(
  mimeType: string,
  originalFilename?: string | null
): string {
  if (originalFilename) {
    const rawExt = path.extname(originalFilename).toLowerCase().replace(/^\./, '');
    if (/^[a-z0-9]{1,10}$/.test(rawExt)) {
      return rawExt;
    }
  }
  const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() || '';
  if (MIME_TO_EXT[baseMime]) {
    return MIME_TO_EXT[baseMime]!;
  }
  const slashSub = baseMime.split('/')[1]?.replace(/[^a-z0-9]/g, '');
  if (slashSub && slashSub.length <= 10 && slashSub !== 'octetstream') {
    return slashSub;
  }
  return 'bin';
}

/**
 * Raw media disk storage. Writes binary attachments untouched without any OCR/text extraction.
 */
export class RawMediaStorage {
  private readonly rootDir: string;

  constructor(mediaDir: string) {
    this.rootDir = path.resolve(mediaDir);
  }

  public getRootDir(): string {
    return this.rootDir;
  }

  public async writeRaw(input: RawMediaWriteInput): Promise<RawMediaWriteResult> {
    const date = input.createdAt ?? new Date();
    const ym = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    const ext = resolveSafeExtension(input.mimeType, input.originalFilename);
    const safeAssetId = input.assetId.replace(/[^a-zA-Z0-9_-]/g, '_');

    const monthDir = path.join(this.rootDir, ym);
    await fs.promises.mkdir(monthDir, { recursive: true });

    const filename = `${safeAssetId}.${ext}`;
    const relativePath = `${ym}/${filename}`;
    const absolutePath = path.join(monthDir, filename);
    const tempPath = path.join(monthDir, `.${filename}.${crypto.randomUUID()}.tmp`);

    const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');

    await fs.promises.writeFile(tempPath, input.buffer);
    await fs.promises.rename(tempPath, absolutePath);

    return {
      relativePath,
      absolutePath,
      byteSize: input.buffer.length,
      sha256,
    };
  }
}
