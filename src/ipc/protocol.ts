import type { PendingActionRecord } from '../actions/audit-store.js';
import type { ConfirmedActionResult, McpRuntimeMode, PreparedActionResult } from '../actions/gate.js';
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
 */
export interface DaemonIpcPort {
  getHealth(): Promise<DaemonHealthSnapshot>;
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
