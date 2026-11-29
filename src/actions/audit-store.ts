import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Client } from '@libsql/client';

export type ActionRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';
export type PendingActionStatus =
  | 'PENDING'
  | 'CONFIRMED'
  | 'EXECUTED'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED';

export type ActionAuditOutcome =
  | 'PREPARED'
  | 'EXECUTED'
  | 'CANCELLED'
  | 'REJECTED'
  | 'RATE_LIMITED'
  | 'FAILED';

export interface PendingActionRecord {
  id: string;
  actionType: string;
  targetJid: string | null;
  payloadJson: string;
  payloadSha256: string;
  previewText: string;
  riskLevel: ActionRiskLevel;
  confirmationTokenHash: string;
  status: PendingActionStatus;
  errorMessage: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  executedAt: string | null;
}

export interface CreatePendingActionInput {
  id: string;
  actionType: string;
  targetJid: string | null;
  payloadJson: string;
  payloadSha256: string;
  previewText: string;
  riskLevel: ActionRiskLevel;
  confirmationTokenHash: string;
  expiresAt: string;
  createdAt?: string;
}

export type ClaimPendingActionResult =
  | { status: 'CLAIMED'; record: PendingActionRecord }
  | { status: 'NOT_FOUND' }
  | { status: 'ALREADY_PROCESSED'; currentStatus: PendingActionStatus }
  | { status: 'EXPIRED'; record: PendingActionRecord }
  | { status: 'INVALID_TOKEN' }
  | { status: 'PAYLOAD_TAMPERED' };

export interface ActionAuditEntry {
  id: string;
  pendingActionId: string | null;
  actionType: string;
  targetJid: string | null;
  outcome: ActionAuditOutcome;
  summary: string;
  errorMessage: string | null;
  createdAt: string;
}

export interface ToolAuditEntry {
  id: string;
  toolName: string;
  argsSummaryJson: string;
  outcome: 'OK' | 'ERROR';
  durationMs: number;
  errorMessage: string | null;
  createdAt: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function mapPendingRow(row: Record<string, unknown>): PendingActionRecord {
  return {
    id: String(row.id),
    actionType: String(row.action_type),
    targetJid: row.target_jid ? String(row.target_jid) : null,
    payloadJson: String(row.payload_json),
    payloadSha256: String(row.payload_sha256),
    previewText: String(row.preview_text),
    riskLevel: String(row.risk_level) as ActionRiskLevel,
    confirmationTokenHash: String(row.confirmation_token_hash),
    status: String(row.status) as PendingActionStatus,
    errorMessage: row.error_message ? String(row.error_message) : null,
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    executedAt: row.executed_at ? String(row.executed_at) : null,
  };
}

/**
 * SQLite store for Phase 2 two-step confirmation drafts, action execution audits,
 * and MCP tool call audit logs.
 */
export class ActionAuditStore {
  constructor(private readonly db: Client) {}

