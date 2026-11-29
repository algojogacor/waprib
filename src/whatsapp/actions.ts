import {
  BufferJSON,
  jidNormalizedUser,
  type AnyMessageContent,
  type MiscMessageGenerationOptions,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import type {
  ParticipantRole,
  WaMessageKeyRef,
  WhatsAppActionPort,
  WhatsAppGroupMetadataInfo,
  WhatsAppNumberCheckResult,
  WhatsAppProfileInfo,
  WhatsAppSendResult,
} from './types.js';

function toBaileysKey(ref: WaMessageKeyRef): WAMessageKey {
  return {
    remoteJid: jidNormalizedUser(ref.remoteJid),
    id: ref.id,
    ...(ref.fromMe !== undefined ? { fromMe: ref.fromMe } : {}),
    ...(ref.participant ? { participant: jidNormalizedUser(ref.participant) } : {}),
  };
}

function reviveMessage(rawJson: string): WAMessage {
  return JSON.parse(rawJson, BufferJSON.reviver) as WAMessage;
}

function extractSendResult(chatJid: string, sent?: WAMessage | null): WhatsAppSendResult {
  const rawTs = sent?.messageTimestamp;
  const epochSec = typeof rawTs === 'number' ? rawTs : Number((rawTs as { low?: number } | undefined)?.low ?? 0);
  const timestampIso =
    epochSec > 0 ? new Date(epochSec * 1000).toISOString() : new Date().toISOString();
  return {
    providerMessageKey: sent?.key?.id ?? null,
    chatJid: sent?.key?.remoteJid ?? chatJid,
    timestampIso,
  };
}

function mapAdminRole(admin?: string | null): ParticipantRole {
  if (admin === 'superadmin') return 'SUPERADMIN';
  if (admin === 'admin') return 'ADMIN';
  return 'MEMBER';
}

const MAX_TYPING_DELAY_MS = 5000;

export interface BaileysActionsOptions {
  getSocket: () => WASocket | null;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Baileys v7 outbound & live-query adapter implementing `WhatsAppActionPort`.
 * Holds zero persistence, policy, or MCP logic; called strictly via `ActionService`.
 */
export class BaileysActions implements WhatsAppActionPort {
  private readonly getSocket: () => WASocket | null;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(options: BaileysActionsOptions) {
    this.getSocket = options.getSocket;
    this.sleepFn = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private requireSocket(): WASocket {
    const sock = this.getSocket();
    if (!sock) {
      throw new Error(
        'WhatsApp socket is not connected yet. Wait for daemon connection before executing actions.'
      );
    }
    return sock;
  }

  private async runPreSendEffects(
    sock: WASocket,
    chatJid: string,
    markReadKeys?: WaMessageKeyRef[],
    typingDelayMs?: number,
    presenceKind: 'composing' | 'recording' = 'composing'
  ): Promise<void> {
    if (markReadKeys && markReadKeys.length > 0) {
      await sock.readMessages(markReadKeys.map(toBaileysKey));
    }
    const clampedDelay = Math.min(Math.max(0, typingDelayMs ?? 0), MAX_TYPING_DELAY_MS);
    if (clampedDelay > 0) {
      await sock.sendPresenceUpdate(presenceKind, chatJid);
      await this.sleepFn(clampedDelay);
      await sock.sendPresenceUpdate('paused', chatJid);
    }
  }

  public async sendText(input: {
    chatJid: string;
    text: string;
    mentions?: string[];
    quotedRawMessageJson?: string | null;
    markReadKeys?: WaMessageKeyRef[];
    typingDelayMs?: number;
  }): Promise<WhatsAppSendResult> {
    const sock = this.requireSocket();
    const targetJid = jidNormalizedUser(input.chatJid);
    await this.runPreSendEffects(sock, targetJid, input.markReadKeys, input.typingDelayMs, 'composing');

    const content: AnyMessageContent = {
      text: input.text,
      ...(input.mentions && input.mentions.length > 0
        ? { mentions: input.mentions.map((j) => jidNormalizedUser(j)) }
        : {}),
    };
    const options: MiscMessageGenerationOptions = {};
    if (input.quotedRawMessageJson) {
      options.quoted = reviveMessage(input.quotedRawMessageJson);
    }

    const sent = await sock.sendMessage(targetJid, content, options);
    return extractSendResult(targetJid, sent);
  }

  public async sendMedia(input: {
    chatJid: string;
    mediaKind: 'image' | 'video' | 'document' | 'audio' | 'sticker';
    filePath: string;
    mimeType: string;
    fileName?: string;
    caption?: string;
    ptt?: boolean;
    gifPlayback?: boolean;
    viewOnce?: boolean;
    mentions?: string[];
    quotedRawMessageJson?: string | null;
    markReadKeys?: WaMessageKeyRef[];
    typingDelayMs?: number;
  }): Promise<WhatsAppSendResult> {
    const sock = this.requireSocket();
    const targetJid = jidNormalizedUser(input.chatJid);
    const presenceKind = input.mediaKind === 'audio' && input.ptt ? 'recording' : 'composing';
    await this.runPreSendEffects(sock, targetJid, input.markReadKeys, input.typingDelayMs, presenceKind);

    const mediaPayload = { url: input.filePath };
    const normalizedMentions =
      input.mentions && input.mentions.length > 0
        ? input.mentions.map((j) => jidNormalizedUser(j))
        : undefined;

    let content: AnyMessageContent;
    switch (input.mediaKind) {
      case 'image':
        content = {
          image: mediaPayload,
          mimetype: input.mimeType,
          ...(input.caption ? { caption: input.caption } : {}),
          ...(normalizedMentions ? { mentions: normalizedMentions } : {}),
          ...(input.viewOnce ? { viewOnce: true } : {}),
        };
        break;
      case 'video':
        content = {
          video: mediaPayload,
          mimetype: input.mimeType,
          ...(input.caption ? { caption: input.caption } : {}),
          ...(input.gifPlayback ? { gifPlayback: true } : {}),
          ...(normalizedMentions ? { mentions: normalizedMentions } : {}),
          ...(input.viewOnce ? { viewOnce: true } : {}),
        };
        break;
      case 'audio':
        content = {
          audio: mediaPayload,
          mimetype: input.mimeType,
          ptt: Boolean(input.ptt),
          ...(input.viewOnce ? { viewOnce: true } : {}),
        };
        break;
      case 'document':
        content = {
          document: mediaPayload,
          mimetype: input.mimeType,
          fileName: input.fileName || 'attachment',
          ...(input.caption ? { caption: input.caption } : {}),
        };
        break;
      case 'sticker':
        content = {
          sticker: mediaPayload,
        };
        break;
    }

    const options: MiscMessageGenerationOptions = {};
    if (input.quotedRawMessageJson) {
      options.quoted = reviveMessage(input.quotedRawMessageJson);
    }

    const sent = await sock.sendMessage(targetJid, content, options);
    return extractSendResult(targetJid, sent);
  }

  public async forwardMessage(input: {
    toChatJid: string;
    rawMessageJson: string;
    forceForward?: boolean;
  }): Promise<WhatsAppSendResult> {
    const sock = this.requireSocket();
    const targetJid = jidNormalizedUser(input.toChatJid);
    const forwardMsg = reviveMessage(input.rawMessageJson);
    const sent = await sock.sendMessage(targetJid, {
      forward: forwardMsg,
      force: Boolean(input.forceForward),
    });
    return extractSendResult(targetJid, sent);
  }

  public async editMessage(input: {
    key: WaMessageKeyRef;
    newText: string;
  }): Promise<WhatsAppSendResult> {
    const sock = this.requireSocket();
    const key = toBaileysKey(input.key);
    const sent = await sock.sendMessage(key.remoteJid!, {
      text: input.newText,
      edit: key,
    });
    return extractSendResult(key.remoteJid!, sent);
  }

  public async deleteMessage(input: { key: WaMessageKeyRef }): Promise<WhatsAppSendResult> {
    const sock = this.requireSocket();
    const key = toBaileysKey(input.key);
    const sent = await sock.sendMessage(key.remoteJid!, {
      delete: key,
    });
    return extractSendResult(key.remoteJid!, sent);
  }

  public async sendReaction(input: {
    key: WaMessageKeyRef;
    emoji: string;
  }): Promise<WhatsAppSendResult> {
    const sock = this.requireSocket();
    const key = toBaileysKey(input.key);
    const sent = await sock.sendMessage(key.remoteJid!, {
      react: {
        text: input.emoji,
        key,
      },
    });
    return extractSendResult(key.remoteJid!, sent);
  }

  public async sendPoll(input: {
    chatJid: string;
    name: string;
    values: string[];
    selectableCount?: number;
  }): Promise<WhatsAppSendResult> {
    const sock = this.requireSocket();
    const targetJid = jidNormalizedUser(input.chatJid);
    const sent = await sock.sendMessage(targetJid, {
      poll: {
        name: input.name,
        values: input.values,
        selectableCount: input.selectableCount ?? 1,
      },
    });
    return extractSendResult(targetJid, sent);
  }

  public async markRead(input: { keys: WaMessageKeyRef[] }): Promise<void> {
    const sock = this.requireSocket();
    if (input.keys.length === 0) return;
    await sock.readMessages(input.keys.map(toBaileysKey));
  }

  public async sendPresence(input: {
    chatJid: string;
    presence: 'unavailable' | 'available' | 'composing' | 'recording' | 'paused';
  }): Promise<void> {
    const sock = this.requireSocket();
    await sock.sendPresenceUpdate(input.presence, jidNormalizedUser(input.chatJid));
  }

  public async getGroupMetadata(groupJid: string): Promise<WhatsAppGroupMetadataInfo> {
    const sock = this.requireSocket();
    const meta = await sock.groupMetadata(jidNormalizedUser(groupJid));
    return {
      groupJid: meta.id,
      subject: meta.subject,
      description: meta.desc ?? null,
      ownerJid: meta.owner ? jidNormalizedUser(meta.owner) : null,
      announceOnly: Boolean(meta.announce),
      lockedSettings: Boolean(meta.restrict),
      ephemeralDuration: meta.ephemeralDuration ?? null,
      participants: meta.participants.map((p) => {
        const participantJid = jidNormalizedUser(p.id);
        const rawAlt = p.phoneNumber ?? p.lid;
        const altNormalized = rawAlt ? jidNormalizedUser(rawAlt) : null;
        return {
          participant_jid: participantJid,
          participant_alt_jid:
            altNormalized && altNormalized !== participantJid ? altNormalized : null,
          role: mapAdminRole(
            p.admin ?? (p.isSuperAdmin ? 'superadmin' : p.isAdmin ? 'admin' : null)
          ),
        };
      }),
    };
  }

  public async groupParticipantsUpdate(input: {
    groupJid: string;
    participants: string[];
    action: 'add' | 'remove' | 'promote' | 'demote';
  }): Promise<Array<{ jid: string; status: string }>> {
    const sock = this.requireSocket();
    const results = await sock.groupParticipantsUpdate(
      jidNormalizedUser(input.groupJid),
      input.participants.map((p) => jidNormalizedUser(p)),
      input.action
    );
    return results.map((r) => ({
      jid: r.jid ? jidNormalizedUser(r.jid) : '',
      status: String(r.status),
    }));
  }

  public async groupUpdateSubject(input: { groupJid: string; subject: string }): Promise<void> {
    const sock = this.requireSocket();
    await sock.groupUpdateSubject(jidNormalizedUser(input.groupJid), input.subject);
  }

  public async groupUpdateDescription(input: {
    groupJid: string;
    description?: string;
  }): Promise<void> {
    const sock = this.requireSocket();
    await sock.groupUpdateDescription(jidNormalizedUser(input.groupJid), input.description);
  }

  public async groupSettingUpdate(input: {
    groupJid: string;
    setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked';
  }): Promise<void> {
    const sock = this.requireSocket();
    await sock.groupSettingUpdate(jidNormalizedUser(input.groupJid), input.setting);
  }

  public async groupInviteCode(groupJid: string): Promise<string | null> {
    const sock = this.requireSocket();
    const code = await sock.groupInviteCode(jidNormalizedUser(groupJid));
    return code ?? null;
  }

  public async groupRevokeInvite(groupJid: string): Promise<string | null> {
    const sock = this.requireSocket();
    const code = await sock.groupRevokeInvite(jidNormalizedUser(groupJid));
    return code ?? null;
  }

  public async groupAcceptInvite(code: string): Promise<string | null> {
    const sock = this.requireSocket();
    const cleanedCode = code.replace(/^https?:\/\/chat\.whatsapp\.com\//i, '').trim();
    const jid = await sock.groupAcceptInvite(cleanedCode);
    return jid ?? null;
  }

  public async groupLeave(groupJid: string): Promise<void> {
    const sock = this.requireSocket();
    await sock.groupLeave(jidNormalizedUser(groupJid));
  }

  public async onWhatsApp(phoneNumbers: string[]): Promise<WhatsAppNumberCheckResult[]> {
    const sock = this.requireSocket();
    const cleaned = phoneNumbers.map((p) => p.replace(/\D/g, '')).filter(Boolean);
    if (cleaned.length === 0) return [];
    const results = (await sock.onWhatsApp(...cleaned)) ?? [];
    return results.map((entry, idx) => {
      const lidRaw = (entry as { lid?: unknown }).lid;
      return {
        input: cleaned[idx] ?? entry.jid,
        jid: entry.jid ? jidNormalizedUser(entry.jid) : null,
        exists: Boolean(entry.exists),
        lid: typeof lidRaw === 'string' && lidRaw.length > 0 ? jidNormalizedUser(lidRaw) : null,
      };
    });
  }

  public async fetchProfileInfo(input: {
    jid: string;
    pictureType?: 'preview' | 'image';
  }): Promise<WhatsAppProfileInfo> {
    const sock = this.requireSocket();
    const targetJid = jidNormalizedUser(input.jid);

    let bioStatus: string | null = null;
    let bioSetAt: string | null = null;
    try {
      const statuses = await sock.fetchStatus(targetJid);
      const first = statuses?.[0] as
        | { status?: { status?: string | null; setAt?: Date } | string | null }
        | undefined;
      if (first?.status && typeof first.status === 'object') {
        bioStatus = first.status.status ?? null;
        bioSetAt = first.status.setAt ? new Date(first.status.setAt).toISOString() : null;
      } else if (typeof first?.status === 'string') {
        bioStatus = first.status;
      }
    } catch {
      // Status privacy may restrict access; leave bio fields null.
    }

    let profilePictureUrl: string | null = null;
    try {
      profilePictureUrl =
        (await sock.profilePictureUrl(targetJid, input.pictureType ?? 'preview')) ?? null;
    } catch {
      // 401/404 when no profile photo or hidden by privacy settings.
    }

    return { jid: targetJid, bioStatus, bioSetAt, profilePictureUrl };
  }

  public async chatModify(input: {
    chatJid: string;
    modification:
      | { kind: 'archive'; archived: boolean; lastMessages: Array<{ key: WaMessageKeyRef; messageTimestamp: number }> }
      | { kind: 'pin'; pinned: boolean }
      | { kind: 'mute'; muteEndMs: number | null };
  }): Promise<void> {
    const sock = this.requireSocket();
    const targetJid = jidNormalizedUser(input.chatJid);
    const mod = input.modification;
    if (mod.kind === 'archive') {
      await sock.chatModify(
        {
          archive: mod.archived,
          lastMessages: mod.lastMessages.map((m) => ({
            key: toBaileysKey(m.key),
            messageTimestamp: m.messageTimestamp,
          })),
        },
        targetJid
      );
      return;
    }
    if (mod.kind === 'pin') {
      await sock.chatModify({ pin: mod.pinned }, targetJid);
      return;
    }
    await sock.chatModify({ mute: mod.muteEndMs }, targetJid);
  }

  public async updateBlockStatus(input: {
    jid: string;
    action: 'block' | 'unblock';
  }): Promise<void> {
    const sock = this.requireSocket();
    await sock.updateBlockStatus(jidNormalizedUser(input.jid), input.action);
  }

  public async postStatus(input: {
    contentType: 'text' | 'image' | 'video';
    text?: string;
    filePath?: string;
    mimeType?: string;
    caption?: string;
    backgroundColor?: string;
    font?: number;
    statusJidList: string[];
  }): Promise<WhatsAppSendResult> {
    const sock = this.requireSocket();
    const recipients = input.statusJidList.map((j) => jidNormalizedUser(j));
    let content: AnyMessageContent;
    if (input.contentType === 'text') {
      content = { text: input.text ?? '' };
    } else if (input.contentType === 'image') {
      if (!input.filePath) throw new Error('filePath is required for image status');
      content = {
        image: { url: input.filePath },
        ...(input.mimeType ? { mimetype: input.mimeType } : {}),
        ...(input.caption ? { caption: input.caption } : {}),
      };
    } else {
      if (!input.filePath) throw new Error('filePath is required for video status');
      content = {
        video: { url: input.filePath },
        ...(input.mimeType ? { mimetype: input.mimeType } : {}),
        ...(input.caption ? { caption: input.caption } : {}),
      };
    }

    const sent = await sock.sendMessage('status@broadcast', content, {
      statusJidList: recipients,
      broadcast: true,
      ...(input.backgroundColor ? { backgroundColor: input.backgroundColor } : {}),
      ...(input.font !== undefined ? { font: input.font } : {}),
    });
    return extractSendResult('status@broadcast', sent);
  }

  public async fetchMessageHistory(input: {
    count: number;
    oldestMsgKey: WaMessageKeyRef;
    oldestMsgTimestampMs: number;
  }): Promise<string> {
    const sock = this.requireSocket();
    return sock.fetchMessageHistory(
      input.count,
      toBaileysKey(input.oldestMsgKey),
      input.oldestMsgTimestampMs
    );
  }
}
