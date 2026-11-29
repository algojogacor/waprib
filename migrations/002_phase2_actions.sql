-- =============================================================================
-- Migration: 002_phase2_actions.sql
-- Description: Phase 2 explicit action gate, audit trail, tool logs & search indexes
-- =============================================================================

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS pending_actions (
    id TEXT PRIMARY KEY,
    action_type TEXT NOT NULL,
    target_jid TEXT,
    payload_json TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    preview_text TEXT NOT NULL,
    risk_level TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH')),
    confirmation_token_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'CONFIRMED', 'EXECUTED', 'FAILED', 'CANCELLED', 'EXPIRED')
    ),
    error_message TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    executed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pending_actions_status ON pending_actions(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_pending_actions_created ON pending_actions(created_at DESC);

CREATE TABLE IF NOT EXISTS action_audit_logs (
    id TEXT PRIMARY KEY,
    pending_action_id TEXT REFERENCES pending_actions(id) ON DELETE SET NULL,
    action_type TEXT NOT NULL,
    target_jid TEXT,
    outcome TEXT NOT NULL CHECK (
        outcome IN ('PREPARED', 'EXECUTED', 'CANCELLED', 'REJECTED', 'RATE_LIMITED', 'FAILED')
    ),
    summary TEXT NOT NULL,
    error_message TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_action_audit_created ON action_audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_action_audit_pending ON action_audit_logs(pending_action_id);

CREATE TABLE IF NOT EXISTS tool_audit_logs (
    id TEXT PRIMARY KEY,
    tool_name TEXT NOT NULL,
    args_summary_json TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('OK', 'ERROR')),
    duration_ms INTEGER NOT NULL,
    error_message TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tool_audit_created ON tool_audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_audit_name ON tool_audit_logs(tool_name, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_contacts_saved_name ON contacts(saved_name);
CREATE INDEX IF NOT EXISTS idx_contacts_push_name ON contacts(push_name);
CREATE INDEX IF NOT EXISTS idx_chats_name ON chats(name);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(message_timestamp DESC);
