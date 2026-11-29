import { randomUUID } from 'node:crypto';
import type { Client } from '@libsql/client';
import type {
  MediaDownloadStatus,
  MediaType,
  NormalizedCallEvent,
  NormalizedChat,
  NormalizedContact,
  NormalizedGroup,
  NormalizedGroupParticipantDelta,
  NormalizedMessage,
  NormalizedMessageDelete,
  NormalizedMessageEdit,
  NormalizedReaction,
  WhatsAppGroupMetadataInfo,
} from '../whatsapp/types.js';

export interface SaveMessageLimits {
  maxMediaBytes: number;
  maxVideoBytes: number;
}

export interface SaveMessageResult {
  inserted: boolean;
  messageId: string;
  mediaAssetId: string | null;
}

export interface QueuedMediaJob {
  assetId: string;
  messageId: string;
  chatJid: string;
  providerMessageKey: string;
  mediaType: MediaType;
  originalFilename: string | null;
  mimeType: string;
  priority: number;
  attempts: number;
  createdAt: string;
  rawMessageJson: string;
}

export interface GathererStats {
  contacts: number;
  chats: number;
  messages: number;
  mediaByStatus: Record<string, number>;
  calls: number;
  reactions: number;
  accelerateUntil: string | null;
}

export interface RecentMessageSummary {
  chatJid: string;
  chatName: string | null;
  senderJid: string;
  senderName: string | null;
  isFromMe: boolean;
  messageType: string;
  textPreview: string | null;
  messageTimestamp: string;
  mediaStatus: string | null;
  mediaPath: string | null;
}

type SqlExecutor = Pick<Client, 'execute'>;

export class GathererStore {
  constructor(private readonly db: Client) {}

  public async upsertContact(contact: NormalizedContact, exec: SqlExecutor = this.db): Promise<void> {
    const now = new Date().toISOString();
    await exec.execute({
      sql: `INSERT INTO contacts (jid, lid, phone_jid, saved_name, push_name, verified_name, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
              lid = COALESCE(excluded.lid, contacts.lid),
              phone_jid = COALESCE(excluded.phone_jid, contacts.phone_jid),
              saved_name = COALESCE(excluded.saved_name, contacts.saved_name),
              push_name = COALESCE(excluded.push_name, contacts.push_name),
              verified_name = COALESCE(excluded.verified_name, contacts.verified_name),
              updated_at = excluded.updated_at`,
      args: [
        contact.jid,
        contact.lid,
        contact.phone_jid,
        contact.saved_name,
        contact.push_name,
        contact.verified_name,
        now,
      ],
    });
  }

  public async upsertLidPnMapping(
    mapping: { lid: string; pn: string },
    exec: SqlExecutor = this.db
  ): Promise<void> {
    if (!mapping.lid || !mapping.pn) return;
    await this.upsertContact(
      {
        jid: mapping.lid,
        lid: mapping.lid,
        phone_jid: mapping.pn,
        saved_name: null,
        push_name: null,
        verified_name: null,
      },
      exec
    );
    await this.upsertContact(
      {
        jid: mapping.pn,
        lid: mapping.lid,
        phone_jid: mapping.pn,
        saved_name: null,
        push_name: null,
        verified_name: null,
      },
      exec
    );
  }

  public async upsertChat(chat: NormalizedChat, exec: SqlExecutor = this.db): Promise<void> {
    const now = new Date().toISOString();
    await exec.execute({
      sql: `INSERT INTO chats (
              jid, chat_type, name, description, unread_count, is_archived, is_pinned,
              mute_end_time, ephemeral_expiration, last_message_at, raw_metadata_json,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
              name = COALESCE(excluded.name, chats.name),
              description = COALESCE(excluded.description, chats.description),
              unread_count = COALESCE(?, chats.unread_count),
              is_archived = COALESCE(?, chats.is_archived),
              is_pinned = COALESCE(?, chats.is_pinned),
              mute_end_time = COALESCE(excluded.mute_end_time, chats.mute_end_time),
              ephemeral_expiration = COALESCE(excluded.ephemeral_expiration, chats.ephemeral_expiration),
              last_message_at = CASE
                WHEN excluded.last_message_at IS NOT NULL
                 AND excluded.last_message_at > COALESCE(chats.last_message_at, '')
                THEN excluded.last_message_at
                ELSE chats.last_message_at
              END,
              raw_metadata_json = CASE
                WHEN excluded.raw_metadata_json != '{}' THEN excluded.raw_metadata_json
                ELSE chats.raw_metadata_json
              END,
              updated_at = excluded.updated_at`,
      args: [
        chat.jid,
        chat.chat_type,
        chat.name,
        chat.description,
        chat.unread_count ?? 0,
        chat.is_archived ? 1 : 0,
        chat.is_pinned ? 1 : 0,
        chat.mute_end_time,
        chat.ephemeral_expiration,
        chat.last_message_at,
        chat.raw_metadata_json,
        now,
        now,
        chat.unread_count,
        chat.is_archived === null ? null : chat.is_archived ? 1 : 0,
        chat.is_pinned === null ? null : chat.is_pinned ? 1 : 0,
      ],
    });
  }

