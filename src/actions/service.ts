import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSafeExtension } from '../gatherer/media-storage.js';
import type { MediaDownloader, WhatsAppActionPort } from '../whatsapp/types.js';
import type { ActionDispatchResult, FrozenActionPayload } from './gate.js';

export interface ActionServiceOptions {
  waActions: WhatsAppActionPort;
  mediaDownloader: MediaDownloader;
  stageDir: string;
  maxStatusMediaBytes: number;
}

function safeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'item';
}

/**
 * Executes already-verified `FrozenActionPayload` records against `WhatsAppActionPort`
 * and on-demand status media staging. Holds no Baileys imports.
 */
export class ActionService {
  constructor(private readonly options: ActionServiceOptions) {}

  public async dispatch(frozen: FrozenActionPayload): Promise<ActionDispatchResult> {
    const wa = this.options.waActions;

    switch (frozen.action_type) {
      case 'send_text': {
        const res = await wa.sendText({
          chatJid: frozen.chat_jid,
          text: frozen.text,
          mentions: frozen.mentions,
          quotedRawMessageJson: frozen.quoted_raw_message_json,
          markReadKeys: frozen.mark_read_keys,
          typingDelayMs: frozen.typing_delay_ms,
        });
        return {
          summary: `Sent text (${res.providerMessageKey ?? 'no-key'}) to ${res.chatJid}`,
          data: { ...res },
        };
      }

      case 'send_media': {
        const res = await wa.sendMedia({
          chatJid: frozen.chat_jid,
          mediaKind: frozen.media_kind,
          filePath: frozen.safe_file_path,
          mimeType: frozen.mime_type,
          fileName: frozen.file_name,
          caption: frozen.caption,
          ptt: frozen.ptt,
          gifPlayback: frozen.gif_playback,
          viewOnce: frozen.view_once,
          mentions: frozen.mentions,
          quotedRawMessageJson: frozen.quoted_raw_message_json,
          markReadKeys: frozen.mark_read_keys,
          typingDelayMs: frozen.typing_delay_ms,
        });
        return {
          summary: `Sent ${frozen.media_kind} (${res.providerMessageKey ?? 'no-key'}) to ${res.chatJid}`,
          data: { ...res },
        };
      }

      case 'forward_message': {
        const res = await wa.forwardMessage({
          toChatJid: frozen.to_chat_jid,
          rawMessageJson: frozen.raw_message_json,
          forceForward: frozen.force_forward,
        });
        return {
          summary: `Forwarded ${frozen.provider_message_key} to ${res.chatJid} (${res.providerMessageKey ?? 'no-key'})`,
          data: { ...res },
        };
      }

      case 'edit_message': {
        const res = await wa.editMessage({ key: frozen.key, newText: frozen.new_text });
        return {
          summary: `Edited message ${frozen.key.id} in ${frozen.key.remoteJid}`,
          data: { ...res },
        };
      }

      case 'delete_message': {
        const res = await wa.deleteMessage({ key: frozen.key });
        return {
          summary: `Deleted message ${frozen.key.id} in ${frozen.key.remoteJid}`,
          data: { ...res },
        };
      }

      case 'send_reaction': {
        const res = await wa.sendReaction({ key: frozen.key, emoji: frozen.emoji });
        return {
          summary: frozen.emoji
            ? `Reacted "${frozen.emoji}" on ${frozen.key.id}`
            : `Removed reaction on ${frozen.key.id}`,
          data: { ...res },
        };
      }

      case 'send_poll': {
        const res = await wa.sendPoll({
          chatJid: frozen.chat_jid,
          name: frozen.name,
          values: frozen.values,
          selectableCount: frozen.selectable_count,
        });
        return {
          summary: `Sent poll "${frozen.name}" to ${res.chatJid}`,
          data: { ...res },
        };
      }

      case 'mark_read': {
        await wa.markRead({ keys: frozen.keys });
        return {
          summary: `Marked ${frozen.keys.length} message(s) read in ${frozen.chat_jid}`,
          data: { chatJid: frozen.chat_jid, count: frozen.keys.length },
        };
      }

      case 'send_presence': {
        await wa.sendPresence({ chatJid: frozen.chat_jid, presence: frozen.presence });
        return {
          summary: `Sent presence "${frozen.presence}" to ${frozen.chat_jid}`,
          data: { chatJid: frozen.chat_jid, presence: frozen.presence },
        };
      }

      case 'group_participants': {
        const results = await wa.groupParticipantsUpdate({
          groupJid: frozen.group_jid,
          participants: frozen.participants,
          action: frozen.operation,
        });
        return {
          summary: `Group ${frozen.group_jid} ${frozen.operation} (${results.length} target(s))`,
          data: { groupJid: frozen.group_jid, results },
        };
      }

      case 'group_update_subject': {
        await wa.groupUpdateSubject({ groupJid: frozen.group_jid, subject: frozen.subject });
        return {
          summary: `Updated group ${frozen.group_jid} subject to "${frozen.subject}"`,
          data: { groupJid: frozen.group_jid, subject: frozen.subject },
        };
      }

      case 'group_update_description': {
        await wa.groupUpdateDescription({
          groupJid: frozen.group_jid,
          description: frozen.description,
        });
        return {
          summary: `Updated description for group ${frozen.group_jid}`,
          data: { groupJid: frozen.group_jid },
        };
      }

      case 'group_update_setting': {
        await wa.groupSettingUpdate({ groupJid: frozen.group_jid, setting: frozen.setting });
        return {
          summary: `Updated group ${frozen.group_jid} setting to ${frozen.setting}`,
          data: { groupJid: frozen.group_jid, setting: frozen.setting },
        };
      }

      case 'group_invite': {
        if (frozen.operation === 'accept_invite') {
          const joined = await wa.groupAcceptInvite(frozen.invite_code!);
          return {
            summary: `Accepted invite -> joined ${joined ?? 'group'}`,
            data: { groupJid: joined },
          };
        }
        const code =
          frozen.operation === 'revoke_code'
            ? await wa.groupRevokeInvite(frozen.group_jid!)
            : await wa.groupInviteCode(frozen.group_jid!);
        return {
          summary: `Group ${frozen.group_jid} invite code ready`,
          data: {
            groupJid: frozen.group_jid,
            code,
            inviteUrl: code ? `https://chat.whatsapp.com/${code}` : null,
          },
        };
      }

      case 'group_leave': {
        await wa.groupLeave(frozen.group_jid);
        return {
          summary: `Left group ${frozen.group_jid}`,
          data: { groupJid: frozen.group_jid },
        };
      }

      case 'chat_modify': {
        const mod =
          frozen.operation === 'archive' || frozen.operation === 'unarchive'
            ? {
                kind: 'archive' as const,
                archived: frozen.operation === 'archive',
                lastMessages: frozen.last_messages,
              }
            : frozen.operation === 'pin' || frozen.operation === 'unpin'
              ? { kind: 'pin' as const, pinned: frozen.operation === 'pin' }
              : { kind: 'mute' as const, muteEndMs: frozen.mute_end_ms };
        await wa.chatModify({ chatJid: frozen.chat_jid, modification: mod });
        return {
          summary: `Chat ${frozen.chat_jid} ${frozen.operation} applied`,
          data: { chatJid: frozen.chat_jid, operation: frozen.operation },
        };
      }

      case 'block_contact': {
        await wa.updateBlockStatus({ jid: frozen.jid, action: frozen.operation });
        return {
          summary: `${frozen.operation === 'block' ? 'Blocked' : 'Unblocked'} ${frozen.jid}`,
          data: { jid: frozen.jid, action: frozen.operation },
        };
      }

      case 'post_status': {
        const res = await wa.postStatus({
          contentType: frozen.content_type,
          text: frozen.text,
          filePath: frozen.safe_file_path,
          mimeType: frozen.mime_type,
          caption: frozen.caption,
          backgroundColor: frozen.background_color,
          font: frozen.font,
          statusJidList: frozen.status_jid_list,
        });
        return {
          summary: `Posted ${frozen.content_type} status (${res.providerMessageKey ?? 'no-key'})`,
          data: { ...res },
        };
      }

      case 'download_status_media': {
        const parsedRaw = JSON.parse(frozen.raw_message_json) as unknown;
        const dl = await this.options.mediaDownloader.download(parsedRaw, {
          maxBytes: this.options.maxStatusMediaBytes,
        });
        if (!dl.buffer) {
          throw new Error(
            `Status media download failed (${dl.skipReason ?? 'ERROR'}): ${dl.errorMessage ?? 'unknown error'}`
          );
        }
        const ext = resolveSafeExtension(dl.mimeType ?? frozen.mime_type, null);
        const statusDir = path.resolve(this.options.stageDir, 'status');
        fs.mkdirSync(statusDir, { recursive: true });
        const fileName = `${safeSegment(frozen.author_jid)}_${safeSegment(frozen.provider_message_key)}.${ext}`;
        const finalPath = path.join(statusDir, fileName);
        const tmpPath = `${finalPath}.tmp-${process.pid}`;
        fs.writeFileSync(tmpPath, dl.buffer);
        fs.renameSync(tmpPath, finalPath);
        const sha256 = createHash('sha256').update(dl.buffer).digest('hex');

        return {
          summary: `Downloaded status media to ${finalPath} (${dl.buffer.length} bytes)`,
          data: {
            stagedPath: finalPath,
            mimeType: dl.mimeType ?? frozen.mime_type,
            byteSize: dl.buffer.length,
            sha256,
          },
        };
      }

      case 'fetch_message_history': {
        const requestId = await wa.fetchMessageHistory({
          count: frozen.count,
          oldestMsgKey: frozen.oldest_msg_key,
          oldestMsgTimestampMs: frozen.oldest_msg_timestamp_ms,
        });
        return {
          summary: `Requested ${frozen.count} older message(s) for ${frozen.chat_jid} (req=${requestId})`,
          data: { requestId, chatJid: frozen.chat_jid, count: frozen.count },
        };
      }
    }
  }
}
