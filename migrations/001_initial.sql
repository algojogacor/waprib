-- =============================================================================
-- Migration: 001_initial.sql
-- Description: Initial SQLite schema for waprib Phase 1 passive gatherer
-- Invariants:
--   - Foreign keys enabled
--   - Idempotent persistence via composite UNIQUE (chat_jid, provider_message_key)
--   - Media queue stored on media_assets with PENDING_DOWNLOAD lifecycle
-- =============================================================================

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS _migrations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
    jid TEXT PRIMARY KEY,
    lid TEXT,
    phone_jid TEXT,
    saved_name TEXT,
    push_name TEXT,
    verified_name TEXT,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contacts_lid ON contacts(lid);
CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone_jid);

CREATE TABLE IF NOT EXISTS chats (
    jid TEXT PRIMARY KEY,
    chat_type TEXT NOT NULL CHECK (chat_type IN ('DM', 'GROUP', 'OTHER')),
    name TEXT,
    description TEXT,
    unread_count INTEGER NOT NULL DEFAULT 0,
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
    mute_end_time INTEGER,
    ephemeral_expiration INTEGER,
    last_message_at TEXT,
    raw_metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chats_last_msg ON chats(last_message_at DESC);

CREATE TABLE IF NOT EXISTS group_participants (
    group_jid TEXT NOT NULL,
    participant_jid TEXT NOT NULL,
    participant_alt_jid TEXT,
    role TEXT NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('MEMBER', 'ADMIN', 'SUPERADMIN')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (group_jid, participant_jid)
);

CREATE INDEX IF NOT EXISTS idx_group_participants_participant ON group_participants(participant_jid);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    chat_jid TEXT NOT NULL,
    provider_message_key TEXT NOT NULL,
    sender_jid TEXT NOT NULL,
    sender_alt_jid TEXT,
    sender_push_name TEXT,
    is_from_me INTEGER NOT NULL DEFAULT 0 CHECK (is_from_me IN (0, 1)),
    source TEXT NOT NULL DEFAULT 'LIVE' CHECK (source IN ('LIVE', 'HISTORY_SYNC')),
    message_type TEXT NOT NULL CHECK (
        message_type IN (
            'TEXT', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER',
            'LOCATION', 'CONTACT', 'POLL', 'REACTION', 'SYSTEM', 'OTHER'
        )
    ),
    text_body TEXT,
    caption TEXT,
    reply_to_key TEXT,
    quoted_sender_jid TEXT,
    quoted_text TEXT,
    is_view_once INTEGER NOT NULL DEFAULT 0 CHECK (is_view_once IN (0, 1)),
    is_ephemeral INTEGER NOT NULL DEFAULT 0 CHECK (is_ephemeral IN (0, 1)),
    is_edited INTEGER NOT NULL DEFAULT 0 CHECK (is_edited IN (0, 1)),
    edited_at TEXT,
    is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
    deleted_at TEXT,
    message_timestamp TEXT NOT NULL,
    received_at TEXT NOT NULL,
    raw_message_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    CONSTRAINT uq_messages_chat_key UNIQUE (chat_jid, provider_message_key)
);

CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_jid, message_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_jid, message_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_messages_key ON messages(provider_message_key);
CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(reply_to_key);

CREATE TABLE IF NOT EXISTS media_assets (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    chat_jid TEXT NOT NULL,
    provider_message_key TEXT NOT NULL,
    media_type TEXT NOT NULL CHECK (media_type IN ('IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER')),
    original_filename TEXT,
    mime_type TEXT NOT NULL,
    declared_byte_size INTEGER,
    actual_byte_size INTEGER,
    sha256 TEXT,
    local_path TEXT,
    download_status TEXT NOT NULL DEFAULT 'PENDING_DOWNLOAD' CHECK (
        download_status IN (
            'PENDING_DOWNLOAD', 'DOWNLOADING', 'DOWNLOADED',
            'SKIPPED_TOO_LARGE', 'TIMEOUT', 'EXPIRED', 'FAILED'
        )
    ),
    priority INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    locked_at TEXT,
    last_error TEXT,
    duration_seconds INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT uq_media_assets_chat_key UNIQUE (chat_jid, provider_message_key)
);

CREATE INDEX IF NOT EXISTS idx_media_queue ON media_assets(download_status, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_media_message ON media_assets(message_id);
CREATE INDEX IF NOT EXISTS idx_media_chat ON media_assets(chat_jid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_sha256 ON media_assets(sha256);

CREATE TABLE IF NOT EXISTS message_reactions (
    chat_jid TEXT NOT NULL,
    message_key TEXT NOT NULL,
    reactor_jid TEXT NOT NULL,
    emoji TEXT,
    reacted_at TEXT NOT NULL,
    PRIMARY KEY (chat_jid, message_key, reactor_jid)
);

CREATE TABLE IF NOT EXISTS call_logs (
    id TEXT PRIMARY KEY,
    call_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    caller_jid TEXT NOT NULL,
    caller_pn TEXT,
    is_group INTEGER NOT NULL DEFAULT 0 CHECK (is_group IN (0, 1)),
    is_video INTEGER NOT NULL DEFAULT 0 CHECK (is_video IN (0, 1)),
    status TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    CONSTRAINT uq_call_logs_id_status UNIQUE (call_id, status)
);

CREATE TABLE IF NOT EXISTS runtime_flags (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