  public async upsertGroup(group: NormalizedGroup): Promise<void> {
    const now = new Date().toISOString();
    const tx = await this.db.transaction('write');
    try {
      await this.upsertChat(
        {
          jid: group.group_jid,
          chat_type: 'GROUP',
          name: group.subject,
          description: group.description,
          unread_count: null,
          is_archived: null,
          is_pinned: null,
          mute_end_time: null,
          ephemeral_expiration: group.ephemeral_expiration,
          last_message_at: null,
          raw_metadata_json: group.raw_metadata_json,
        },
        tx
      );

      if (group.participants.length > 0) {
        await tx.execute({
          sql: 'DELETE FROM group_participants WHERE group_jid = ?',
          args: [group.group_jid],
        });
        for (const p of group.participants) {
          await tx.execute({
            sql: `INSERT INTO group_participants (group_jid, participant_jid, participant_alt_jid, role, updated_at)
                  VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(group_jid, participant_jid) DO UPDATE SET
                    participant_alt_jid = COALESCE(excluded.participant_alt_jid, group_participants.participant_alt_jid),
                    role = excluded.role,
                    updated_at = excluded.updated_at`,
            args: [group.group_jid, p.participant_jid, p.participant_alt_jid, p.role, now],
          });
          if (p.participant_jid.endsWith('@lid') && p.participant_alt_jid?.endsWith('@s.whatsapp.net')) {
            await this.upsertLidPnMapping(
              { lid: p.participant_jid, pn: p.participant_alt_jid },
              tx
            );
          } else if (
            p.participant_jid.endsWith('@s.whatsapp.net') &&
            p.participant_alt_jid?.endsWith('@lid')
          ) {
            await this.upsertLidPnMapping(
              { lid: p.participant_alt_jid, pn: p.participant_jid },
              tx
            );
          }
        }
      }
      await tx.commit();
    } catch (err) {
      await tx.rollback().catch(() => undefined);
      throw err;
    }
  }

  /**
   * Persists live WhatsApp `groupMetadata` fetches (`refresh_from_wa=true`) into
   * `chats`, `group_participants`, and LID-PN contact mappings.
   */
  public async upsertLiveGroupMetadata(meta: WhatsAppGroupMetadataInfo): Promise<void> {
    await this.upsertGroup({
      group_jid: meta.groupJid,
      subject: meta.subject,
      description: meta.description,
      ephemeral_expiration: meta.ephemeralDuration,
      participants: meta.participants,
      raw_metadata_json: JSON.stringify({
        id: meta.groupJid,
        subject: meta.subject,
        owner: meta.ownerJid,
        announceOnly: meta.announceOnly,
        lockedSettings: meta.lockedSettings,
        size: meta.participants.length,
      }),
    });
  }

  public async applyGroupParticipantDelta(delta: NormalizedGroupParticipantDelta): Promise<void> {
    const now = new Date().toISOString();
    const tx = await this.db.transaction('write');
    try {
      for (const p of delta.participants) {
        if (delta.action === 'remove') {
          await tx.execute({
            sql: 'DELETE FROM group_participants WHERE group_jid = ? AND participant_jid = ?',
            args: [delta.group_jid, p.participant_jid],
          });
        } else {
          await tx.execute({
            sql: `INSERT INTO group_participants (group_jid, participant_jid, participant_alt_jid, role, updated_at)
                  VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(group_jid, participant_jid) DO UPDATE SET
                    participant_alt_jid = COALESCE(excluded.participant_alt_jid, group_participants.participant_alt_jid),
                    role = excluded.role,
                    updated_at = excluded.updated_at`,
            args: [delta.group_jid, p.participant_jid, p.participant_alt_jid, p.role, now],
          });
        }
      }
      await tx.commit();
    } catch (err) {
      await tx.rollback().catch(() => undefined);
      throw err;
    }
  }

