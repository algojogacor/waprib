import http from 'node:http';
import type { PendingActionRecord } from '../actions/audit-store.js';
import type { ConfirmedActionResult, PreparedActionResult } from '../actions/gate.js';
import type {
  NormalizedStatusUpdate,
  WhatsAppGroupMetadataInfo,
  WhatsAppNumberCheckResult,
  WhatsAppProfileInfo,
} from '../whatsapp/types.js';
import {
  IpcRemoteError,
  type DaemonHealthSnapshot,
  type DaemonIpcPort,
  type IpcResponse,
} from './protocol.js';

export interface DaemonIpcClientOptions {
  socketPath: string;
  timeoutMs?: number;
}

/**
 * Local Unix Domain Socket / Named Pipe HTTP client used by the SSH MCP stdio server.
 */
export class DaemonIpcClient implements DaemonIpcPort {
  private readonly timeoutMs: number;

  constructor(private readonly options: DaemonIpcClientOptions) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private request<T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          socketPath: this.options.socketPath,
          path: route,
          method,
          timeout: this.timeoutMs,
          headers: payload
            ? {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(payload, 'utf8'),
              }
            : undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            let parsed: IpcResponse<T>;
            try {
              parsed = JSON.parse(rawText) as IpcResponse<T>;
            } catch {
              reject(
                new IpcRemoteError(
                  'INVALID_IPC_RESPONSE',
                  `Malformed IPC response (status ${res.statusCode ?? 500})`,
                  res.statusCode ?? 500
                )
              );
              return;
            }
            if (!parsed.ok) {
              reject(
                new IpcRemoteError(parsed.errorCode, parsed.message, res.statusCode ?? 500)
              );
              return;
            }
            resolve(parsed.data);
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new IpcRemoteError('IPC_TIMEOUT', 'Daemon IPC request timed out', 504));
      });
      req.on('error', (err) => {
        if (err instanceof IpcRemoteError) {
          reject(err);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        reject(
          new IpcRemoteError(
            'DAEMON_UNAVAILABLE',
            `Cannot reach waprib daemon on IPC (${this.options.socketPath}): ${msg}. Ensure PM2 waprib-gatherer daemon is running.`,
            503
          )
        );
      });

      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  public getHealth(): Promise<DaemonHealthSnapshot> {
    return this.request<DaemonHealthSnapshot>('GET', '/health');
  }

  public listStatuses(filter?: {
    authorJid?: string;
    limit?: number;
  }): Promise<NormalizedStatusUpdate[]> {
    const params = new URLSearchParams();
    if (filter?.authorJid) params.set('authorJid', filter.authorJid);
    if (filter?.limit !== undefined) params.set('limit', String(filter.limit));
    const qs = params.toString();
    return this.request<NormalizedStatusUpdate[]>('GET', `/statuses${qs ? `?${qs}` : ''}`);
  }

  public checkWhatsAppNumbers(phoneNumbers: string[]): Promise<WhatsAppNumberCheckResult[]> {
    return this.request<WhatsAppNumberCheckResult[]>('POST', '/query/on-whatsapp', {
      phoneNumbers,
    });
  }

  public getProfileInfo(input: {
    jid: string;
    pictureType?: 'preview' | 'image';
  }): Promise<WhatsAppProfileInfo> {
    return this.request<WhatsAppProfileInfo>('POST', '/query/profile', input);
  }

  public getLiveGroupMetadata(groupJid: string): Promise<WhatsAppGroupMetadataInfo> {
    return this.request<WhatsAppGroupMetadataInfo>('POST', '/query/group-metadata', {
      groupJid,
    });
  }

  public prepareAction(input: unknown): Promise<PreparedActionResult> {
    return this.request<PreparedActionResult>('POST', '/actions/prepare', input);
  }

  public confirmAction(input: {
    actionId: string;
    confirmationToken: string;
  }): Promise<ConfirmedActionResult> {
    return this.request<ConfirmedActionResult>('POST', '/actions/confirm', input);
  }

  public cancelAction(actionId: string): Promise<{ cancelled: boolean; reason?: string }> {
    return this.request<{ cancelled: boolean; reason?: string }>('POST', '/actions/cancel', {
      actionId,
    });
  }

  public listPendingActions(limit = 20): Promise<PendingActionRecord[]> {
    return this.request<PendingActionRecord[]>('GET', `/actions/pending?limit=${limit}`);
  }
}
