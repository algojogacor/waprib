export type ConnectionStatus =
  | 'IDLE'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'DISCONNECTED'
  | 'RECONNECTING'
  | 'LOGGED_OUT';

export type ChatType = 'DM' | 'GROUP' | 'OTHER';
export type MessageSourceMode = 'LIVE' | 'HISTORY_SYNC';

export type MessageType =
  | 'TEXT'
  | 'IMAGE'
  | 'VIDEO'
  | 'AUDIO'
  | 'DOCUMENT'
  | 'STICKER'
  | 'LOCATION'
  | 'CONTACT'
  | 'POLL'
  | 'REACTION'
  | 'SYSTEM'
  | 'OTHER';

export type MediaType = 'IMAGE' | 'VIDEO' | 'AUDIO' | 'DOCUMENT' | 'STICKER';
export type ParticipantRole = 'MEMBER' | 'ADMIN' | 'SUPERADMIN';

export type MediaDownloadStatus =
  | 'PENDING_DOWNLOAD'
  | 'DOWNLOADING'
  | 'DOWNLOADED'
  | 'SKIPPED_TOO_LARGE'
  | 'TIMEOUT'
  | 'EXPIRED'
  | 'FAILED';

export type MediaDownloadSkipReason =
  | 'TIMEOUT'
  | 'TOO_LARGE'
  | 'EXPIRED'
  | 'NO_MEDIA'
  | 'DOWNLOAD_FAILED';

export interface NormalizedMediaMetadata {
  media_type: MediaType;
  mime_type: string;
  original_filename: string | null;
  declared_byte_size: number | null;
  duration_seconds: number | null;
}

export interface NormalizedMessage {
  chat_jid: string;
  chat_type: ChatType;
  provider_message_key: string;
  sender_jid: string;
  sender_alt_jid: string | null;
  sender_push_name: string | null;
  is_from_me: boolean;
  source: MessageSourceMode;
  message_type: MessageType;
  text_body: string | null;
  caption: string | null;
  reply_to_key: string | null;
  quoted_sender_jid: string | null;
  quoted_text: string | null;
  is_view_once: boolean;
  is_ephemeral: boolean;
  is_edited: boolean;
  message_timestamp: string;
  received_at: string;
  media: NormalizedMediaMetadata | null;
  raw_message_json: string;
}

export interface NormalizedContact {
  jid: string;
  lid: string | null;
  phone_jid: string | null;
  saved_name: string | null;
  push_name: string | null;
  verified_name: string | null;
}

export interface NormalizedChat {
  jid: string;
  chat_type: ChatType;
  name: string | null;
  description: string | null;
  unread_count: number | null;
  is_archived: boolean | null;
  is_pinned: boolean | null;
  mute_end_time: number | null;
  ephemeral_expiration: number | null;
  last_message_at: string | null;
  raw_metadata_json: string;
}

export interface NormalizedGroupParticipant {
  participant_jid: string;
  participant_alt_jid: string | null;
  role: ParticipantRole;
}

export interface NormalizedGroup {
  group_jid: string;
  subject: string | null;
  description: string | null;
  ephemeral_expiration: number | null;
  participants: NormalizedGroupParticipant[];
  raw_metadata_json: string;
}

export interface NormalizedGroupParticipantDelta {
  group_jid: string;
  action: 'add' | 'remove' | 'promote' | 'demote' | 'modify';
  participants: NormalizedGroupParticipant[];
}

export interface NormalizedMessageEdit {
  chat_jid: string;
  provider_message_key: string;
  new_text_body: string | null;
  new_caption: string | null;
  edited_at: string;
}

export interface NormalizedMessageDelete {
  chat_jid: string;
  provider_message_key: string;
  deleted_at: string;
}

export interface NormalizedReaction {
  chat_jid: string;
  message_key: string;
  reactor_jid: string;
  emoji: string | null;
  reacted_at: string;
}

export interface NormalizedCallEvent {
  call_id: string;
  chat_jid: string;
  caller_jid: string;
  caller_pn: string | null;
  is_group: boolean;
  is_video: boolean;
  status: string;
  occurred_at: string;
}

export interface NormalizedStatusUpdate {
  provider_message_key: string;
  author_jid: string;
  author_alt_jid: string | null;
  author_push_name: string | null;
  message_type: MessageType;
  text_body: string | null;
  caption: string | null;
  has_media: boolean;
  mime_type: string | null;
  message_timestamp: string;
  received_at: string;
  raw_message_json: string;
}

export interface MediaDownloadResult {
  buffer: Buffer | null;
  mimeType: string | null;
  skipReason?: MediaDownloadSkipReason;
  declaredBytes?: number;
  errorMessage?: string;
}

export interface MediaDownloadOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * Abstract seam used by the gatherer queue worker so it never imports Baileys directly.
 */
export interface MediaDownloader {
  download(rawMessage: unknown, options?: MediaDownloadOptions): Promise<MediaDownloadResult>;
}

/**
 * Minimal event-source seam emitted by WhatsAppConnection and consumed by gatherer/handler.ts.
 */