  public async saveMessage(
    message: NormalizedMessage,
    limits: SaveMessageLimits
  ): Promise<SaveMessageResult> {
    const tx = await this.db.transaction('write');
    try {
      const res = await this.saveMessageInTx(message, limits, tx);
      await tx.commit();
      return res;
    } catch (err) {
      await tx.rollback().catch(() => undefined);
      throw err;
    }
  }

  public async saveHistoryBatch(
    batch: {
      lidPnMappings: Array<{ lid: string; pn: string }>;
      contacts: NormalizedContact[];
      chats: NormalizedChat[];
      messages: NormalizedMessage[];
    },
    limits: SaveMessageLimits
  ): Promise<{ messagesInserted: number; mediaQueued: number }> {
    let messagesInserted = 0;
    let mediaQueued = 0;

    const tx = await this.db.transaction('write');
    try {
      for (const mapping of batch.lidPnMappings) {
        await this.upsertLidPnMapping(mapping, tx);
      }
      for (const contact of batch.contacts) {
        await this.upsertContact(contact, tx);
      }
      for (const chat of batch.chats) {
        await this.upsertChat(chat, tx);
      }
      for (const msg of batch.messages) {
        const res = await this.saveMessageInTx(msg, limits, tx);
        if (res.inserted) {
          messagesInserted += 1;
          if (res.mediaAssetId) mediaQueued += 1;
        }
      }
      await tx.commit();
      return { messagesInserted, mediaQueued };
    } catch (err) {
      await tx.rollback().catch(() => undefined);
      throw err;
    }
  }

