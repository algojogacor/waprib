import type { Client } from '@libsql/client';
import type { MinimalLastMessageRef, ParticipantRole, WaMessageKeyRef } from '../whatsapp/types.js';

export interface ResolvedContactCandidate {
  jid: string;
  phoneJid: string | null;
  lid: string | null;
  chatType: 'DM' | 'GROUP' | 'OTHER';
  savedName: string | null;
  pushName: string | null;
  verifiedName: string | null;
  chatName: string | null;
  displayName: string;
  lastMessageAt: string | null;
  matchReason: string;
  score: number;
}

export interface ChatListItem {
  jid: string;
  chatType: 'DM' | 'GROUP' | 'OTHER';
  displayName: string;
  rawName: string | null;
  unreadCount: number;
  isArchived: boolean;
  isPinned: boolean;
  muteEndTime: number | null;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  lastMessageType: string | null;
  lastMessageFromMe: boolean | null;
}

export interface PaginatedResult<T> {
  total: number;
  count: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
  items: T[];
}

export interface MessageReactionSummary {
  emoji: string;
  count: number;
  reactors: string[];
}

export interface EnrichedMediaSummary {
  assetId: string;
  mediaType: string;
  mimeType: string;
  originalFilename: string | null;
  declaredByteSize: number | null;
  actualByteSize: number | null;
  sha256: string | null;
  localPath: string | null;
  downloadStatus: string;
  durationSeconds: number | null;
}

export interface EnrichedMessage {
  id: string;
  chatJid: string;
  providerMessageKey: string;
  senderJid: string;
  senderAltJid: string | null;
  senderName: string;
  isFromMe: boolean;
  source: string;
  messageType: string;
  textBody: string | null;
  caption: string | null;
  replyToKey: string | null;
  quotedSenderJid: string | null;
  quotedSenderName: string | null;
  quotedText: string | null;
  isViewOnce: boolean;
  isEphemeral: boolean;
  isEdited: boolean;
  editedAt: string | null;
  isDeleted: boolean;
  deletedAt: string | null;
  messageTimestamp: string;
  reactions: MessageReactionSummary[];
  media: EnrichedMediaSummary | null;
}

export interface RawMessageContext {
  id: string;
  chatJid: string;
  providerMessageKey: string;
  senderJid: string;
  isFromMe: boolean;
  messageType: string;
  textBody: string | null;
  caption: string | null;
  isDeleted: boolean;
  messageTimestamp: string;
  rawMessageJson: string;
  keyRef: WaMessageKeyRef;
  epochSeconds: number;
}

export interface MediaAssetDetail {
  assetId: string;
  messageId: string;
  chatJid: string;
  providerMessageKey: string;
  mediaType: string;
  originalFilename: string | null;
  mimeType: string;
  declaredByteSize: number | null;
  actualByteSize: number | null;
  sha256: string | null;
  localPath: string | null;
  downloadStatus: string;
  durationSeconds: number | null;
}

export interface StoredGroupInfo {
  groupJid: string;
  subject: string | null;
  description: string | null;
  ephemeralExpiration: number | null;
  participants: Array<{
    participantJid: string;
    participantAltJid: string | null;
    displayName: string;
    role: ParticipantRole;
  }>;
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function normalizeIndonesianPhoneDigits(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 6) return null;
  if (digits.startsWith('0')) {
    return `62${digits.slice(1)}`;
  }
  return digits;
}

