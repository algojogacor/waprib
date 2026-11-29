import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { ActionGate, ActionGateError } from '../actions/gate.js';
import type { StatusBufferPort, WhatsAppActionPort } from '../whatsapp/types.js';
import type { DaemonHealthSnapshot, IpcResponse } from './protocol.js';

const MAX_IPC_BODY_BYTES = 512 * 1024;

function isWindowsNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith('\\\\.\\pipe\\') || socketPath.startsWith('//./pipe/');
}

async function isUnixSocketLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.createConnection({ path: socketPath });
    const done = (live: boolean) => {
      conn.removeAllListeners();
      conn.destroy();
      resolve(live);
    };
    conn.setTimeout(500);
    conn.once('connect', () => done(true));
    conn.once('timeout', () => done(false));
    conn.once('error', () => done(false));
  });
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_IPC_BODY_BYTES) {
        req.destroy();
        reject(new Error('IPC payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson<T>(res: ServerResponse, statusCode: number, body: IpcResponse<T>): void {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text, 'utf8'),
  });
  res.end(text);
}

function statusFromActionGateCode(code: ActionGateError['code']): number {
  switch (code) {
    case 'READ_ONLY_MODE':
    case 'DRAFT_ONLY_MODE':
    case 'INVALID_TOKEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'ALREADY_PROCESSED':
    case 'EXPIRED':
      return 409;
    case 'RATE_LIMITED':
      return 429;
    case 'VALIDATION_ERROR':
      return 400;
    case 'EXECUTION_FAILED':
      return 502;
  }
}

export interface DaemonIpcServerOptions {
  socketPath: string;
  getHealth: () => DaemonHealthSnapshot;
  statusBuffer: StatusBufferPort;
  waActions: Pick<WhatsAppActionPort, 'onWhatsApp' | 'fetchProfileInfo' | 'getGroupMetadata'>;
  actionGate: ActionGate;
}

const ConfirmBodySchema = z.strictObject({
  actionId: z.string().min(1),
  confirmationToken: z.string().min(1),
});

const CancelBodySchema = z.strictObject({
  actionId: z.string().min(1),
});

const NumbersQuerySchema = z.strictObject({
  phoneNumbers: z.array(z.string().min(1)).min(1).max(50),
});

const ProfileQuerySchema = z.strictObject({
  jid: z.string().min(5),
  pictureType: z.enum(['preview', 'image']).optional(),
});

const GroupQuerySchema = z.strictObject({
  groupJid: z.string().min(6),
});

/**
 * Local-only Unix Domain Socket (0o600) / Windows Named Pipe IPC server hosted by the PM2 daemon.
 * Never listens on any TCP port.
 */
export class DaemonIpcServer {
  private server: http.Server | null = null;

  constructor(private readonly options: DaemonIpcServerOptions) {}

  public async start(): Promise<void> {
    if (this.server) return;

    const target = this.options.socketPath;
    if (!isWindowsNamedPipe(target)) {
      fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
      if (fs.existsSync(target)) {
        const live = await isUnixSocketLive(target);
        if (live) {
          throw new Error(`Another waprib daemon is already active on IPC socket: ${target}`);
        }
        fs.unlinkSync(target);
      }
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(target, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    if (!isWindowsNamedPipe(target)) {
      fs.chmodSync(target, 0o600);
    }

    this.server = server;
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    const target = this.options.socketPath;
    if (!isWindowsNamedPipe(target) && fs.existsSync(target)) {
      try {
        fs.unlinkSync(target);
      } catch {
        // Ignore cleanup race during shutdown.
      }
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const urlObj = new URL(req.url ?? '/', 'http://localhost');
      const method = (req.method ?? 'GET').toUpperCase();
      const pathname = urlObj.pathname;

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, data: this.options.getHealth() });
        return;
      }

      if (method === 'GET' && pathname === '/statuses') {
        const authorJid = urlObj.searchParams.get('authorJid') || undefined;
        const limitRaw = urlObj.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : undefined;
        const items = this.options.statusBuffer.list({
          authorJid,
          limit: limit && Number.isFinite(limit) ? limit : undefined,
        });
        sendJson(res, 200, { ok: true, data: items });
        return;
      }

      if (method === 'GET' && pathname === '/actions/pending') {
        const limitRaw = urlObj.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : 20;
        const items = await this.options.actionGate.listPendingActions(
          Number.isFinite(limit) ? limit : 20
        );
        sendJson(res, 200, { ok: true, data: items });
        return;
      }

      if (method !== 'POST') {
        sendJson(res, 404, {
          ok: false,
          errorCode: 'NOT_FOUND',
          message: `Unknown IPC route: ${method} ${pathname}`,
        });
        return;
      }

      const body = await readJsonBody(req);

      if (pathname === '/query/on-whatsapp') {
        const parsed = NumbersQuerySchema.parse(body);
        const result = await this.options.waActions.onWhatsApp(parsed.phoneNumbers);
        sendJson(res, 200, { ok: true, data: result });
        return;
      }

      if (pathname === '/query/profile') {
        const parsed = ProfileQuerySchema.parse(body);
        const result = await this.options.waActions.fetchProfileInfo(parsed);
        sendJson(res, 200, { ok: true, data: result });
        return;
      }

      if (pathname === '/query/group-metadata') {
        const parsed = GroupQuerySchema.parse(body);
        const result = await this.options.waActions.getGroupMetadata(parsed.groupJid);
        sendJson(res, 200, { ok: true, data: result });
        return;
      }

      if (pathname === '/actions/prepare') {
        const result = await this.options.actionGate.prepareAction(body);
        sendJson(res, 200, { ok: true, data: result });
        return;
      }

      if (pathname === '/actions/confirm') {
        const parsed = ConfirmBodySchema.parse(body);
        const result = await this.options.actionGate.confirmAction(parsed);
        sendJson(res, 200, { ok: true, data: result });
        return;
      }

      if (pathname === '/actions/cancel') {
        const parsed = CancelBodySchema.parse(body);
        const result = await this.options.actionGate.cancelAction(parsed.actionId);
        sendJson(res, 200, { ok: true, data: result });
        return;
      }

      sendJson(res, 404, {
        ok: false,
        errorCode: 'NOT_FOUND',
        message: `Unknown IPC route: ${method} ${pathname}`,
      });
    } catch (err) {
      if (err instanceof ActionGateError) {
        sendJson(res, statusFromActionGateCode(err.code), {
          ok: false,
          errorCode: err.code,
          message: err.message,
        });
        return;
      }
      if (err instanceof z.ZodError) {
        sendJson(res, 400, {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { ok: false, errorCode: 'INTERNAL_ERROR', message });
    }
  }
}