  private async saveMessageInTx(
    message: NormalizedMessage,
    limits: SaveMessageLimits,
    exec: SqlExecutor
  ): Promise<SaveMessageResult> {
    const now = new Date().toISOString();

    await exec.execute({
      sql: `INSERT INTO chats (jid, chat_type, last_message_at, raw_metadata_json, created_at, updated_at)
            VALUES (?, ?, ?, '{}', ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
              last_message_at = CASE
                WHEN excluded.last_message_at > COALESCE(chats.last_message_at, '')
                THEN excluded.last_message_at
                ELSE chats.last_message_at
              END,
              updated_at = excluded.updated_at`,
      args: [message.chat_jid, message.chat_type, message.message_timestamp, now, now],
    });

    if (message.sender_jid && (message.sender_push_name || message.sender_alt_jid)) {
      const senderIsLid = message.sender_jid.endsWith('@lid');
      const altIsPn = message.sender_alt_jid?.endsWith('@s.whatsapp.net');
      const altIsLid = message.sender_alt_jid?.endsWith('@lid');
      await this.upsertContact(
        {
          jid: message.sender_jid,
          lid: senderIsLid ? message.sender_jid : altIsLid ? message.sender_alt_jid : null,
          phone_jid: !senderIsLid && message.sender_jid.endsWith('@s.whatsapp.net')
            ? message.sender_jid
            : altIsPn
              ? message.sender_alt_jid
              : null,
          saved_name: null,
          push_name: message.is_from_me ? null : message.sender_push_name,
          verified_name: null,
        },
        exec
      );
    }

    const messageId = randomUUID();
    const insertRes = await exec.execute({
      sql: `INSERT INTO messages (
              id, chat_jid, provider_message_key, sender_jid, sender_alt_jid, sender_push_name,
              is_from_me, source, message_type, text_body, caption,
              reply_to_key, quoted_sender_jid, quoted_text,
              is_view_once, is_ephemeral, is_edited,
              message_timestamp, received_at, raw_message_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(chat_jid, provider_message_key) DO NOTHING`,
      args: [
        messageId,
        message.chat_jid,
        message.provider_message_key,
        message.sender_jid,
        message.sender_alt_jid,
        message.sender_push_name,
        message.is_from_me ? 1 : 0,
        message.source,
        message.message_type,
        message.text_body,
        message.caption,
        message.reply_to_key,
        message.quoted_sender_jid,
        message.quoted_text,
        message.is_view_once ? 1 : 0,
        message.is_ephemeral ? 1 : 0,
        message.is_edited ? 1 : 0,
        message.message_timestamp,
        message.received_at,
        message.raw_message_json,
        now,
      ],
    });

    const rowsAffected = Number((insertRes as { rowsAffected?: number }).rowsAffected ?? 0);
    if (rowsAffected === 0) {
      const existing = await exec.execute({
        sql: 'SELECT id FROM messages WHERE chat_jid = ? AND provider_message_key = ? LIMIT 1',
        args: [message.chat_jid, message.provider_message_key],
      });
      const existingId = existing.rows[0]
        ? String((existing.rows[0] as Record<string, unknown>).id)
        : messageId;
      return { inserted: false, messageId: existingId, mediaAssetId: null };
    }

    let mediaAssetId: string | null = null;
    if (message.media) {
      const maxAllowed =
        message.media.media_type === 'VIDEO' ? limits.maxVideoBytes : limits.maxMediaBytes;
      const declared = message.media.declared_byte_size;
      const initialStatus: MediaDownloadStatus =
        declared !== null && declared > maxAllowed ? 'SKIPPED_TOO_LARGE' : 'PENDING_DOWNLOAD';
      const priority = message.source === 'LIVE' ? 10 : 0;

      mediaAssetId = randomUUID();
      await exec.execute({
        sql: `INSERT INTO media_assets (
                id, message_id, chat_jid, provider_message_key, media_type,
                original_filename, mime_type, declared_byte_size, download_status,
                priority, duration_seconds, last_error, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(chat_jid, provider_message_key) DO NOTHING`,
        args: [
          mediaAssetId,
          messageId,
          message.chat_jid,
          message.provider_message_key,
          message.media.media_type,
          message.media.original_filename,
          message.media.mime_type,
          declared,
          initialStatus,
          priority,
          message.media.duration_seconds,
          initialStatus === 'SKIPPED_TOO_LARGE'
            ? `Declared size ${declared} exceeds limit ${maxAllowed}`
            : null,
          now,
          now,
        ],
      });
    }

    return { inserted: true, messageId, mediaAssetId };
  }

  public async applyMessageEdit(edit: NormalizedMessageEdit): Promise<boolean> {
    const res = await this.db.execute({
      sql: `UPDATE messages
            SET text_body = COALESCE(?, text_body),
                caption = COALESCE(?, caption),
                is_edited = 1,
                edited_at = ?
            WHERE chat_jid = ? AND provider_message_key = ?`,
      args: [
        edit.new_text_body,
        edit.new_caption,
        edit.edited_at,
        edit.chat_jid,
        edit.provider_message_key,
      ],
    });
    return Number((res as { rowsAffected?: number }).rowsAffected ?? 0) > 0;
  }

  public async applyMessageDelete(del: NormalizedMessageDelete): Promise<boolean> {
    const res = await this.db.execute({
      sql: `UPDATE messages
            SET is_deleted = 1,
                deleted_at = ?
            WHERE chat_jid = ? AND provider_message_key = ?`,
      args: [del.deleted_at, del.chat_jid, del.provider_message_key],
    });
    return Number((res as { rowsAffected?: number }).rowsAffected ?? 0) > 0;
  }

  public async upsertReaction(reaction: NormalizedReaction): Promise<void> {
    await this.db.execute({
      sql: `INSERT INTO message_reactions (chat_jid, message_key, reactor_jid, emoji, reacted_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(chat_jid, message_key, reactor_jid) DO UPDATE SET
              emoji = excluded.emoji,
              reacted_at = excluded.reacted_at`,
      args: [
        reaction.chat_jid,
        reaction.message_key,
        reaction.reactor_jid,
        reaction.emoji,
        reaction.reacted_at,
      ],
    });
  }