  public async createPendingAction(input: CreatePendingActionInput): Promise<PendingActionRecord> {
    const now = input.createdAt ?? new Date().toISOString();
    const tx = await this.db.transaction('write');
    try {
      await tx.execute({
        sql: `INSERT INTO pending_actions (
                id, action_type, target_jid, payload_json, payload_sha256,
                preview_text, risk_level, confirmation_token_hash, status,
                expires_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
        args: [
          input.id,
          input.actionType,
          input.targetJid,
          input.payloadJson,
          input.payloadSha256,
          input.previewText,
          input.riskLevel,
          input.confirmationTokenHash,
          input.expiresAt,
          now,
          now,
        ],
      });

      await tx.execute({
        sql: `INSERT INTO action_audit_logs (
                id, pending_action_id, action_type, target_jid, outcome, summary, created_at
              ) VALUES (?, ?, ?, ?, 'PREPARED', ?, ?)`,
        args: [randomUUID(), input.id, input.actionType, input.targetJid, input.previewText, now],
      });

      await tx.commit();
      return {
        id: input.id,
        actionType: input.actionType,
        targetJid: input.targetJid,
        payloadJson: input.payloadJson,
        payloadSha256: input.payloadSha256,
        previewText: input.previewText,
        riskLevel: input.riskLevel,
        confirmationTokenHash: input.confirmationTokenHash,
        status: 'PENDING',
        errorMessage: null,
        expiresAt: input.expiresAt,
        createdAt: now,
        updatedAt: now,
        executedAt: null,
      };
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  public async getPendingAction(id: string): Promise<PendingActionRecord | null> {
    const res = await this.db.execute({
      sql: 'SELECT * FROM pending_actions WHERE id = ?',
      args: [id],
    });
    if (res.rows.length === 0) return null;
    return mapPendingRow(res.rows[0] as unknown as Record<string, unknown>);
  }

  public async listPendingActions(
    limit = 20,
    nowIso: string = new Date().toISOString()
  ): Promise<PendingActionRecord[]> {
    await this.expireStalePendingActions(nowIso);
    const res = await this.db.execute({
      sql: `SELECT * FROM pending_actions
            WHERE status = 'PENDING'
            ORDER BY created_at DESC
            LIMIT ?`,
      args: [Math.max(1, Math.min(limit, 100))],
    });
    return res.rows.map((r) => mapPendingRow(r as unknown as Record<string, unknown>));
  }

  public async expireStalePendingActions(nowIso: string = new Date().toISOString()): Promise<number> {
    const res = await this.db.execute({
      sql: `UPDATE pending_actions
            SET status = 'EXPIRED', updated_at = ?
            WHERE status = 'PENDING' AND expires_at <= ?`,
      args: [nowIso, nowIso],
    });
    return res.rowsAffected ?? 0;
  }

  /**
   * Atomically verifies confirmation token, TTL, and payload integrity before claiming.
   */
  public async claimPendingAction(
    id: string,
    tokenHash: string,
    nowIso: string = new Date().toISOString()
  ): Promise<ClaimPendingActionResult> {
    const tx = await this.db.transaction('write');
    try {
      const sel = await tx.execute({
        sql: 'SELECT * FROM pending_actions WHERE id = ?',
        args: [id],
      });
      if (sel.rows.length === 0) {
        await tx.rollback();
        return { status: 'NOT_FOUND' };
      }

      const record = mapPendingRow(sel.rows[0] as unknown as Record<string, unknown>);
      if (record.status !== 'PENDING') {
        await tx.rollback();
        return { status: 'ALREADY_PROCESSED', currentStatus: record.status };
      }

      if (Date.parse(record.expiresAt) <= Date.parse(nowIso)) {
        await tx.execute({
          sql: `UPDATE pending_actions SET status = 'EXPIRED', updated_at = ? WHERE id = ?`,
          args: [nowIso, id],
        });
        await tx.commit();
        return { status: 'EXPIRED', record: { ...record, status: 'EXPIRED', updatedAt: nowIso } };
      }

      if (!safeEqualHex(record.confirmationTokenHash, tokenHash)) {
        await tx.execute({
          sql: `INSERT INTO action_audit_logs (
                  id, pending_action_id, action_type, target_jid, outcome, summary, error_message, created_at
                ) VALUES (?, ?, ?, ?, 'REJECTED', ?, ?, ?)`,
          args: [
            randomUUID(),
            id,
            record.actionType,
            record.targetJid,
            record.previewText,
            'Invalid confirmation token',
            nowIso,
          ],
        });
        await tx.commit();
        return { status: 'INVALID_TOKEN' };
      }

      const actualDigest = sha256Hex(record.payloadJson);
      if (!safeEqualHex(actualDigest, record.payloadSha256)) {
        await tx.execute({
          sql: `UPDATE pending_actions SET status = 'FAILED', error_message = ?, updated_at = ? WHERE id = ?`,
          args: ['Payload integrity digest mismatch', nowIso, id],
        });
        await tx.execute({
          sql: `INSERT INTO action_audit_logs (
                  id, pending_action_id, action_type, target_jid, outcome, summary, error_message, created_at
                ) VALUES (?, ?, ?, ?, 'REJECTED', ?, ?, ?)`,
          args: [
            randomUUID(),
            id,
            record.actionType,
            record.targetJid,
            record.previewText,
            'Payload integrity digest mismatch',
            nowIso,
          ],
        });
        await tx.commit();
        return { status: 'PAYLOAD_TAMPERED' };
      }

      const upd = await tx.execute({
        sql: `UPDATE pending_actions
              SET status = 'CONFIRMED', updated_at = ?
              WHERE id = ? AND status = 'PENDING'`,
        args: [nowIso, id],
      });
      if ((upd.rowsAffected ?? 0) !== 1) {
        await tx.rollback();
        return { status: 'ALREADY_PROCESSED', currentStatus: 'CONFIRMED' };
      }

      await tx.commit();
      return { status: 'CLAIMED', record: { ...record, status: 'CONFIRMED', updatedAt: nowIso } };
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  /**
   * Releases a claimed draft back to PENDING when pre-dispatch rate limiting rejects execution.
   */
  public async releaseClaimOnRateLimit(
    id: string,
    summary: string,
    retryAfterMs: number,
    nowIso: string = new Date().toISOString()
  ): Promise<void> {
    const tx = await this.db.transaction('write');
    try {
      const existing = await tx.execute({
        sql: 'SELECT action_type, target_jid FROM pending_actions WHERE id = ?',
        args: [id],
      });
      if (existing.rows.length === 0) {
        await tx.rollback();
        return;
      }
      const row = existing.rows[0] as unknown as { action_type: string; target_jid: string | null };

      await tx.execute({
        sql: `UPDATE pending_actions SET status = 'PENDING', updated_at = ? WHERE id = ? AND status = 'CONFIRMED'`,
        args: [nowIso, id],
      });
      await tx.execute({
        sql: `INSERT INTO action_audit_logs (
                id, pending_action_id, action_type, target_jid, outcome, summary, error_message, created_at
              ) VALUES (?, ?, ?, ?, 'RATE_LIMITED', ?, ?, ?)`,
        args: [
          randomUUID(),
          id,
          row.action_type,
          row.target_jid,
          summary,
          `Rate limited; retry after ${retryAfterMs}ms`,
          nowIso,
        ],
      });
      await tx.commit();
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  public async completePendingAction(
    id: string,
    outcome: 'EXECUTED' | 'FAILED',
    summary: string,
    errorMessage: string | null = null,
    nowIso: string = new Date().toISOString()
  ): Promise<void> {
    const tx = await this.db.transaction('write');
    try {
      const existing = await tx.execute({
        sql: 'SELECT action_type, target_jid FROM pending_actions WHERE id = ?',
        args: [id],
      });
      if (existing.rows.length === 0) {
        await tx.rollback();
        return;
      }
      const row = existing.rows[0] as unknown as { action_type: string; target_jid: string | null };

      await tx.execute({
        sql: `UPDATE pending_actions
              SET status = ?, error_message = ?, updated_at = ?, executed_at = ?
              WHERE id = ?`,
        args: [outcome, errorMessage, nowIso, outcome === 'EXECUTED' ? nowIso : null, id],
      });
      await tx.execute({
        sql: `INSERT INTO action_audit_logs (
                id, pending_action_id, action_type, target_jid, outcome, summary, error_message, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [randomUUID(), id, row.action_type, row.target_jid, outcome, summary, errorMessage, nowIso],
      });
      await tx.commit();
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  public async cancelPendingAction(
    id: string,
    nowIso: string = new Date().toISOString()
  ): Promise<{ cancelled: boolean; reason?: string }> {
    const tx = await this.db.transaction('write');
    try {
      const sel = await tx.execute({
        sql: 'SELECT action_type, target_jid, preview_text, status FROM pending_actions WHERE id = ?',
        args: [id],
      });
      if (sel.rows.length === 0) {
        await tx.rollback();
        return { cancelled: false, reason: 'NOT_FOUND' };
      }
      const row = sel.rows[0] as unknown as {
        action_type: string;
        target_jid: string | null;
        preview_text: string;
        status: PendingActionStatus;
      };
      if (row.status !== 'PENDING') {
        await tx.rollback();
        return { cancelled: false, reason: `Cannot cancel action in status ${row.status}` };
      }

      await tx.execute({
        sql: `UPDATE pending_actions SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND status = 'PENDING'`,
        args: [nowIso, id],
      });
      await tx.execute({
        sql: `INSERT INTO action_audit_logs (
                id, pending_action_id, action_type, target_jid, outcome, summary, created_at
              ) VALUES (?, ?, ?, ?, 'CANCELLED', ?, ?)`,
        args: [randomUUID(), id, row.action_type, row.target_jid, row.preview_text, nowIso],
      });
      await tx.commit();
      return { cancelled: true };
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  public async recordActionAudit(input: Omit<ActionAuditEntry, 'id' | 'createdAt'> & { createdAt?: string }): Promise<void> {
    await this.db.execute({
      sql: `INSERT INTO action_audit_logs (
              id, pending_action_id, action_type, target_jid, outcome, summary, error_message, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        randomUUID(),
        input.pendingActionId,
        input.actionType,
        input.targetJid,
        input.outcome,
        input.summary,
        input.errorMessage,
        input.createdAt ?? new Date().toISOString(),
      ],
    });
  }

  public async listActionAuditLogs(limit = 30): Promise<ActionAuditEntry[]> {
    const res = await this.db.execute({
      sql: `SELECT * FROM action_audit_logs ORDER BY created_at DESC LIMIT ?`,
      args: [Math.max(1, Math.min(limit, 200))],
    });
    return res.rows.map((r) => {
      const row = r as unknown as Record<string, unknown>;
      return {
        id: String(row.id),
        pendingActionId: row.pending_action_id ? String(row.pending_action_id) : null,
        actionType: String(row.action_type),
        targetJid: row.target_jid ? String(row.target_jid) : null,
        outcome: String(row.outcome) as ActionAuditOutcome,
        summary: String(row.summary),
        errorMessage: row.error_message ? String(row.error_message) : null,
        createdAt: String(row.created_at),
      };
    });
  }

  public async recordToolAudit(input: Omit<ToolAuditEntry, 'id' | 'createdAt'> & { createdAt?: string }): Promise<void> {
    await this.db.execute({
      sql: `INSERT INTO tool_audit_logs (
              id, tool_name, args_summary_json, outcome, duration_ms, error_message, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        randomUUID(),
        input.toolName,
        input.argsSummaryJson,
        input.outcome,
        Math.max(0, Math.round(input.durationMs)),
        input.errorMessage,
        input.createdAt ?? new Date().toISOString(),
      ],
    });
  }

  public async listToolAuditLogs(limit = 30): Promise<ToolAuditEntry[]> {
    const res = await this.db.execute({
      sql: `SELECT * FROM tool_audit_logs ORDER BY created_at DESC LIMIT ?`,
      args: [Math.max(1, Math.min(limit, 200))],
    });
    return res.rows.map((r) => {
      const row = r as unknown as Record<string, unknown>;
      return {
        id: String(row.id),
        toolName: String(row.tool_name),
        argsSummaryJson: String(row.args_summary_json),
        outcome: String(row.outcome) as 'OK' | 'ERROR',
        durationMs: Number(row.duration_ms ?? 0),
        errorMessage: row.error_message ? String(row.error_message) : null,
        createdAt: String(row.created_at),
      };
    });
  }
}
