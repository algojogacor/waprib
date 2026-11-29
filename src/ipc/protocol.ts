import type { PendingActionRecord, ToolAuditEntry } from '../actions/audit-store.js';
import type { ConfirmedActionResult, McpRuntimeMode, PreparedActionResult } from '../actions/gate.js';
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
  ConnectionStatus,
  NormalizedStatusUpdate,
  WhatsAppGroupMetadataInfo,
  WhatsAppNumberCheckResult,
  WhatsAppProfileInfo,
} from '../whatsapp/types.js';

export interface DaemonHealthSnapshot {
  connectionStatus: ConnectionStatus;
  retryCount: number;
  syncMode: 'LIVE_ONLY' | 'HISTORY_SYNC';
  mcpMode: McpRuntimeMode;
  pid: number;
  uptimeSeconds: number;
}

export type IpcErrorResponse = {
  ok: false;
  errorCode: string;
  message: string;
};

export type IpcSuccessResponse<T> = {
  ok: true;
  data: T;
};

export type IpcResponse<T> = IpcSuccessResponse<T> | IpcErrorResponse;

/**
 * Clean transport-agnostic IPC client seam consumed by `src/mcp/`.
 * Keeps the stdio MCP process free of `@libsql/client` and direct SQLite handles.
 */
export interface DaemonIpcPort {
  getHealth(): Promise<DaemonHealthSnapshot>;
  getArchiveStats(): Promise<GathererStats>;
  resolveContact(input: {
    query: string;
    chatType?: 'DM' | 'GROUP' | 'OTHER';
    limit?: number;
  }): Promise<ResolvedContactCandidate[]>;
  listChats(input?: {
    chatType?: 'DM' | 'GROUP' | 'OTHER';
    includeArchived?: boolean;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<PaginatedResult<ChatListItem>>;
  readMessages(input: {
    chatJid: string;
    limit?: number;
    offset?: number;
    afterIso?: string;
    beforeIso?: string;
  }): Promise<PaginatedResult<EnrichedMessage> & { chatName: string | null }>;
  searchMessages(input?: {
    query?: string;
    chatJid?: string;
    mediaType?: string;
    afterIso?: string;
    beforeIso?: string;
    limit?: number;
    offset?: number;
  }): Promise<PaginatedResult<EnrichedMessage & { chatName: string }>>;
  getMediaAsset(lookup: {
    assetId?: string;
    chatJid?: string;
    providerMessageKey?: string;
  }): Promise<MediaAssetDetail | null>;
  getGroupInfo(groupJid: string): Promise<StoredGroupInfo | null>;
  recordToolAudit(
    input: Omit<ToolAuditEntry, 'id' | 'createdAt'> & { createdAt?: string }
  ): Promise<void>;
  listStatuses(filter?: { authorJid?: string; limit?: number }): Promise<NormalizedStatusUpdate[]>;
  checkWhatsAppNumbers(phoneNumbers: string[]): Promise<WhatsAppNumberCheckResult[]>;
  getProfileInfo(input: {
    jid: string;
    pictureType?: 'preview' | 'image';
  }): Promise<WhatsAppProfileInfo>;
  getLiveGroupMetadata(groupJid: string): Promise<WhatsAppGroupMetadataInfo>;
  prepareAction(input: unknown): Promise<PreparedActionResult>;
  confirmAction(input: {
    actionId: string;
    confirmationToken: string;
  }): Promise<ConfirmedActionResult>;
  cancelAction(actionId: string): Promise<{ cancelled: boolean; reason?: string }>;
  listPendingActions(limit?: number): Promise<PendingActionRecord[]>;
}

export class IpcRemoteError extends Error {
  constructor(
    public readonly errorCode: string,
    message: string,
    public readonly statusCode: number = 500
  ) {
    super(message);
    this.name = 'IpcRemoteError';
  }
}