  public async saveCallLog(call: NormalizedCallEvent): Promise<void> {
    await this.db.execute({
      sql: `INSERT OR IGNORE INTO call_logs (
              id, call_id, chat_jid, caller_jid, caller_pn, is_group, is_video, status, occurred_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        randomUUID(),
        call.call_id,
        call.chat_jid,
        call.caller_jid,
        call.caller_pn,
        call.is_group ? 1 : 0,
        call.is_video ? 1 : 0,
        call.status,
        call.occurred_at,
      ],
    });
  }

  // ===========================================================================
  // Runtime flags & manual accelerate control
  // ===========================================================================

  public async setRuntimeFlag(key: string, value: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute({
      sql: `INSERT INTO runtime_flags (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
              value = excluded.value,
              updated_at = excluded.updated_at`,
      args: [key, value, now],
    });
  }

  public async getRuntimeFlag(key: string): Promise<string | null> {
    const res = await this.db.execute({
      sql: 'SELECT value FROM runtime_flags WHERE key = ? LIMIT 1',
      args: [key],
    });
    if (res.rows.length === 0) return null;
    return String((res.rows[0] as Record<string, unknown>).value);
  }

  public async clearRuntimeFlag(key: string): Promise<void> {
    await this.db.execute({
      sql: 'DELETE FROM runtime_flags WHERE key = ?',
      args: [key],
    });
  }

  public async isAccelerateModeActive(nowMs: number = Date.now()): Promise<boolean> {
    const until = await this.getRuntimeFlag('accelerate_until');
    if (!until) return false;
    const untilMs = Date.parse(until);
    return Number.isFinite(untilMs) && untilMs > nowMs;
  }

  // ===========================================================================
  // Download job queue primitives
  // ===========================================================================

  public async recoverStaleDownloadingJobs(): Promise<number> {
    const now = new Date().toISOString();
    const res = await this.db.execute({
      sql: `UPDATE media_assets
            SET download_status = 'PENDING_DOWNLOAD',
                locked_at = NULL,
                updated_at = ?
            WHERE download_status = 'DOWNLOADING'`,
      args: [now],
    });
    return Number((res as { rowsAffected?: number }).rowsAffected ?? 0);
  }

  public async claimNextMediaBatch(
    limit: number,
    nowIso: string = new Date().toISOString()
  ): Promise<QueuedMediaJob[]> {
    if (limit <= 0) return [];
    const tx = await this.db.transaction('write');
    try {
      const sel = await tx.execute({
        sql: `SELECT ma.id AS asset_id, ma.message_id, ma.chat_jid, ma.provider_message_key,
                     ma.media_type, ma.original_filename, ma.mime_type, ma.priority,
                     ma.attempts, ma.created_at, m.raw_message_json
              FROM media_assets ma
              JOIN messages m ON m.id = ma.message_id
              WHERE ma.download_status = 'PENDING_DOWNLOAD'
                AND (ma.next_attempt_at IS NULL OR ma.next_attempt_at <= ?)
              ORDER BY ma.priority DESC, ma.created_at ASC
              LIMIT ?`,
        args: [nowIso, limit],
      });

      if (sel.rows.length === 0) {
        await tx.commit();
        return [];
      }

      const claimed: QueuedMediaJob[] = [];
      for (const row of sel.rows) {
        const r = row as Record<string, unknown>;
        const assetId = String(r.asset_id);
        const upd = await tx.execute({
          sql: `UPDATE media_assets
                SET download_status = 'DOWNLOADING',
                    locked_at = ?,
                    attempts = attempts + 1,
                    updated_at = ?
                WHERE id = ? AND download_status = 'PENDING_DOWNLOAD'`,
          args: [nowIso, nowIso, assetId],
        });
        const affected = Number((upd as { rowsAffected?: number }).rowsAffected ?? 0);
        if (affected === 1) {
          claimed.push({
            assetId,
            messageId: String(r.message_id),
            chatJid: String(r.chat_jid),
            providerMessageKey: String(r.provider_message_key),
            mediaType: String(r.media_type) as MediaType,
            originalFilename: r.original_filename ? String(r.original_filename) : null,
            mimeType: String(r.mime_type),
            priority: Number(r.priority),
            attempts: Number(r.attempts) + 1,
            createdAt: String(r.created_at),
            rawMessageJson: String(r.raw_message_json),
          });
        }
      }

      await tx.commit();
      return claimed;
    } catch (err) {
      await tx.rollback().catch(() => undefined);
      throw err;
    }
  }

  public async markMediaDownloaded(
    assetId: string,
    info: { localPath: string; actualByteSize: number; sha256: string; mimeType?: string | null }
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute({
      sql: `UPDATE media_assets
            SET download_status = 'DOWNLOADED',
                local_path = ?,
                actual_byte_size = ?,
                sha256 = ?,
                mime_type = COALESCE(?, mime_type),
                locked_at = NULL,
                last_error = NULL,
                updated_at = ?
            WHERE id = ?`,
      args: [info.localPath, info.actualByteSize, info.sha256, info.mimeType ?? null, now, assetId],
    });
  }

  public async markMediaAttemptResult(
    assetId: string,
    result: {
      status: Extract<
        MediaDownloadStatus,
        'PENDING_DOWNLOAD' | 'SKIPPED_TOO_LARGE' | 'TIMEOUT' | 'EXPIRED' | 'FAILED'
      >;
      lastError?: string | null;
      nextAttemptAt?: string | null;
    }
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute({
      sql: `UPDATE media_assets
            SET download_status = ?,
                locked_at = NULL,
                last_error = ?,
                next_attempt_at = ?,
                updated_at = ?
            WHERE id = ?`,
      args: [result.status, result.lastError ?? null, result.nextAttemptAt ?? null, now, assetId],
    });
  }

  // ===========================================================================
  // Read-only inspection queries
  // ===========================================================================

  public async getStats(): Promise<GathererStats> {
    const [cContacts, cChats, cMsgs, cMedia, cCalls, cReactions, accelUntil] = await Promise.all([
      this.db.execute('SELECT COUNT(*) AS n FROM contacts'),
      this.db.execute('SELECT COUNT(*) AS n FROM chats'),
      this.db.execute('SELECT COUNT(*) AS n FROM messages'),
      this.db.execute('SELECT download_status, COUNT(*) AS n FROM media_assets GROUP BY download_status'),
      this.db.execute('SELECT COUNT(*) AS n FROM call_logs'),
      this.db.execute('SELECT COUNT(*) AS n FROM message_reactions'),
      this.getRuntimeFlag('accelerate_until'),
    ]);

    const mediaByStatus: Record<string, number> = {};
    for (const row of cMedia.rows) {
      const r = row as Record<string, unknown>;
      mediaByStatus[String(r.download_status)] = Number(r.n);
    }

    return {
      contacts: Number((cContacts.rows[0] as Record<string, unknown>).n),
      chats: Number((cChats.rows[0] as Record<string, unknown>).n),
      messages: Number((cMsgs.rows[0] as Record<string, unknown>).n),
      mediaByStatus,
      calls: Number((cCalls.rows[0] as Record<string, unknown>).n),
      reactions: Number((cReactions.rows[0] as Record<string, unknown>).n),
      accelerateUntil: accelUntil,
    };
  }

  public async getRecentMessages(limit = 15): Promise<RecentMessageSummary[]> {
    const res = await this.db.execute({
      sql: `SELECT m.chat_jid, ch.name AS chat_name, m.sender_jid,
                   COALESCE(ct.saved_name, ct.push_name, m.sender_push_name) AS sender_name,
                   m.is_from_me, m.message_type,
                   COALESCE(m.text_body, m.caption) AS text_preview,
                   m.message_timestamp, ma.download_status AS media_status, ma.local_path AS media_path
            FROM messages m
            LEFT JOIN chats ch ON ch.jid = m.chat_jid
            LEFT JOIN contacts ct ON ct.jid = m.sender_jid
            LEFT JOIN media_assets ma ON ma.message_id = m.id
            ORDER BY m.message_timestamp DESC
            LIMIT ?`,
      args: [limit],
    });

    return res.rows.map((row) => {
      const r = row as Record<string, unknown>;
      return {
        chatJid: String(r.chat_jid),
        chatName: r.chat_name ? String(r.chat_name) : null,
        senderJid: String(r.sender_jid),
        senderName: r.sender_name ? String(r.sender_name) : null,
        isFromMe: Number(r.is_from_me) === 1,
        messageType: String(r.message_type),
        textPreview: r.text_preview ? String(r.text_preview) : null,
        messageTimestamp: String(r.message_timestamp),
        mediaStatus: r.media_status ? String(r.media_status) : null,
        mediaPath: r.media_path ? String(r.media_path) : null,
      };
    });
  }
}
