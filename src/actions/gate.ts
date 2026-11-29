import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { RawMessageContext } from '../gatherer/read-repository.js';
import type {
  MinimalLastMessageRef,
  NormalizedStatusUpdate,
  StatusBufferPort,
  WaMessageKeyRef,
} from '../whatsapp/types.js';
import type { ActionAuditStore, ActionRiskLevel, PendingActionRecord } from './audit-store.js';
import { resolveSafeOutboundPath } from './path-sandbox.js';
import type { ActionRateLimiter } from './rate-limiter.js';
import { PrepareActionInputSchema, type PrepareActionInput } from './schemas.js';

export type McpRuntimeMode = 'read_only' | 'draft_only' | 'full';

export type FrozenActionPayload =
  | {
      action_type: 'send_text';
      chat_jid: string;
      text: string;
      mentions?: string[];
      quoted_raw_message_json: string | null;
      mark_read_keys: WaMessageKeyRef[];
      typing_delay_ms?: number;
    }
  | {
      action_type: 'send_media';
      chat_jid: string;
      media_kind: 'image' | 'video' | 'document' | 'audio' | 'sticker';
      safe_file_path: string;
      mime_type: string;
      file_name?: string;
      caption?: string;
      ptt?: boolean;
      gif_playback?: boolean;
      view_once?: boolean;
      mentions?: string[];
      quoted_raw_message_json: string | null;
      mark_read_keys: WaMessageKeyRef[];
      typing_delay_ms?: number;
    }
  | {
      action_type: 'forward_message';
      to_chat_jid: string;
      raw_message_json: string;
      force_forward: boolean;
      from_chat_jid: string;
      provider_message_key: string;
    }
  | {
      action_type: 'edit_message';
      key: WaMessageKeyRef;
      new_text: string;
    }
  | {
      action_type: 'delete_message';
      key: WaMessageKeyRef;
    }
  | {
      action_type: 'send_reaction';
      key: WaMessageKeyRef;
      emoji: string;
    }
  | {
      action_type: 'send_poll';
      chat_jid: string;
      name: string;
      values: string[];
      selectable_count: number;
    }
  | {
      action_type: 'mark_read';
      chat_jid: string;
      keys: WaMessageKeyRef[];
    }
  | {
      action_type: 'send_presence';
      chat_jid: string;
      presence: 'unavailable' | 'available' | 'composing' | 'recording' | 'paused';
    }
  | {
      action_type: 'group_participants';
      group_jid: string;
      operation: 'add' | 'remove' | 'promote' | 'demote';
      participants: string[];
    }
  | {
      action_type: 'group_update_subject';
      group_jid: string;
      subject: string;
    }
  | {
      action_type: 'group_update_description';
      group_jid: string;
      description?: string;
    }
  | {
      action_type: 'group_update_setting';
      group_jid: string;
      setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked';
    }
  | {
      action_type: 'group_invite';
      operation: 'get_code' | 'revoke_code' | 'accept_invite';
      group_jid?: string;
      invite_code?: string;
    }
  | {
      action_type: 'group_leave';
      group_jid: string;
    }
  | {
      action_type: 'chat_modify';
      chat_jid: string;
      operation: 'archive' | 'unarchive' | 'pin' | 'unpin' | 'mute' | 'unmute';
      mute_end_ms: number | null;
      last_messages: MinimalLastMessageRef[];
    }
  | {
      action_type: 'block_contact';
      jid: string;
      operation: 'block' | 'unblock';
    }
  | {
      action_type: 'post_status';
      content_type: 'text' | 'image' | 'video';
      text?: string;
      safe_file_path?: string;
      mime_type?: string;
      caption?: string;
      background_color?: string;
      font?: number;
      status_jid_list: string[];
    }
  | {
      action_type: 'download_status_media';
      author_jid: string;
      provider_message_key: string;
      mime_type: string;
      raw_message_json: string;
    }
  | {
      action_type: 'fetch_message_history';
      chat_jid: string;
      oldest_msg_key: WaMessageKeyRef;
      oldest_msg_timestamp_ms: number;
      count: number;
    };

export interface ActionReadContext {
  getMessageRawContext(chatJid: string, providerMessageKey: string): Promise<RawMessageContext | null>;
  getChatLastMessages(chatJid: string, limit?: number): Promise<MinimalLastMessageRef[]>;
}

