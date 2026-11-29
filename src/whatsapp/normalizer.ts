import {
  BufferJSON,
  isJidGroup,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  type Chat,
  type Contact,
  type GroupMetadata,
  type WACallEvent,
  type WAMessage,
  type WAMessageKey,
  type WAMessageUpdate,
} from '@whiskeysockets/baileys';
import type {
  ChatType,
  MessageSourceMode,
  MessageType,
  NormalizedCallEvent,
  NormalizedChat,
  NormalizedContact,
  NormalizedGroup,
  NormalizedGroupParticipant,
  NormalizedGroupParticipantDelta,
  NormalizedMediaMetadata,
  NormalizedMessage,
  NormalizedMessageDelete,
  NormalizedMessageEdit,
  NormalizedReaction,
  NormalizedStatusUpdate,
  ParticipantRole,
} from './types.js';

export type NormalizedUpsertItem =
  | { kind: 'message'; message: NormalizedMessage }
  | { kind: 'edit'; edit: NormalizedMessageEdit }
  | { kind: 'delete'; delete: NormalizedMessageDelete }
  | { kind: 'reaction'; reaction: NormalizedReaction }
  | { kind: 'status'; status: NormalizedStatusUpdate };

export interface WhatsAppNormalizer {
  normalizeUpsert(
    rawMsg: unknown,
    source: MessageSourceMode,
    receivedAt?: Date,
    selfJid?: string | null
  ): NormalizedUpsertItem | null;
  normalizeContact(rawContact: unknown): NormalizedContact | null;
  normalizeChat(rawChat: unknown): NormalizedChat | null;
  normalizeGroup(rawGroup: unknown): NormalizedGroup | null;
  normalizeGroupParticipantUpdate(rawUpdate: unknown): NormalizedGroupParticipantDelta | null;
  normalizeMessageUpdate(rawUpdate: unknown, now?: Date): NormalizedMessageEdit | null;
  normalizeMessageDelete(rawDelete: unknown, now?: Date): NormalizedMessageDelete[];
  normalizeReactionEvent(
    rawReaction: unknown,
    now?: Date,
    selfJid?: string | null
  ): NormalizedReaction | null;
  normalizeCallEvent(rawCall: unknown): NormalizedCallEvent | null;
}

export interface WhatsAppNormalizerOptions {
  getSelfJid?: () => string | null;
}

export function classifyChatType(jid: string): ChatType {
  if (!jid) return 'OTHER';
  if (isJidGroup(jid) || jid.endsWith('@g.us')) return 'GROUP';
  if (isPnUser(jid) || isLidUser(jid) || jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) {
    return 'DM';
  }
  return 'OTHER';
}

function safeJid(jid?: string | null): string | null {
  if (!jid) return null;
  try {
    return jidNormalizedUser(jid);
  } catch {
    return jid;
  }
}

function toLongNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'object' && value !== null && 'low' in value) {
    const num = Number((value as { low?: number }).low);
    return Number.isFinite(num) ? num : null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseBaileysTimestamp(ts?: unknown, fallback: Date = new Date()): string {
  const raw = toLongNumber(ts);
  if (raw === null || raw <= 0) return fallback.toISOString();
  const epochMs = raw < 10_000_000_000 ? raw * 1000 : raw;
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? fallback.toISOString() : date.toISOString();
}

export function serializeRawMessage(msg: unknown): string {
  return JSON.stringify(msg, BufferJSON.replacer);
}

interface WrapperFlags {
  isViewOnce: boolean;
  isEphemeral: boolean;
  isEdited: boolean;
}

function detectWrapperFlags(message?: proto.IMessage | null): WrapperFlags {
  let isViewOnce = false;
  let isEphemeral = false;
  let isEdited = false;
  let cur: proto.IMessage | null | undefined = message;

  for (let i = 0; i < 6 && cur; i++) {
    if (cur.ephemeralMessage?.message) {
      isEphemeral = true;
      cur = cur.ephemeralMessage.message;
      continue;
    }
    if (cur.viewOnceMessage?.message) {
      isViewOnce = true;
      cur = cur.viewOnceMessage.message;
      continue;
    }
    if (cur.viewOnceMessageV2?.message) {
      isViewOnce = true;
      cur = cur.viewOnceMessageV2.message;
      continue;
    }
    if (cur.viewOnceMessageV2Extension?.message) {
      isViewOnce = true;
      cur = cur.viewOnceMessageV2Extension.message;
      continue;
    }
    if (cur.editedMessage?.message) {
      isEdited = true;
      cur = cur.editedMessage.message;
      continue;
    }
    if (cur.documentWithCaptionMessage?.message) {
      cur = cur.documentWithCaptionMessage.message;
      continue;
    }
    if (cur.associatedChildMessage?.message) {
      cur = cur.associatedChildMessage.message;
      continue;
    }
    if (cur.groupStatusMessage?.message) {
      cur = cur.groupStatusMessage.message;
      continue;
    }
    if (cur.groupStatusMessageV2?.message) {
      cur = cur.groupStatusMessageV2.message;
      continue;
    }
    break;
  }

  if (
    cur?.imageMessage?.viewOnce ||
    cur?.videoMessage?.viewOnce ||
    cur?.audioMessage?.viewOnce
  ) {
    isViewOnce = true;
  }

  return { isViewOnce, isEphemeral, isEdited };
}

interface ExtractedPayload {
  messageType: MessageType;
  textBody: string | null;
  caption: string | null;
  media: NormalizedMediaMetadata | null;
  contextInfo: proto.IContextInfo | null;
}

function extractPayload(content: proto.IMessage): ExtractedPayload {
  if (content.conversation) {
    return {
      messageType: 'TEXT',
      textBody: content.conversation,
      caption: null,
      media: null,
      contextInfo: null,
    };
  }

  if (content.extendedTextMessage) {
    return {
      messageType: 'TEXT',
      textBody: content.extendedTextMessage.text || null,
      caption: null,
      media: null,
      contextInfo: content.extendedTextMessage.contextInfo || null,
    };
  }

  if (content.imageMessage) {
    const img = content.imageMessage;
    return {
      messageType: 'IMAGE',
      textBody: null,
      caption: img.caption || null,
      media: {
        media_type: 'IMAGE',
        mime_type: img.mimetype || 'image/jpeg',
        original_filename: null,
        declared_byte_size: toLongNumber(img.fileLength),
        duration_seconds: null,
      },
      contextInfo: img.contextInfo || null,
    };
  }

  if (content.videoMessage) {
    const vid = content.videoMessage;
    return {
      messageType: 'VIDEO',
      textBody: null,
      caption: vid.caption || null,
      media: {
        media_type: 'VIDEO',
        mime_type: vid.mimetype || 'video/mp4',
        original_filename: null,
        declared_byte_size: toLongNumber(vid.fileLength),
        duration_seconds: toLongNumber(vid.seconds),
      },
      contextInfo: vid.contextInfo || null,
    };
  }

  if (content.audioMessage) {
    const aud = content.audioMessage;
    return {
      messageType: 'AUDIO',
      textBody: null,
      caption: null,
      media: {
        media_type: 'AUDIO',
        mime_type: aud.mimetype || 'audio/ogg; codecs=opus',
        original_filename: null,
        declared_byte_size: toLongNumber(aud.fileLength),
        duration_seconds: toLongNumber(aud.seconds),
      },
      contextInfo: aud.contextInfo || null,
    };
  }

  if (content.documentMessage) {
    const doc = content.documentMessage;
    return {
      messageType: 'DOCUMENT',
      textBody: null,
      caption: doc.caption || null,
      media: {
        media_type: 'DOCUMENT',
        mime_type: doc.mimetype || 'application/octet-stream',
        original_filename: doc.fileName || doc.title || null,
        declared_byte_size: toLongNumber(doc.fileLength),
        duration_seconds: null,
      },
      contextInfo: doc.contextInfo || null,
    };
  }

  if (content.stickerMessage) {
    const stk = content.stickerMessage;
    return {
      messageType: 'STICKER',
      textBody: null,
      caption: null,
      media: {
        media_type: 'STICKER',
        mime_type: stk.mimetype || 'image/webp',
        original_filename: null,
        declared_byte_size: toLongNumber(stk.fileLength),
        duration_seconds: null,
      },
      contextInfo: stk.contextInfo || null,
    };
  }

  if (content.locationMessage || content.liveLocationMessage) {
    const loc = content.locationMessage || content.liveLocationMessage!;
    const lat = loc.degreesLatitude ?? 0;
    const lon = loc.degreesLongitude ?? 0;
    const label =
      'name' in loc && loc.name
        ? `${loc.name}${'address' in loc && loc.address ? ` (${loc.address})` : ''}`
        : null;
    return {
      messageType: 'LOCATION',
      textBody: `Location: ${lat}, ${lon}${label ? ` - ${label}` : ''}`,
      caption: 'caption' in loc ? loc.caption || null : null,
      media: null,
      contextInfo: loc.contextInfo || null,
    };
  }

  if (content.contactMessage) {
    const c = content.contactMessage;
    return {
      messageType: 'CONTACT',
      textBody: `Contact: ${c.displayName || 'Unknown'}`,
      caption: null,
      media: null,
      contextInfo: c.contextInfo || null,
    };
  }

  if (content.contactsArrayMessage) {
    const arr = content.contactsArrayMessage;
    const names = (arr.contacts || []).map((c) => c.displayName).filter(Boolean);
    return {
      messageType: 'CONTACT',
      textBody: `Contacts (${arr.contacts?.length || 0}): ${names.join(', ') || arr.displayName || ''}`.trim(),
      caption: null,
      media: null,
      contextInfo: arr.contextInfo || null,
    };
  }

  const poll =
    content.pollCreationMessage ||
    content.pollCreationMessageV2 ||
    content.pollCreationMessageV3;
  if (poll) {
    const opts = (poll.options || []).map((o) => o.optionName).filter(Boolean);
    return {
      messageType: 'POLL',
      textBody: `Poll: ${poll.name || ''} [${opts.join(' | ')}]`.trim(),
      caption: null,
      media: null,
      contextInfo: poll.contextInfo || null,
    };
  }

  return {
    messageType: 'OTHER',
    textBody: null,
    caption: null,
    media: null,
    contextInfo: null,
  };
}

function extractQuotedText(quoted?: proto.IMessage | null): string | null {
  if (!quoted) return null;
  const unwrapped = normalizeMessageContent(quoted);
  if (!unwrapped) return null;
  const payload = extractPayload(unwrapped);
  return payload.textBody || payload.caption;
}

function isNonUserReactorJid(jid: string): boolean {
  return jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter');
}

function resolveReactorJid(params: {
  reactionSenderKey?: WAMessageKey | null;
  reactionSenderParticipant?: string | null;
  fallbackTargetKey?: WAMessageKey | null;
  selfJid?: string | null;
}): string {
  const actorKey = params.reactionSenderKey ?? params.fallbackTargetKey;
  const explicitParticipant = params.reactionSenderKey
    ? params.reactionSenderKey.participant || params.reactionSenderParticipant
    : params.fallbackTargetKey?.participant || params.reactionSenderParticipant;

  if (explicitParticipant) {
    const normalized = safeJid(explicitParticipant) || explicitParticipant;
    if (!isNonUserReactorJid(normalized)) {
      return normalized;
    }
  }
  if (actorKey?.fromMe) {
    return safeJid(params.selfJid) || 'me';
  }
  const remote = actorKey?.remoteJid;
  if (remote) {
    const normalized = safeJid(remote) || remote;
    if (!isNonUserReactorJid(normalized)) {
      return normalized;
    }
  }
  return 'unknown';
}

export function normalizeUpsert(
  rawMsg: unknown,
  source: MessageSourceMode,
  receivedAt: Date = new Date(),
  selfJid?: string | null
): NormalizedUpsertItem | null {
  const msg = rawMsg as WAMessage | null | undefined;
  if (!msg?.key?.remoteJid || !msg.key.id) {
    return null;
  }

  const chatJid = safeJid(msg.key.remoteJid) || msg.key.remoteJid;
  if (!chatJid || chatJid.endsWith('@newsletter')) {
    return null;
  }
  if (chatJid.endsWith('@broadcast') && chatJid !== 'status@broadcast') {
    return null;
  }

  const key = msg.key as WAMessageKey;
  const isFromMe = Boolean(key.fromMe);
  const outerParticipant = (msg as { participant?: string | null }).participant ?? null;
  const isGroupChat = classifyChatType(chatJid) === 'GROUP';
  const rawSender =
    key.participant ||
    outerParticipant ||
    (isFromMe && isGroupChat ? safeJid(selfJid) || 'me' : undefined) ||
    key.remoteJid ||
    '';
  const senderJid = safeJid(rawSender) || rawSender;
  const senderAltJid = safeJid(key.participant ? key.participantAlt : key.remoteJidAlt);
  const messageTimestamp = parseBaileysTimestamp(msg.messageTimestamp, receivedAt);

  // Handle stub/system events (group member add/remove, subject change, etc.)
  if (!msg.message && msg.messageStubType !== null && msg.messageStubType !== undefined) {
    if (chatJid === 'status@broadcast') return null;
    const params = Array.isArray(msg.messageStubParameters)
      ? msg.messageStubParameters.join(', ')
      : '';
    return {
      kind: 'message',
      message: {
        chat_jid: chatJid,
        chat_type: classifyChatType(chatJid),
        provider_message_key: key.id!,
        sender_jid: senderJid,
        sender_alt_jid: senderAltJid,
        sender_push_name: msg.pushName || null,
        is_from_me: isFromMe,
        source,
        message_type: 'SYSTEM',
        text_body: `SYSTEM:${String(msg.messageStubType)}${params ? ` (${params})` : ''}`,
        caption: null,
        reply_to_key: null,
        quoted_sender_jid: null,
        quoted_text: null,
        is_view_once: false,
        is_ephemeral: false,
        is_edited: false,
        message_timestamp: messageTimestamp,
        received_at: receivedAt.toISOString(),
        media: null,
        raw_message_json: serializeRawMessage(msg),
      },
    };
  }

  if (!msg.message) return null;

  const flags = detectWrapperFlags(msg.message);
  const unwrapped = normalizeMessageContent(msg.message);
  if (!unwrapped) return null;

  // Protocol messages (revoke / edit / sync noise)
  if (unwrapped.protocolMessage) {
    const pm = unwrapped.protocolMessage;
    if (pm.type === proto.Message.ProtocolMessage.Type.REVOKE && pm.key?.id) {
      const targetChat = safeJid(pm.key.remoteJid) || chatJid;
      return {
        kind: 'delete',
        delete: {
          chat_jid: targetChat,
          provider_message_key: pm.key.id,
          deleted_at: messageTimestamp,
        },
      };
    }

    if (pm.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && pm.key?.id && pm.editedMessage) {
      const targetContent = normalizeMessageContent(pm.editedMessage);
      if (!targetContent) return null;
      const editedPayload = extractPayload(targetContent);
      return {
        kind: 'edit',
        edit: {
          chat_jid: safeJid(pm.key.remoteJid) || chatJid,
          provider_message_key: pm.key.id,
          new_text_body: editedPayload.textBody,
          new_caption: editedPayload.caption,
          edited_at: toLongNumber(pm.timestampMs)
            ? new Date(toLongNumber(pm.timestampMs)!).toISOString()
            : messageTimestamp,
        },
      };
    }

    // Ignore internal protocol packets (HISTORY_SYNC_NOTIFICATION, APP_STATE_SYNC_KEY_SHARE, etc.)
    return null;
  }

  if (unwrapped.senderKeyDistributionMessage && Object.keys(unwrapped).length === 1) {
    return null;
  }

  // Inline reaction message
  if (unwrapped.reactionMessage?.key?.id) {
    const r = unwrapped.reactionMessage;
    const targetChat = safeJid(r.key!.remoteJid) || chatJid;
    const reactorJid = resolveReactorJid({
      reactionSenderKey: key,
      reactionSenderParticipant: outerParticipant,
      selfJid,
    });
    return {
      kind: 'reaction',
      reaction: {
        chat_jid: targetChat,
        message_key: r.key!.id!,
        reactor_jid: reactorJid,
        emoji: r.text ? r.text : null,
        reacted_at: toLongNumber(r.senderTimestampMs)
          ? new Date(toLongNumber(r.senderTimestampMs)!).toISOString()
          : messageTimestamp,
      },
    };
  }

  const payload = extractPayload(unwrapped);

  // Ephemeral Status/Story updates
  if (chatJid === 'status@broadcast') {
    return {
      kind: 'status',
      status: {
        provider_message_key: key.id!,
        author_jid: senderJid,
        author_alt_jid: senderAltJid,
        author_push_name: msg.pushName || null,
        message_type: payload.messageType,
        text_body: payload.textBody,
        caption: payload.caption,
        has_media: payload.media !== null,
        mime_type: payload.media?.mime_type || null,
        message_timestamp: messageTimestamp,
        received_at: receivedAt.toISOString(),
        raw_message_json: serializeRawMessage(msg),
      },
    };
  }

  return {
    kind: 'message',
    message: {
      chat_jid: chatJid,
      chat_type: classifyChatType(chatJid),
      provider_message_key: key.id!,
      sender_jid: senderJid,
      sender_alt_jid: senderAltJid,
      sender_push_name: msg.pushName || null,
      is_from_me: isFromMe,
      source,
      message_type: payload.messageType,
      text_body: payload.textBody,
      caption: payload.caption,
      reply_to_key: payload.contextInfo?.stanzaId || null,
      quoted_sender_jid: safeJid(payload.contextInfo?.participant),
      quoted_text: extractQuotedText(payload.contextInfo?.quotedMessage),
      is_view_once: flags.isViewOnce,
      is_ephemeral: flags.isEphemeral,
      is_edited: flags.isEdited,
      message_timestamp: messageTimestamp,
      received_at: receivedAt.toISOString(),
      media: payload.media,
      raw_message_json: serializeRawMessage(msg),
    },
  };
}

export function normalizeContact(rawContact: unknown): NormalizedContact | null {
  const c = rawContact as Partial<Contact> | null | undefined;
  if (!c?.id) return null;
  const jid = safeJid(c.id) || c.id;
  const lid = safeJid(c.lid) ?? (jid.endsWith('@lid') ? jid : null);
  const phoneJid = safeJid(c.phoneNumber) ?? (jid.endsWith('@s.whatsapp.net') ? jid : null);

  return {
    jid,
    lid,
    phone_jid: phoneJid,
    saved_name: c.name || null,
    push_name: c.notify || null,
    verified_name: c.verifiedName || null,
  };
}

export function normalizeChat(rawChat: unknown): NormalizedChat | null {
  const ch = rawChat as Partial<Chat> | null | undefined;
  if (!ch?.id) return null;
  const jid = safeJid(ch.id) || ch.id;
  if (jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) {
    return null;
  }

  const lastTs = toLongNumber(ch.conversationTimestamp ?? ch.lastMessageRecvTimestamp);
  return {
    jid,
    chat_type: classifyChatType(jid),
    name: ch.name || ch.displayName || null,
    description: ch.description || null,
    unread_count: ch.unreadCount ?? null,
    is_archived: typeof ch.archived === 'boolean' ? ch.archived : null,
    is_pinned: typeof ch.pinned === 'number' ? ch.pinned > 0 : null,
    mute_end_time: toLongNumber(ch.muteEndTime),
    ephemeral_expiration: ch.ephemeralExpiration ?? null,
    last_message_at: lastTs ? parseBaileysTimestamp(lastTs) : null,
    raw_metadata_json: JSON.stringify({
      id: jid,
      name: ch.name ?? null,
      displayName: ch.displayName ?? null,
    }),
  };
}

function mapParticipantRole(admin?: string | null, isAdmin?: boolean, isSuperAdmin?: boolean): ParticipantRole {
  if (admin === 'superadmin' || isSuperAdmin) return 'SUPERADMIN';
  if (admin === 'admin' || isAdmin) return 'ADMIN';
  return 'MEMBER';
}

export function normalizeGroup(rawGroup: unknown): NormalizedGroup | null {
  const g = rawGroup as Partial<GroupMetadata> | null | undefined;
  if (!g?.id) return null;
  const groupJid = safeJid(g.id) || g.id;
  const participants: NormalizedGroupParticipant[] = (g.participants || []).map((p) => {
    const participantJid = safeJid(p.id) || p.id;
    const alt = safeJid(p.phoneNumber) ?? safeJid(p.lid);
    return {
      participant_jid: participantJid,
      participant_alt_jid: alt && alt !== participantJid ? alt : null,
      role: mapParticipantRole(p.admin, p.isAdmin, p.isSuperAdmin),
    };
  });

  return {
    group_jid: groupJid,
    subject: g.subject || null,
    description: g.desc || null,
    ephemeral_expiration: g.ephemeralDuration ?? null,
    participants,
    raw_metadata_json: JSON.stringify({
      id: groupJid,
      subject: g.subject ?? null,
      owner: g.owner ?? null,
      size: g.size ?? participants.length,
    }),
  };
}

export function normalizeGroupParticipantUpdate(
  rawUpdate: unknown
): NormalizedGroupParticipantDelta | null {
  const u = rawUpdate as {
    id?: string;
    action?: string;
    participants?: Array<string | { id?: string; phoneNumber?: string; lid?: string; admin?: string | null }>;
  } | null;
  if (!u?.id || !u.action || !Array.isArray(u.participants)) return null;

  const groupJid = safeJid(u.id) || u.id;
  const action =
    u.action === 'add' || u.action === 'remove' || u.action === 'promote' || u.action === 'demote'
      ? u.action
      : 'modify';

  const participants: NormalizedGroupParticipant[] = u.participants
    .map((p) => {
      if (typeof p === 'string') {
        const jid = safeJid(p) || p;
        return {
          participant_jid: jid,
          participant_alt_jid: null,
          role: action === 'promote' ? ('ADMIN' as const) : ('MEMBER' as const),
        };
      }
      if (!p?.id) return null;
      const jid = safeJid(p.id) || p.id;
      const alt = safeJid(p.phoneNumber) ?? safeJid(p.lid);
      return {
        participant_jid: jid,
        participant_alt_jid: alt && alt !== jid ? alt : null,
        role:
          action === 'promote'
            ? ('ADMIN' as const)
            : action === 'demote'
              ? ('MEMBER' as const)
              : mapParticipantRole(p.admin),
      };
    })
    .filter((x): x is NormalizedGroupParticipant => x !== null);

  return { group_jid: groupJid, action, participants };
}

export function normalizeMessageUpdate(
  rawUpdate: unknown,
  now: Date = new Date()
): NormalizedMessageEdit | null {
  const upd = rawUpdate as WAMessageUpdate | null | undefined;
  if (!upd?.key?.id || !upd.key.remoteJid) return null;

  const edited = upd.update?.message
    ? normalizeMessageContent(upd.update.message)
    : null;
  if (!edited) return null;

  const payload = extractPayload(edited);
  if (payload.textBody === null && payload.caption === null) return null;

  return {
    chat_jid: safeJid(upd.key.remoteJid) || upd.key.remoteJid,
    provider_message_key: upd.key.id,
    new_text_body: payload.textBody,
    new_caption: payload.caption,
    edited_at: now.toISOString(),
  };
}

export function normalizeMessageDelete(
  rawDelete: unknown,
  now: Date = new Date()
): NormalizedMessageDelete[] {
  const del = rawDelete as { keys?: WAMessageKey[] } | null | undefined;
  if (!del?.keys || !Array.isArray(del.keys)) return [];
  return del.keys
    .filter((k) => Boolean(k?.id && k?.remoteJid))
    .map((k) => ({
      chat_jid: safeJid(k.remoteJid!) || k.remoteJid!,
      provider_message_key: k.id!,
      deleted_at: now.toISOString(),
    }));
}

export function normalizeReactionEvent(
  rawReaction: unknown,
  now: Date = new Date(),
  selfJid?: string | null
): NormalizedReaction | null {
  const item = rawReaction as { key?: WAMessageKey; reaction?: proto.IReaction } | null | undefined;
  if (!item?.key?.id || !item.key.remoteJid || !item.reaction) return null;
  const reactorJid = resolveReactorJid({
    reactionSenderKey: item.reaction.key,
    fallbackTargetKey: item.key,
    selfJid,
  });
  return {
    chat_jid: safeJid(item.key.remoteJid) || item.key.remoteJid,
    message_key: item.key.id,
    reactor_jid: reactorJid,
    emoji: item.reaction.text ? item.reaction.text : null,
    reacted_at: toLongNumber(item.reaction.senderTimestampMs)
      ? new Date(toLongNumber(item.reaction.senderTimestampMs)!).toISOString()
      : now.toISOString(),
  };
}

export function normalizeCallEvent(rawCall: unknown): NormalizedCallEvent | null {
  const call = rawCall as Partial<WACallEvent> | null | undefined;
  if (!call?.id || !call.from) return null;
  return {
    call_id: call.id,
    chat_jid: safeJid(call.chatId || call.groupJid || call.from) || call.from,
    caller_jid: safeJid(call.from) || call.from,
    caller_pn: safeJid(call.callerPn),
    is_group: Boolean(call.isGroup),
    is_video: Boolean(call.isVideo),
    status: String(call.status || 'unknown'),
    occurred_at: call.date ? new Date(call.date).toISOString() : new Date().toISOString(),
  };
}

export function createWhatsAppNormalizer(options: WhatsAppNormalizerOptions = {}): WhatsAppNormalizer {
  const getSelfJid = options.getSelfJid;
  return {
    normalizeUpsert: (rawMsg, source, receivedAt, selfJidOverride) =>
      normalizeUpsert(rawMsg, source, receivedAt, selfJidOverride ?? getSelfJid?.()),
    normalizeContact,
    normalizeChat,
    normalizeGroup,
    normalizeGroupParticipantUpdate,
    normalizeMessageUpdate,
    normalizeMessageDelete,
    normalizeReactionEvent: (rawReaction, now, selfJidOverride) =>
      normalizeReactionEvent(rawReaction, now, selfJidOverride ?? getSelfJid?.()),
    normalizeCallEvent,
  };
}