function extractEpochSeconds(rawJson: string, fallbackIso: string): number {
  try {
    const parsed = JSON.parse(rawJson) as { messageTimestamp?: number | { low?: number } };
    const ts = parsed.messageTimestamp;
    if (typeof ts === 'number' && ts > 0) return ts;
    if (ts && typeof ts === 'object' && typeof ts.low === 'number' && ts.low > 0) return ts.low;
  } catch {
    // Fallback to ISO timestamp column below.
  }
  const ms = Date.parse(fallbackIso);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

function parseKeyRef(rawJson: string, chatJid: string, keyId: string, isFromMe: boolean, senderJid: string): WaMessageKeyRef {
  try {
    const parsed = JSON.parse(rawJson) as { key?: Partial<WaMessageKeyRef> };
    if (parsed.key?.id && parsed.key?.remoteJid) {
      return {
        remoteJid: parsed.key.remoteJid,
        id: parsed.key.id,
        fromMe: parsed.key.fromMe ?? isFromMe,
        ...(parsed.key.participant ? { participant: parsed.key.participant } : {}),
      };
    }
  } catch {
    // Fallback below.
  }
  const isGroup = chatJid.endsWith('@g.us');
  return {
    remoteJid: chatJid,
    id: keyId,
    fromMe: isFromMe,
    ...(!isFromMe && isGroup ? { participant: senderJid } : {}),
  };
}

/**
 * Read-only query repository for Phase 2 MCP tools and ActionGate target/context lookups.
 * Enforces indexed batch lookups so LID-keyed and PN-keyed contacts resolve cleanly.
 */
export class ReadRepository {
  constructor(private readonly db: Client) {}

  private async resolveDisplayNames(jids: string[]): Promise<Map<string, string>> {
    const unique = Array.from(new Set(jids.filter(Boolean)));
    const names = new Map<string, string>();
    if (unique.length === 0) return names;

    const placeholders = unique.map(() => '?').join(', ');
    const contactRes = await this.db.execute({
      sql: `SELECT jid, lid, phone_jid, saved_name, verified_name, push_name
            FROM contacts
            WHERE jid IN (${placeholders}) OR lid IN (${placeholders}) OR phone_jid IN (${placeholders})`,
      args: [...unique, ...unique, ...unique],
    });

    for (const rowObj of contactRes.rows) {
      const r = rowObj as unknown as Record<string, unknown>;
      const label =
        (r.saved_name ? String(r.saved_name) : null) ??
        (r.verified_name ? String(r.verified_name) : null) ??
        (r.push_name ? String(r.push_name) : null);
      if (!label) continue;
      for (const col of ['jid', 'lid', 'phone_jid'] as const) {
        const val = r[col] ? String(r[col]) : null;
        if (!val) continue;
        if (!names.has(val) || r.saved_name) {
          names.set(val, label);
        }
      }
    }
    return names;
  }

  public async resolveContact(input: {
    query: string;
    chatType?: 'DM' | 'GROUP' | 'OTHER';
    limit?: number;
  }): Promise<ResolvedContactCandidate[]> {
    const q = input.query.trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(input.limit ?? 15, 50));
    const qLower = q.toLowerCase();
    const pattern = `%${escapeLike(qLower)}%`;
    const phoneDigits = normalizeIndonesianPhoneDigits(q);
    const phonePattern = phoneDigits ? `%${phoneDigits}%` : null;

    const contactSql = `
      SELECT c.jid, c.lid, c.phone_jid, c.saved_name, c.push_name, c.verified_name,
             ch.chat_type AS chat_type, ch.name AS chat_name, ch.last_message_at
      FROM contacts c
      LEFT JOIN chats ch ON (ch.jid = c.jid OR ch.jid = c.phone_jid OR ch.jid = c.lid)
      WHERE LOWER(COALESCE(c.saved_name, '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(c.push_name, '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(c.verified_name, '')) LIKE ? ESCAPE '\\'
         OR LOWER(c.jid) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(c.lid, '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(c.phone_jid, '')) LIKE ? ESCAPE '\\'
         ${phonePattern ? "OR c.jid LIKE ? OR COALESCE(c.phone_jid, '') LIKE ?" : ''}
      LIMIT 60
    `;
    const contactArgs = [
      pattern,
      pattern,
      pattern,
      pattern,
      pattern,
      pattern,
      ...(phonePattern ? [phonePattern, phonePattern] : []),
    ];
    const contactsRes = await this.db.execute({ sql: contactSql, args: contactArgs });

    const chatSql = `
      SELECT ch.jid, ch.chat_type, ch.name, ch.last_message_at
      FROM chats ch
      WHERE (LOWER(COALESCE(ch.name, '')) LIKE ? ESCAPE '\\' OR LOWER(ch.jid) LIKE ? ESCAPE '\\'
             ${phonePattern ? 'OR ch.jid LIKE ?' : ''})
        ${input.chatType ? 'AND ch.chat_type = ?' : ''}
      LIMIT 60
    `;
    const chatArgs = [
      pattern,
      pattern,
      ...(phonePattern ? [phonePattern] : []),
      ...(input.chatType ? [input.chatType] : []),
    ];
    const chatsRes = await this.db.execute({ sql: chatSql, args: chatArgs });

    const byKey = new Map<string, ResolvedContactCandidate>();

    const scoreCandidate = (cand: {
      jid: string;
      phoneJid: string | null;
      lid: string | null;
      savedName: string | null;
      verifiedName: string | null;
      pushName: string | null;
      chatName: string | null;
    }): { score: number; reason: string } => {
      const saved = cand.savedName?.toLowerCase() ?? '';
      const verified = cand.verifiedName?.toLowerCase() ?? '';
      const push = cand.pushName?.toLowerCase() ?? '';
      const chat = cand.chatName?.toLowerCase() ?? '';
      if (saved === qLower) return { score: 100, reason: 'exact_saved_name' };
      if (
        cand.jid.toLowerCase() === qLower ||
        cand.phoneJid?.toLowerCase() === qLower ||
        cand.lid?.toLowerCase() === qLower ||
        (phoneDigits && (cand.phoneJid?.startsWith(`${phoneDigits}@`) || cand.jid.startsWith(`${phoneDigits}@`)))
      ) {
        return { score: 95, reason: 'exact_identifier' };
      }
      if (chat === qLower) return { score: 90, reason: 'exact_chat_name' };
      if (saved.startsWith(qLower)) return { score: 85, reason: 'prefix_saved_name' };
      if (saved.includes(qLower)) return { score: 75, reason: 'saved_name' };
      if (chat.includes(qLower)) return { score: 65, reason: 'chat_name' };
      if (verified.includes(qLower)) return { score: 60, reason: 'verified_name' };
      if (push.includes(qLower)) return { score: 55, reason: 'push_name' };
      return { score: 45, reason: 'identifier_partial' };
    };

    for (const raw of contactsRes.rows) {
      const r = raw as unknown as Record<string, unknown>;
      const jid = String(r.jid);
      const phoneJid = r.phone_jid ? String(r.phone_jid) : null;
      const lid = r.lid ? String(r.lid) : null;
      const canonical = phoneJid ?? jid;
      const chatType = (r.chat_type ? String(r.chat_type) : jid.endsWith('@g.us') ? 'GROUP' : 'DM') as
        | 'DM'
        | 'GROUP'
        | 'OTHER';
      if (input.chatType && chatType !== input.chatType) continue;

      const savedName = r.saved_name ? String(r.saved_name) : null;
      const pushName = r.push_name ? String(r.push_name) : null;
      const verifiedName = r.verified_name ? String(r.verified_name) : null;
      const chatName = r.chat_name ? String(r.chat_name) : null;
      const displayName = savedName ?? verifiedName ?? chatName ?? pushName ?? canonical;
      const { score, reason } = scoreCandidate({
        jid: canonical,
        phoneJid,
        lid,
        savedName,
        verifiedName,
        pushName,
        chatName,
      });

      const prev = byKey.get(canonical);
      if (!prev || score > prev.score) {
        byKey.set(canonical, {
          jid: canonical,
          phoneJid,
          lid,
          chatType,
          savedName,
          pushName,
          verifiedName,
          chatName,
          displayName,
          lastMessageAt: r.last_message_at ? String(r.last_message_at) : null,
          matchReason: reason,
          score,
        });
      }
    }

    for (const raw of chatsRes.rows) {
      const r = raw as unknown as Record<string, unknown>;
      const jid = String(r.jid);
      const chatType = String(r.chat_type) as 'DM' | 'GROUP' | 'OTHER';
      const chatName = r.name ? String(r.name) : null;
      const { score, reason } = scoreCandidate({
        jid,
        phoneJid: jid.endsWith('@s.whatsapp.net') ? jid : null,
        lid: jid.endsWith('@lid') ? jid : null,
        savedName: null,
        verifiedName: null,
        pushName: null,
        chatName,
      });
      const prev = byKey.get(jid);
      if (!prev) {
        byKey.set(jid, {
          jid,
          phoneJid: jid.endsWith('@s.whatsapp.net') ? jid : null,
          lid: jid.endsWith('@lid') ? jid : null,
          chatType,
          savedName: null,
          pushName: null,
          verifiedName: null,
          chatName,
          displayName: chatName ?? jid,
          lastMessageAt: r.last_message_at ? String(r.last_message_at) : null,
          matchReason: reason,
          score,
        });
      } else if (score > prev.score) {
        byKey.set(jid, { ...prev, chatName: chatName ?? prev.chatName, score, matchReason: reason });
      }
    }

    return Array.from(byKey.values())
      .sort((a, b) => b.score - a.score || (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? ''))
      .slice(0, limit);
  }

  public async listChats(input: {
    chatType?: 'DM' | 'GROUP' | 'OTHER';
    includeArchived?: boolean;
    search?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<PaginatedResult<ChatListItem>> {
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const offset = Math.max(0, input.offset ?? 0);
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (input.chatType) {
      conditions.push('ch.chat_type = ?');
      args.push(input.chatType);
    }
    if (!input.includeArchived) {
      conditions.push('ch.is_archived = 0');
    }
    if (input.search?.trim()) {
      const p = `%${escapeLike(input.search.trim().toLowerCase())}%`;
      conditions.push(
        `(LOWER(COALESCE(ch.name, '')) LIKE ? ESCAPE '\\' OR LOWER(ch.jid) LIKE ? ESCAPE '\\')`
      );
      args.push(p, p);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.db.execute({
      sql: `SELECT COUNT(*) AS cnt FROM chats ch ${whereClause}`,
      args,
    });
    const total = Number((countRes.rows[0] as unknown as { cnt: number }).cnt ?? 0);

    const rowsRes = await this.db.execute({
      sql: `SELECT ch.jid, ch.chat_type, ch.name, ch.unread_count, ch.is_archived,
                   ch.is_pinned, ch.mute_end_time, ch.last_message_at
            FROM chats ch
            ${whereClause}
            ORDER BY ch.is_pinned DESC, COALESCE(ch.last_message_at, '') DESC, ch.updated_at DESC
            LIMIT ? OFFSET ?`,
      args: [...args, limit, offset],
    });

    const jids = rowsRes.rows.map((r) => String((r as unknown as { jid: string }).jid));
    const contactNames = await this.resolveDisplayNames(jids);

    // Fetch latest stored message per listed chat (small page <= 100)
    const lastMsgs = new Map<string, { preview: string | null; type: string; fromMe: boolean; ts: string }>();
    if (jids.length > 0) {
      const ph = jids.map(() => '?').join(', ');
      const msgRes = await this.db.execute({
        sql: `SELECT chat_jid, text_body, caption, message_type, is_from_me, message_timestamp
              FROM messages
              WHERE chat_jid IN (${ph})
              ORDER BY message_timestamp DESC`,
        args: jids,
      });
      for (const mRow of msgRes.rows) {
        const m = mRow as unknown as Record<string, unknown>;
        const cJid = String(m.chat_jid);
        if (lastMsgs.has(cJid)) continue;
        const text = m.text_body ? String(m.text_body) : m.caption ? String(m.caption) : null;
        lastMsgs.set(cJid, {
          preview: text ? text.slice(0, 160) : null,
          type: String(m.message_type),
          fromMe: Number(m.is_from_me) === 1,
          ts: String(m.message_timestamp),
        });
      }
    }

    const items: ChatListItem[] = rowsRes.rows.map((raw) => {
      const r = raw as unknown as Record<string, unknown>;
      const jid = String(r.jid);
      const rawName = r.name ? String(r.name) : null;
      const last = lastMsgs.get(jid);
      return {
        jid,
        chatType: String(r.chat_type) as 'DM' | 'GROUP' | 'OTHER',
        displayName: contactNames.get(jid) ?? rawName ?? jid,
        rawName,
        unreadCount: Number(r.unread_count ?? 0),
        isArchived: Number(r.is_archived ?? 0) === 1,
        isPinned: Number(r.is_pinned ?? 0) === 1,
        muteEndTime: r.mute_end_time !== null && r.mute_end_time !== undefined ? Number(r.mute_end_time) : null,
        lastMessageAt: (r.last_message_at ? String(r.last_message_at) : null) ?? last?.ts ?? null,
        lastMessagePreview: last?.preview ?? null,
        lastMessageType: last?.type ?? null,
        lastMessageFromMe: last ? last.fromMe : null,
      };
    });

    const nextOffset = offset + items.length;
    const hasMore = nextOffset < total;
    return {
      total,
      count: items.length,
      offset,
      hasMore,
      nextOffset: hasMore ? nextOffset : null,
      items,
    };
  }

  private async enrichMessageRows(rawRows: Array<Record<string, unknown>>): Promise<EnrichedMessage[]> {
    if (rawRows.length === 0) return [];

    const messageIds = rawRows.map((r) => String(r.id));
    const keys = rawRows.map((r) => String(r.provider_message_key));
    const jidsToResolve: string[] = [];
    for (const r of rawRows) {
      jidsToResolve.push(String(r.sender_jid));
      if (r.sender_alt_jid) jidsToResolve.push(String(r.sender_alt_jid));
      if (r.quoted_sender_jid) jidsToResolve.push(String(r.quoted_sender_jid));
    }

    const idPh = messageIds.map(() => '?').join(', ');
    const mediaRes = await this.db.execute({
      sql: `SELECT id, message_id, media_type, mime_type, original_filename, declared_byte_size,
                   actual_byte_size, sha256, local_path, download_status, duration_seconds
            FROM media_assets
            WHERE message_id IN (${idPh})`,
      args: messageIds,
    });
    const mediaByMsgId = new Map<string, EnrichedMediaSummary>();
    for (const raw of mediaRes.rows) {
      const m = raw as unknown as Record<string, unknown>;
      mediaByMsgId.set(String(m.message_id), {
        assetId: String(m.id),
        mediaType: String(m.media_type),
        mimeType: String(m.mime_type),
        originalFilename: m.original_filename ? String(m.original_filename) : null,
        declaredByteSize: m.declared_byte_size !== null ? Number(m.declared_byte_size) : null,
        actualByteSize: m.actual_byte_size !== null ? Number(m.actual_byte_size) : null,
        sha256: m.sha256 ? String(m.sha256) : null,
        localPath: m.local_path ? String(m.local_path) : null,
        downloadStatus: String(m.download_status),
        durationSeconds: m.duration_seconds !== null ? Number(m.duration_seconds) : null,
      });
    }

    const keyPh = keys.map(() => '?').join(', ');
    const reactRes = await this.db.execute({
      sql: `SELECT chat_jid, message_key, reactor_jid, emoji
            FROM message_reactions
            WHERE message_key IN (${keyPh}) AND emoji IS NOT NULL AND emoji != ''`,
      args: keys,
    });
    for (const raw of reactRes.rows) {
      jidsToResolve.push(String((raw as unknown as { reactor_jid: string }).reactor_jid));
    }

    const displayNames = await this.resolveDisplayNames(jidsToResolve);

    const reactionsByChatKey = new Map<string, Map<string, Set<string>>>();
    for (const raw of reactRes.rows) {
      const rr = raw as unknown as Record<string, unknown>;
      const ck = `${String(rr.chat_jid)}::${String(rr.message_key)}`;
      const emoji = String(rr.emoji);
      const reactorJid = String(rr.reactor_jid);
      const reactorLabel = displayNames.get(reactorJid) ?? reactorJid;
      let byEmoji = reactionsByChatKey.get(ck);
      if (!byEmoji) {
        byEmoji = new Map();
        reactionsByChatKey.set(ck, byEmoji);
      }
      let reactors = byEmoji.get(emoji);
      if (!reactors) {
        reactors = new Set();
        byEmoji.set(emoji, reactors);
      }
      reactors.add(reactorLabel);
    }

    return rawRows.map((r) => {
      const chatJid = String(r.chat_jid);
      const providerKey = String(r.provider_message_key);
      const senderJid = String(r.sender_jid);
      const senderAltJid = r.sender_alt_jid ? String(r.sender_alt_jid) : null;
      const pushName = r.sender_push_name ? String(r.sender_push_name) : null;
      const quotedSenderJid = r.quoted_sender_jid ? String(r.quoted_sender_jid) : null;
      const senderName =
        displayNames.get(senderJid) ??
        (senderAltJid ? displayNames.get(senderAltJid) : undefined) ??
        pushName ??
        senderJid;
      const quotedSenderName = quotedSenderJid
        ? (displayNames.get(quotedSenderJid) ?? quotedSenderJid)
        : null;

      const byEmoji = reactionsByChatKey.get(`${chatJid}::${providerKey}`);
      const reactions: MessageReactionSummary[] = byEmoji
        ? Array.from(byEmoji.entries()).map(([emoji, reactors]) => ({
            emoji,
            count: reactors.size,
            reactors: Array.from(reactors),
          }))
        : [];

      return {
        id: String(r.id),
        chatJid,
        providerMessageKey: providerKey,
        senderJid,
        senderAltJid,
        senderName,
        isFromMe: Number(r.is_from_me) === 1,
        source: String(r.source),
        messageType: String(r.message_type),
        textBody: r.text_body ? String(r.text_body) : null,
        caption: r.caption ? String(r.caption) : null,
        replyToKey: r.reply_to_key ? String(r.reply_to_key) : null,
        quotedSenderJid,
        quotedSenderName,
        quotedText: r.quoted_text ? String(r.quoted_text) : null,
        isViewOnce: Number(r.is_view_once) === 1,
        isEphemeral: Number(r.is_ephemeral) === 1,
        isEdited: Number(r.is_edited) === 1,
        editedAt: r.edited_at ? String(r.edited_at) : null,
        isDeleted: Number(r.is_deleted) === 1,
        deletedAt: r.deleted_at ? String(r.deleted_at) : null,
        messageTimestamp: String(r.message_timestamp),
        reactions,
        media: mediaByMsgId.get(String(r.id)) ?? null,
      };
    });
  }

  public async readMessages(input: {
    chatJid: string;
    limit?: number;
    offset?: number;
    afterIso?: string;
    beforeIso?: string;
  }): Promise<PaginatedResult<EnrichedMessage> & { chatName: string | null }> {
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const offset = Math.max(0, input.offset ?? 0);
    const conditions = ['chat_jid = ?'];
    const args: Array<string | number> = [input.chatJid];

    if (input.afterIso) {
      conditions.push('message_timestamp >= ?');
      args.push(input.afterIso);
    }
    if (input.beforeIso) {
      conditions.push('message_timestamp <= ?');
      args.push(input.beforeIso);
    }
    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const countRes = await this.db.execute({
      sql: `SELECT COUNT(*) AS cnt FROM messages ${whereClause}`,
      args,
    });
    const total = Number((countRes.rows[0] as unknown as { cnt: number }).cnt ?? 0);

    const chatRes = await this.db.execute({
      sql: 'SELECT name FROM chats WHERE jid = ?',
      args: [input.chatJid],
    });
    const namesMap = await this.resolveDisplayNames([input.chatJid]);
    const chatName =
      namesMap.get(input.chatJid) ??
      (chatRes.rows[0] ? ((chatRes.rows[0] as unknown as { name: string | null }).name ?? null) : null);

    // Fetch newest-first page, then reverse slice so conversation reads chronologically
    const msgRes = await this.db.execute({
      sql: `SELECT * FROM messages ${whereClause} ORDER BY message_timestamp DESC, created_at DESC LIMIT ? OFFSET ?`,
      args: [...args, limit, offset],
    });

    const chronological = [...msgRes.rows]
      .reverse()
      .map((r) => r as unknown as Record<string, unknown>);
    const items = await this.enrichMessageRows(chronological);

    const nextOffset = offset + items.length;
    const hasMore = nextOffset < total;
    return {
      chatName,
      total,
      count: items.length,
      offset,
      hasMore,
      nextOffset: hasMore ? nextOffset : null,
      items,
    };
  }

  public async searchMessages(input: {
    query?: string;
    chatJid?: string;
    mediaType?: string;
    afterIso?: string;
    beforeIso?: string;
    limit?: number;
    offset?: number;
  }): Promise<PaginatedResult<EnrichedMessage & { chatName: string }>> {
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const offset = Math.max(0, input.offset ?? 0);
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (input.chatJid) {
      conditions.push('m.chat_jid = ?');
      args.push(input.chatJid);
    }
    if (input.query?.trim()) {
      const p = `%${escapeLike(input.query.trim().toLowerCase())}%`;
      conditions.push(
        `(LOWER(COALESCE(m.text_body, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(m.caption, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(ma.original_filename, '')) LIKE ? ESCAPE '\\')`
      );
      args.push(p, p, p);
    }
    if (input.mediaType) {
      conditions.push('ma.media_type = ?');
      args.push(input.mediaType);
    }
    if (input.afterIso) {
      conditions.push('m.message_timestamp >= ?');
      args.push(input.afterIso);
    }
    if (input.beforeIso) {
      conditions.push('m.message_timestamp <= ?');
      args.push(input.beforeIso);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await this.db.execute({
      sql: `SELECT COUNT(*) AS cnt
            FROM messages m
            LEFT JOIN media_assets ma ON ma.message_id = m.id
            ${whereClause}`,
      args,
    });
    const total = Number((countRes.rows[0] as unknown as { cnt: number }).cnt ?? 0);

    const rowsRes = await this.db.execute({
      sql: `SELECT m.*
            FROM messages m
            LEFT JOIN media_assets ma ON ma.message_id = m.id
            ${whereClause}
            ORDER BY m.message_timestamp DESC
            LIMIT ? OFFSET ?`,
      args: [...args, limit, offset],
    });

    const enriched = await this.enrichMessageRows(
      rowsRes.rows.map((r) => r as unknown as Record<string, unknown>)
    );
    const chatJids = Array.from(new Set(enriched.map((e) => e.chatJid)));
    const chatNames = await this.resolveDisplayNames(chatJids);
    if (chatJids.length > 0) {
      const ph = chatJids.map(() => '?').join(', ');
      const chRes = await this.db.execute({
        sql: `SELECT jid, name FROM chats WHERE jid IN (${ph})`,
        args: chatJids,
      });
      for (const r of chRes.rows) {
        const cr = r as unknown as { jid: string; name: string | null };
        if (!chatNames.has(cr.jid) && cr.name) {
          chatNames.set(cr.jid, cr.name);
        }
      }
    }

    const items = enriched.map((e) => ({
      ...e,
      chatName: chatNames.get(e.chatJid) ?? e.chatJid,
    }));
    const nextOffset = offset + items.length;
    const hasMore = nextOffset < total;
    return {
      total,
      count: items.length,
      offset,
      hasMore,
      nextOffset: hasMore ? nextOffset : null,
      items,
    };
  }

  public async getMessageRawContext(
    chatJid: string,
    providerMessageKey: string
  ): Promise<RawMessageContext | null> {
    const res = await this.db.execute({
      sql: `SELECT id, chat_jid, provider_message_key, sender_jid, is_from_me,
                   message_type, text_body, caption, is_deleted, message_timestamp, raw_message_json
            FROM messages
            WHERE chat_jid = ? AND provider_message_key = ?
            LIMIT 1`,
      args: [chatJid, providerMessageKey],
    });
    if (res.rows.length === 0) return null;
    const r = res.rows[0] as unknown as Record<string, unknown>;
    const rawJson = String(r.raw_message_json);
    const isFromMe = Number(r.is_from_me) === 1;
    const senderJid = String(r.sender_jid);
    const msgTs = String(r.message_timestamp);
    return {
      id: String(r.id),
      chatJid: String(r.chat_jid),
      providerMessageKey: String(r.provider_message_key),
      senderJid,
      isFromMe,
      messageType: String(r.message_type),
      textBody: r.text_body ? String(r.text_body) : null,
      caption: r.caption ? String(r.caption) : null,
      isDeleted: Number(r.is_deleted) === 1,
      messageTimestamp: msgTs,
      rawMessageJson: rawJson,
      keyRef: parseKeyRef(rawJson, String(r.chat_jid), String(r.provider_message_key), isFromMe, senderJid),
      epochSeconds: extractEpochSeconds(rawJson, msgTs),
    };
  }

  public async getChatLastMessages(chatJid: string, limit = 5): Promise<MinimalLastMessageRef[]> {
    const res = await this.db.execute({
      sql: `SELECT provider_message_key, sender_jid, is_from_me, message_timestamp, raw_message_json
            FROM messages
            WHERE chat_jid = ?
            ORDER BY message_timestamp DESC
            LIMIT ?`,
      args: [chatJid, Math.max(1, Math.min(limit, 20))],
    });
    return res.rows.map((raw) => {
      const r = raw as unknown as Record<string, unknown>;
      const rawJson = String(r.raw_message_json);
      const msgTs = String(r.message_timestamp);
      return {
        key: parseKeyRef(
          rawJson,
          chatJid,
          String(r.provider_message_key),
          Number(r.is_from_me) === 1,
          String(r.sender_jid)
        ),
        messageTimestamp: extractEpochSeconds(rawJson, msgTs),
      };
    });
  }

  public async getMediaAsset(lookup: {
    assetId?: string;
    chatJid?: string;
    providerMessageKey?: string;
  }): Promise<MediaAssetDetail | null> {
    let res;
    if (lookup.assetId) {
      res = await this.db.execute({
        sql: `SELECT * FROM media_assets WHERE id = ? LIMIT 1`,
        args: [lookup.assetId],
      });
    } else if (lookup.chatJid && lookup.providerMessageKey) {
      res = await this.db.execute({
        sql: `SELECT * FROM media_assets WHERE chat_jid = ? AND provider_message_key = ? LIMIT 1`,
        args: [lookup.chatJid, lookup.providerMessageKey],
      });
    } else {
      return null;
    }

    if (res.rows.length === 0) return null;
    const r = res.rows[0] as unknown as Record<string, unknown>;
    return {
      assetId: String(r.id),
      messageId: String(r.message_id),
      chatJid: String(r.chat_jid),
      providerMessageKey: String(r.provider_message_key),
      mediaType: String(r.media_type),
      originalFilename: r.original_filename ? String(r.original_filename) : null,
      mimeType: String(r.mime_type),
      declaredByteSize: r.declared_byte_size !== null ? Number(r.declared_byte_size) : null,
      actualByteSize: r.actual_byte_size !== null ? Number(r.actual_byte_size) : null,
      sha256: r.sha256 ? String(r.sha256) : null,
      localPath: r.local_path ? String(r.local_path) : null,
      downloadStatus: String(r.download_status),
      durationSeconds: r.duration_seconds !== null ? Number(r.duration_seconds) : null,
    };
  }

  public async getGroupInfo(groupJid: string): Promise<StoredGroupInfo | null> {
    const chRes = await this.db.execute({
      sql: `SELECT jid, name, description, ephemeral_expiration FROM chats WHERE jid = ? AND chat_type = 'GROUP'`,
      args: [groupJid],
    });
    const partRes = await this.db.execute({
      sql: `SELECT participant_jid, participant_alt_jid, role
            FROM group_participants
            WHERE group_jid = ?
            ORDER BY CASE role WHEN 'SUPERADMIN' THEN 0 WHEN 'ADMIN' THEN 1 ELSE 2 END, participant_jid ASC`,
      args: [groupJid],
    });

    if (chRes.rows.length === 0 && partRes.rows.length === 0) return null;
    const ch = chRes.rows[0] as unknown as Record<string, unknown> | undefined;

    const jids: string[] = [];
    for (const p of partRes.rows) {
      const pr = p as unknown as { participant_jid: string; participant_alt_jid: string | null };
      jids.push(pr.participant_jid);
      if (pr.participant_alt_jid) jids.push(pr.participant_alt_jid);
    }
    const names = await this.resolveDisplayNames(jids);

    return {
      groupJid,
      subject: ch?.name ? String(ch.name) : null,
      description: ch?.description ? String(ch.description) : null,
      ephemeralExpiration:
        ch?.ephemeral_expiration !== null && ch?.ephemeral_expiration !== undefined
          ? Number(ch.ephemeral_expiration)
          : null,
      participants: partRes.rows.map((raw) => {
        const pr = raw as unknown as {
          participant_jid: string;
          participant_alt_jid: string | null;
          role: ParticipantRole;
        };
        return {
          participantJid: pr.participant_jid,
          participantAltJid: pr.participant_alt_jid,
          displayName:
            names.get(pr.participant_jid) ??
            (pr.participant_alt_jid ? names.get(pr.participant_alt_jid) : undefined) ??
            pr.participant_jid,
          role: pr.role,
        };
      }),
    };
  }
}