export interface PreparedActionResult {
  actionId: string;
  confirmationToken: string;
  status: 'AWAITING_CONFIRMATION';
  actionType: string;
  targetJid: string | null;
  riskLevel: ActionRiskLevel;
  previewText: string;
  expiresAt: string;
}

export interface ActionDispatchResult {
  summary: string;
  data: Record<string, unknown>;
}

export interface ConfirmedActionResult {
  actionId: string;
  status: 'EXECUTED';
  actionType: string;
  summary: string;
  data: Record<string, unknown>;
}

export interface ActionGateOptions {
  auditStore: ActionAuditStore;
  readContext: ActionReadContext;
  statusBuffer?: StatusBufferPort;
  rateLimiter: ActionRateLimiter;
  allowedMediaDirs: string[];
  getMode: () => McpRuntimeMode;
  confirmTtlSeconds?: number;
  now?: () => number;
  dispatcher: (frozen: FrozenActionPayload) => Promise<ActionDispatchResult>;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export class ActionGateError extends Error {
  constructor(
    public readonly code:
      | 'READ_ONLY_MODE'
      | 'DRAFT_ONLY_MODE'
      | 'VALIDATION_ERROR'
      | 'NOT_FOUND'
      | 'EXPIRED'
      | 'INVALID_TOKEN'
      | 'ALREADY_PROCESSED'
      | 'RATE_LIMITED'
      | 'EXECUTION_FAILED',
    message: string
  ) {
    super(message);
    this.name = 'ActionGateError';
  }
}

/**
 * Enforces explicit Two-Step Confirmation (prepare -> confirm) for all Phase 2 WhatsApp mutations.
 */
export class ActionGate {
  private readonly confirmTtlMs: number;
  private readonly now: () => number;

  constructor(private readonly options: ActionGateOptions) {
    this.confirmTtlMs = (options.confirmTtlSeconds ?? 300) * 1000;
    this.now = options.now ?? Date.now;
  }

  private async resolveMessageOrThrow(
    chatJid: string,
    providerMessageKey: string
  ): Promise<RawMessageContext> {
    const ctx = await this.options.readContext.getMessageRawContext(chatJid, providerMessageKey);
    if (!ctx) {
      throw new ActionGateError(
        'NOT_FOUND',
        `Message key "${providerMessageKey}" in chat "${chatJid}" was not found in local archive.`
      );
    }
    return ctx;
  }

  private async resolveKeysOrThrow(chatJid: string, keys?: string[]): Promise<WaMessageKeyRef[]> {
    if (!keys || keys.length === 0) return [];
    const out: WaMessageKeyRef[] = [];
    for (const k of keys) {
      const ctx = await this.resolveMessageOrThrow(chatJid, k);
      out.push(ctx.keyRef);
    }
    return out;
  }