export interface WhatsAppEventSource {
  on(event: 'messages.upsert', listener: (payload: { type: string; messages: unknown[] }) => void): this;
  on(event: 'messages.update', listener: (updates: unknown[]) => void): this;
  on(event: 'messages.delete', listener: (deletion: unknown) => void): this;
  on(event: 'messages.reaction', listener: (reactions: unknown[]) => void): this;
  on(
    event: 'messaging-history.set',
    listener: (history: {
      chats: unknown[];
      contacts: unknown[];
      messages: unknown[];
      lidPnMappings?: Array<{ lid: string; pn: string }>;
      syncType?: number | null;
    }) => void
  ): this;
  on(event: 'contacts.upsert', listener: (contacts: unknown[]) => void): this;
  on(event: 'contacts.update', listener: (contacts: unknown[]) => void): this;
  on(event: 'lid-mapping.update', listener: (mapping: { lid: string; pn: string }) => void): this;
  on(event: 'chats.upsert', listener: (chats: unknown[]) => void): this;
  on(event: 'chats.update', listener: (chats: unknown[]) => void): this;
  on(event: 'groups.upsert', listener: (groups: unknown[]) => void): this;
  on(event: 'groups.update', listener: (groups: unknown[]) => void): this;
  on(
    event: 'group-participants.update',
    listener: (update: {
      id: string;
      action: string;
      participants: Array<string | { id: string; phoneNumber?: string; admin?: string | null }>;
    }) => void
  ): this;
  on(event: 'call', listener: (calls: unknown[]) => void): this;
}

export interface WaMessageKeyRef {
  remoteJid: string;
  id: string;
  fromMe?: boolean;
  participant?: string;
}

export interface MinimalLastMessageRef {
  key: WaMessageKeyRef;
  messageTimestamp: number;
}

export interface WhatsAppSendResult {
  providerMessageKey: string | null;
  chatJid: string;
  timestampIso: string;
}

export interface WhatsAppNumberCheckResult {
  input: string;
  jid: string | null;
  exists: boolean;
  lid: string | null;
}

export interface WhatsAppProfileInfo {
  jid: string;
  bioStatus: string | null;
  bioSetAt: string | null;
  profilePictureUrl: string | null;
}

export interface WhatsAppGroupMetadataInfo {
  groupJid: string;
  subject: string;
  description: string | null;
  ownerJid: string | null;
  announceOnly: boolean;
  lockedSettings: boolean;
  ephemeralDuration: number | null;
  participants: NormalizedGroupParticipant[];
}

export interface StatusBufferPort {
  list(filter?: { authorJid?: string; limit?: number }): NormalizedStatusUpdate[];
  getByKey(authorJid: string, providerMessageKey: string): NormalizedStatusUpdate | null;
}

/**
 * Abstract Baileys Phase 2 action & live-query seam.
 * Implementations live exclusively in `src/whatsapp/actions.ts`.
 */
export interface WhatsAppActionPort {
  sendText(input: {
    chatJid: string;
    text: string;
    mentions?: string[];
    quotedRawMessageJson?: string | null;
    markReadKeys?: WaMessageKeyRef[];
    typingDelayMs?: number;
  }): Promise<WhatsAppSendResult>;

  sendMedia(input: {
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
  }): Promise<WhatsAppSendResult>;

  forwardMessage(input: {
    toChatJid: string;
    rawMessageJson: string;
    forceForward?: boolean;
  }): Promise<WhatsAppSendResult>;

  editMessage(input: {
    key: WaMessageKeyRef;
    newText: string;
  }): Promise<WhatsAppSendResult>;

  deleteMessage(input: {
    key: WaMessageKeyRef;
  }): Promise<WhatsAppSendResult>;

  sendReaction(input: {
    key: WaMessageKeyRef;
    emoji: string;
  }): Promise<WhatsAppSendResult>;

  sendPoll(input: {
    chatJid: string;
    name: string;
    values: string[];
    selectableCount?: number;
  }): Promise<WhatsAppSendResult>;

  markRead(input: {
    keys: WaMessageKeyRef[];
  }): Promise<void>;

  sendPresence(input: {
    chatJid: string;
    presence: 'unavailable' | 'available' | 'composing' | 'recording' | 'paused';
  }): Promise<void>;

  getGroupMetadata(groupJid: string): Promise<WhatsAppGroupMetadataInfo>;

  groupParticipantsUpdate(input: {
    groupJid: string;
    participants: string[];
    action: 'add' | 'remove' | 'promote' | 'demote';
  }): Promise<Array<{ jid: string; status: string }>>;

  groupUpdateSubject(input: {
    groupJid: string;
    subject: string;
  }): Promise<void>;

  groupUpdateDescription(input: {
    groupJid: string;
    description?: string;
  }): Promise<void>;

  groupSettingUpdate(input: {
    groupJid: string;
    setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked';
  }): Promise<void>;

  groupInviteCode(groupJid: string): Promise<string | null>;
  groupRevokeInvite(groupJid: string): Promise<string | null>;
  groupAcceptInvite(code: string): Promise<string | null>;
  groupLeave(groupJid: string): Promise<void>;

  onWhatsApp(phoneNumbers: string[]): Promise<WhatsAppNumberCheckResult[]>;

  fetchProfileInfo(input: {
    jid: string;
    pictureType?: 'preview' | 'image';
  }): Promise<WhatsAppProfileInfo>;

  chatModify(input: {
    chatJid: string;
    modification:
      | { kind: 'archive'; archived: boolean; lastMessages: MinimalLastMessageRef[] }
      | { kind: 'pin'; pinned: boolean }
      | { kind: 'mute'; muteEndMs: number | null };
  }): Promise<void>;

  updateBlockStatus(input: {
    jid: string;
    action: 'block' | 'unblock';
  }): Promise<void>;

  postStatus(input: {
    contentType: 'text' | 'image' | 'video';
    text?: string;
    filePath?: string;
    mimeType?: string;
    caption?: string;
    backgroundColor?: string;
    font?: number;
    statusJidList: string[];
  }): Promise<WhatsAppSendResult>;

  fetchMessageHistory(input: {
    count: number;
    oldestMsgKey: WaMessageKeyRef;
    oldestMsgTimestampMs: number;
  }): Promise<string>;
}

