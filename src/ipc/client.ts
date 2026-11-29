import http from 'node:http';
import type { PendingActionRecord, ToolAuditEntry } from '../actions/audit-store.js';
import type { ConfirmedActionResult, PreparedActionResult } from '../actions/gate.js';
import type {
  ChatListItem,
  EnrichedMessage,
  MediaAssetDetail,
  PaginatedResult,
  ResolvedContactCandidate,
  StoredGroupInfo,
} from '../gatherer/read-repository.js';
import type { GathererStats } from '../gatherer/store.js';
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

  public getArchiveStats(): Promise<GathererStats> {
    return this.request<GathererStats>('GET', '/archive/stats');
  }

  public resolveContact(input: {
    query: string;
    chatType?: 'DM' | 'GROUP' | 'OTHER';
    limit?: number;
  }): Promise<ResolvedContactCandidate[]> {
    return this.request<ResolvedContactCandidate[]>('POST', '/read/resolve-contact', input);
  }

  public listChats(
    input: {
      chatType?: 'DM' | 'GROUP' | 'OTHER';
      includeArchived?: boolean;
      search?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<PaginatedResult<ChatListItem>> {
    return this.request<PaginatedResult<ChatListItem>>('POST', '/read/list-chats', input);
  }

  public readMessages(input: {
    chatJid: string;
    limit?: number;
    offset?: number;
    afterIso?: string;
    beforeIso?: string;
  }): Promise<PaginatedResult<EnrichedMessage> & { chatName: string | null }> {
    return this.request<PaginatedResult<EnrichedMessage> & { chatName: string | null }>(
      'POST',
      '/read/messages',
      input
    );
  }

  public searchMessages(
    input: {
      query?: string;
      chatJid?: string;
      mediaType?: string;
      afterIso?: string;
      beforeIso?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<PaginatedResult<EnrichedMessage & { chatName: string }>> {
    return this.request<PaginatedResult<EnrichedMessage & { chatName: string }>>(
      'POST',
      '/read/search-messages',
      input
    );
  }

  public getMediaAsset(lookup: {
    assetId?: string;
    chatJid?: string;
    providerMessageKey?: string;
  }): Promise<MediaAssetDetail | null> {
    return this.request<MediaAssetDetail | null>('POST', '/read/media-asset', lookup);
  }

  public getGroupInfo(groupJid: string): Promise<StoredGroupInfo | null> {
    return this.request<StoredGroupInfo | null>('POST', '/read/group-info', { groupJid });
  }

  public async recordToolAudit(
    input: Omit<ToolAuditEntry, 'id' | 'createdAt'> & { createdAt?: string }
  ): Promise<void> {
    await this.request<{ recorded: true }>('POST', '/audit/tool', input);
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