  private async buildFrozenAction(
    parsed: PrepareActionInput
  ): Promise<{
    frozen: FrozenActionPayload;
    targetJid: string | null;
    riskLevel: ActionRiskLevel;
    previewText: string;
  }> {
    switch (parsed.action_type) {
      case 'send_text': {
        const quoted = parsed.quoted_message_key
          ? await this.resolveMessageOrThrow(parsed.chat_jid, parsed.quoted_message_key)
          : null;
        const markReadKeys = await this.resolveKeysOrThrow(
          parsed.chat_jid,
          parsed.mark_read_message_keys
        );
        const snippet = parsed.text.length > 100 ? `${parsed.text.slice(0, 97)}...` : parsed.text;
        return {
          frozen: {
            action_type: 'send_text',
            chat_jid: parsed.chat_jid,
            text: parsed.text,
            mentions: parsed.mentions,
            quoted_raw_message_json: quoted?.rawMessageJson ?? null,
            mark_read_keys: markReadKeys,
            typing_delay_ms: parsed.typing_delay_ms,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'MEDIUM',
          previewText: `Send text to ${parsed.chat_jid}${quoted ? ` (replying to ${quoted.providerMessageKey})` : ''}${markReadKeys.length ? ` [also mark_read x${markReadKeys.length}]` : ''}: "${snippet}"`,
        };
      }

      case 'send_media': {
        const safePath = resolveSafeOutboundPath(parsed.file_path, this.options.allowedMediaDirs);
        const quoted = parsed.quoted_message_key
          ? await this.resolveMessageOrThrow(parsed.chat_jid, parsed.quoted_message_key)
          : null;
        const markReadKeys = await this.resolveKeysOrThrow(
          parsed.chat_jid,
          parsed.mark_read_message_keys
        );
        return {
          frozen: {
            action_type: 'send_media',
            chat_jid: parsed.chat_jid,
            media_kind: parsed.media_kind,
            safe_file_path: safePath,
            mime_type: parsed.mime_type,
            file_name: parsed.file_name,
            caption: parsed.caption,
            ptt: parsed.ptt,
            gif_playback: parsed.gif_playback,
            view_once: parsed.view_once,
            mentions: parsed.mentions,
            quoted_raw_message_json: quoted?.rawMessageJson ?? null,
            mark_read_keys: markReadKeys,
            typing_delay_ms: parsed.typing_delay_ms,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'MEDIUM',
          previewText: `Send ${parsed.media_kind}${parsed.ptt ? ' (voice note)' : ''} from "${safePath}" (${parsed.mime_type}) to ${parsed.chat_jid}${parsed.caption ? ` with caption "${parsed.caption.slice(0, 60)}"` : ''}`,
        };
      }

      case 'forward_message': {
        const src = await this.resolveMessageOrThrow(
          parsed.from_chat_jid,
          parsed.provider_message_key
        );
        return {
          frozen: {
            action_type: 'forward_message',
            to_chat_jid: parsed.to_chat_jid,
            raw_message_json: src.rawMessageJson,
            force_forward: Boolean(parsed.force_forward),
            from_chat_jid: parsed.from_chat_jid,
            provider_message_key: parsed.provider_message_key,
          },
          targetJid: parsed.to_chat_jid,
          riskLevel: 'HIGH',
          previewText: `Forward message ${parsed.provider_message_key} from ${parsed.from_chat_jid} -> ${parsed.to_chat_jid}`,
        };
      }

      case 'edit_message': {
        const msg = await this.resolveMessageOrThrow(parsed.chat_jid, parsed.provider_message_key);
        if (!msg.isFromMe) {
          throw new ActionGateError(
            'VALIDATION_ERROR',
            'WhatsApp only allows editing messages sent by your own account (is_from_me=true).'
          );
        }
        return {
          frozen: {
            action_type: 'edit_message',
            key: msg.keyRef,
            new_text: parsed.new_text,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'MEDIUM',
          previewText: `Edit message ${parsed.provider_message_key} in ${parsed.chat_jid} -> "${parsed.new_text.slice(0, 80)}"`,
        };
      }

      case 'delete_message': {
        const msg = await this.resolveMessageOrThrow(parsed.chat_jid, parsed.provider_message_key);
        return {
          frozen: {
            action_type: 'delete_message',
            key: msg.keyRef,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'HIGH',
          previewText: `Delete for everyone: message ${parsed.provider_message_key} in ${parsed.chat_jid}`,
        };
      }

      case 'send_reaction': {
        const msg = await this.resolveMessageOrThrow(parsed.chat_jid, parsed.provider_message_key);
        return {
          frozen: {
            action_type: 'send_reaction',
            key: msg.keyRef,
            emoji: parsed.emoji,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'LOW',
          previewText: parsed.emoji
            ? `React "${parsed.emoji}" on ${parsed.provider_message_key} in ${parsed.chat_jid}`
            : `Remove reaction from ${parsed.provider_message_key} in ${parsed.chat_jid}`,
        };
      }

      case 'send_poll':
        return {
          frozen: {
            action_type: 'send_poll',
            chat_jid: parsed.chat_jid,
            name: parsed.name,
            values: parsed.values,
            selectable_count: parsed.selectable_count,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'MEDIUM',
          previewText: `Send poll "${parsed.name}" [${parsed.values.join(', ')}] to ${parsed.chat_jid}`,
        };

      case 'mark_read': {
        const keys = await this.resolveKeysOrThrow(parsed.chat_jid, parsed.provider_message_keys);
        return {
          frozen: {
            action_type: 'mark_read',
            chat_jid: parsed.chat_jid,
            keys,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'LOW',
          previewText: `Send blue-tick read receipt for ${keys.length} message(s) in ${parsed.chat_jid}`,
        };
      }

      case 'send_presence':
        return {
          frozen: {
            action_type: 'send_presence',
            chat_jid: parsed.chat_jid,
            presence: parsed.presence,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'LOW',
          previewText: `Update presence "${parsed.presence}" in ${parsed.chat_jid}`,
        };

      case 'group_participants':
        return {
          frozen: {
            action_type: 'group_participants',
            group_jid: parsed.group_jid,
            operation: parsed.operation,
            participants: parsed.participants,
          },
          targetJid: parsed.group_jid,
          riskLevel: 'HIGH',
          previewText: `Group ${parsed.group_jid}: ${parsed.operation.toUpperCase()} participant(s) [${parsed.participants.join(', ')}]`,
        };

      case 'group_update_subject':
        return {
          frozen: {
            action_type: 'group_update_subject',
            group_jid: parsed.group_jid,
            subject: parsed.subject,
          },
          targetJid: parsed.group_jid,
          riskLevel: 'HIGH',
          previewText: `Rename group ${parsed.group_jid} subject -> "${parsed.subject}"`,
        };

      case 'group_update_description':
        return {
          frozen: {
            action_type: 'group_update_description',
            group_jid: parsed.group_jid,
            description: parsed.description,
          },
          targetJid: parsed.group_jid,
          riskLevel: 'HIGH',
          previewText: parsed.description
            ? `Update description for group ${parsed.group_jid}`
            : `Clear description for group ${parsed.group_jid}`,
        };

      case 'group_update_setting':
        return {
          frozen: {
            action_type: 'group_update_setting',
            group_jid: parsed.group_jid,
            setting: parsed.setting,
          },
          targetJid: parsed.group_jid,
          riskLevel: 'HIGH',
          previewText: `Change group ${parsed.group_jid} setting -> ${parsed.setting}`,
        };

      case 'group_invite': {
        if (parsed.operation === 'accept_invite') {
          if (!parsed.invite_code) {
            throw new ActionGateError('VALIDATION_ERROR', 'invite_code is required for accept_invite');
          }
          return {
            frozen: {
              action_type: 'group_invite',
              operation: 'accept_invite',
              invite_code: parsed.invite_code,
            },
            targetJid: null,
            riskLevel: 'HIGH',
            previewText: `Join group via invite code "${parsed.invite_code}"`,
          };
        }
        if (!parsed.group_jid) {
          throw new ActionGateError(
            'VALIDATION_ERROR',
            `group_jid is required for group_invite operation=${parsed.operation}`
          );
        }
        return {
          frozen: {
            action_type: 'group_invite',
            operation: parsed.operation,
            group_jid: parsed.group_jid,
          },
          targetJid: parsed.group_jid,
          riskLevel: parsed.operation === 'revoke_code' ? 'HIGH' : 'LOW',
          previewText:
            parsed.operation === 'revoke_code'
              ? `Revoke & regenerate invite link for group ${parsed.group_jid}`
              : `Fetch invite link for group ${parsed.group_jid}`,
        };
      }

      case 'group_leave':
        return {
          frozen: {
            action_type: 'group_leave',
            group_jid: parsed.group_jid,
          },
          targetJid: parsed.group_jid,
          riskLevel: 'HIGH',
          previewText: `Leave group ${parsed.group_jid}`,
        };

      case 'chat_modify': {
        let lastMessages: MinimalLastMessageRef[] = [];
        if (parsed.operation === 'archive' || parsed.operation === 'unarchive') {
          lastMessages = await this.options.readContext.getChatLastMessages(parsed.chat_jid, 5);
          if (lastMessages.length === 0) {
            throw new ActionGateError(
              'VALIDATION_ERROR',
              `Cannot ${parsed.operation} ${parsed.chat_jid}: at least one stored message in that chat is required by WhatsApp.`
            );
          }
        }
        const muteEndMs =
          parsed.operation === 'mute'
            ? this.now() + (parsed.mute_duration_minutes ?? 480) * 60_000
            : null;
        return {
          frozen: {
            action_type: 'chat_modify',
            chat_jid: parsed.chat_jid,
            operation: parsed.operation,
            mute_end_ms: muteEndMs,
            last_messages: lastMessages,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'MEDIUM',
          previewText: `Modify chat ${parsed.chat_jid}: ${parsed.operation}${parsed.operation === 'mute' ? ` (${parsed.mute_duration_minutes ?? 480}m)` : ''}`,
        };
      }

      case 'block_contact':
        return {
          frozen: {
            action_type: 'block_contact',
            jid: parsed.jid,
            operation: parsed.operation,
          },
          targetJid: parsed.jid,
          riskLevel: 'HIGH',
          previewText: `${parsed.operation === 'block' ? 'Block' : 'Unblock'} contact ${parsed.jid}`,
        };

      case 'post_status': {
        let safeFilePath: string | undefined;
        if (parsed.content_type === 'text') {
          if (!parsed.text?.trim()) {
            throw new ActionGateError('VALIDATION_ERROR', 'text is required for text status');
          }
        } else {
          if (!parsed.file_path) {
            throw new ActionGateError(
              'VALIDATION_ERROR',
              `file_path is required for ${parsed.content_type} status`
            );
          }
          safeFilePath = resolveSafeOutboundPath(parsed.file_path, this.options.allowedMediaDirs);
        }
        return {
          frozen: {
            action_type: 'post_status',
            content_type: parsed.content_type,
            text: parsed.text,
            safe_file_path: safeFilePath,
            mime_type: parsed.mime_type,
            caption: parsed.caption,
            background_color: parsed.background_color,
            font: parsed.font,
            status_jid_list: parsed.status_jid_list,
          },
          targetJid: 'status@broadcast',
          riskLevel: 'HIGH',
          previewText: `Post ${parsed.content_type} status@broadcast to ${parsed.status_jid_list.length} recipient(s)`,
        };
      }

      case 'download_status_media': {
        const statusItem: NormalizedStatusUpdate | null =
          this.options.statusBuffer?.getByKey(parsed.author_jid, parsed.provider_message_key) ??
          null;
        if (!statusItem) {
          throw new ActionGateError(
            'NOT_FOUND',
            `Buffered status ${parsed.provider_message_key} from ${parsed.author_jid} was not found or expired.`
          );
        }
        if (!statusItem.has_media) {
          throw new ActionGateError(
            'VALIDATION_ERROR',
            `Status ${parsed.provider_message_key} does not contain downloadable media.`
          );
        }
        return {
          frozen: {
            action_type: 'download_status_media',
            author_jid: parsed.author_jid,
            provider_message_key: parsed.provider_message_key,
            mime_type: statusItem.mime_type ?? 'application/octet-stream',
            raw_message_json: statusItem.raw_message_json,
          },
          targetJid: parsed.author_jid,
          riskLevel: 'LOW',
          previewText: `Download buffered status media ${parsed.provider_message_key} from ${parsed.author_jid} to temporary staging`,
        };
      }

      case 'fetch_message_history': {
        const oldest = await this.resolveMessageOrThrow(parsed.chat_jid, parsed.oldest_message_key);
        return {
          frozen: {
            action_type: 'fetch_message_history',
            chat_jid: parsed.chat_jid,
            oldest_msg_key: oldest.keyRef,
            oldest_msg_timestamp_ms: oldest.epochSeconds * 1000,
            count: parsed.count,
          },
          targetJid: parsed.chat_jid,
          riskLevel: 'LOW',
          previewText: `Request WhatsApp backfill of ${parsed.count} older message(s) before ${parsed.oldest_message_key} in ${parsed.chat_jid}`,
        };
      }
    }
  }

  public async prepareAction(rawInput: unknown): Promise<PreparedActionResult> {
    if (this.options.getMode() === 'read_only') {
      throw new ActionGateError(
        'READ_ONLY_MODE',
        'Server is in WAPRIB_MCP_MODE=read_only; mutating actions cannot be drafted.'
      );
    }

    const parsedRes = PrepareActionInputSchema.safeParse(rawInput);
    if (!parsedRes.success) {
      throw new ActionGateError('VALIDATION_ERROR', parsedRes.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    }

    const { frozen, targetJid, riskLevel, previewText } = await this.buildFrozenAction(
      parsedRes.data
    );
    const payloadJson = JSON.stringify(frozen);
    const payloadSha256 = sha256Hex(payloadJson);
    const actionId = randomUUID();
    const confirmationToken = randomBytes(24).toString('base64url');
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.confirmTtlMs).toISOString();

    await this.options.auditStore.createPendingAction({
      id: actionId,
      actionType: frozen.action_type,
      targetJid,
      payloadJson,
      payloadSha256,
      previewText,
      riskLevel,
      confirmationTokenHash: sha256Hex(confirmationToken),
      expiresAt,
      createdAt,
    });

    return {
      actionId,
      confirmationToken,
      status: 'AWAITING_CONFIRMATION',
      actionType: frozen.action_type,
      targetJid,
      riskLevel,
      previewText,
      expiresAt,
    };
  }

  public async confirmAction(input: {
    actionId: string;
    confirmationToken: string;
  }): Promise<ConfirmedActionResult> {
    const mode = this.options.getMode();
    if (mode !== 'full') {
      throw new ActionGateError(
        mode === 'read_only' ? 'READ_ONLY_MODE' : 'DRAFT_ONLY_MODE',
        `Execution blocked because WAPRIB_MCP_MODE=${mode}. Set WAPRIB_MCP_MODE=full to allow confirmed execution.`
      );
    }

    const nowIso = new Date(this.now()).toISOString();
    const tokenHash = sha256Hex(input.confirmationToken.trim());
    const claim = await this.options.auditStore.claimPendingAction(
      input.actionId.trim(),
      tokenHash,
      nowIso
    );

    if (claim.status === 'NOT_FOUND') {
      throw new ActionGateError(
        'NOT_FOUND',
        `Pending action "${input.actionId}" does not exist. Call waprib_prepare_action first.`
      );
    }
    if (claim.status === 'EXPIRED') {
      throw new ActionGateError(
        'EXPIRED',
        `Pending action "${input.actionId}" expired at ${claim.record.expiresAt}. Prepare a fresh draft with waprib_prepare_action.`
      );
    }
    if (claim.status === 'INVALID_TOKEN') {
      throw new ActionGateError(
        'INVALID_TOKEN',
        `Invalid confirmation token for action "${input.actionId}".`
      );
    }
    if (claim.status === 'PAYLOAD_TAMPERED') {
      throw new ActionGateError(
        'INVALID_TOKEN',
        `Pending action "${input.actionId}" failed payload integrity verification.`
      );
    }
    if (claim.status === 'ALREADY_PROCESSED') {
      throw new ActionGateError(
        'ALREADY_PROCESSED',
        `Pending action "${input.actionId}" was already ${claim.currentStatus}. Prepare a new draft if needed.`
      );
    }

    const rate = this.options.rateLimiter.tryAcquire();
    if (!rate.allowed) {
      await this.options.auditStore.releaseClaimOnRateLimit(
        claim.record.id,
        claim.record.previewText,
        rate.retryAfterMs,
        new Date(this.now()).toISOString()
      );
      throw new ActionGateError(
        'RATE_LIMITED',
        `${rate.reason}. Retry in ${rate.retryAfterMs}ms using the same action_id and confirmation_token.`
      );
    }

    const frozen = JSON.parse(claim.record.payloadJson) as FrozenActionPayload;

    // Re-validate outbound media path right before dispatch to eliminate TOCTOU symlink swaps.
    if (frozen.action_type === 'send_media') {
      frozen.safe_file_path = resolveSafeOutboundPath(
        frozen.safe_file_path,
        this.options.allowedMediaDirs
      );
    } else if (frozen.action_type === 'post_status' && frozen.safe_file_path) {
      frozen.safe_file_path = resolveSafeOutboundPath(
        frozen.safe_file_path,
        this.options.allowedMediaDirs
      );
    }

    try {
      const dispatchRes = await this.options.dispatcher(frozen);
      await this.options.auditStore.completePendingAction(
        claim.record.id,
        'EXECUTED',
        dispatchRes.summary,
        null,
        new Date(this.now()).toISOString()
      );
      return {
        actionId: claim.record.id,
        status: 'EXECUTED',
        actionType: claim.record.actionType,
        summary: dispatchRes.summary,
        data: dispatchRes.data,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.options.auditStore.completePendingAction(
        claim.record.id,
        'FAILED',
        claim.record.previewText,
        msg,
        new Date(this.now()).toISOString()
      );
      throw new ActionGateError('EXECUTION_FAILED', msg);
    }
  }

  public async cancelAction(actionId: string): Promise<{ cancelled: boolean; reason?: string }> {
    return this.options.auditStore.cancelPendingAction(actionId, new Date(this.now()).toISOString());
  }

  public async listPendingActions(limit = 20): Promise<PendingActionRecord[]> {
    return this.options.auditStore.listPendingActions(limit, new Date(this.now()).toISOString());
  }
}
