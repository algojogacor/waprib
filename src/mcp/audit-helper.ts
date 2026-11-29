import type { CallToolResult } from '@modelcontextprotocol/server';

export interface ToolAuditPort {
  recordToolAudit(input: {
    toolName: string;
    argsSummaryJson: string;
    outcome: 'OK' | 'ERROR';
    durationMs: number;
    errorMessage: string | null;
    createdAt?: string;
  }): Promise<void>;
}

export interface ActivityTrackerPort {
  begin(): void;
  end(): void;
}

const REDACTED_KEYS = new Set(['confirmation_token', 'confirmationToken', 'token']);

function sanitizeArgsForAudit(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '{}';
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (REDACTED_KEYS.has(k)) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string' && v.length > 200) {
      out[k] = `${v.slice(0, 197)}...`;
    } else {
      out[k] = v;
    }
  }
  return JSON.stringify(out);
}

/**
 * Wraps an MCP tool callback with `tool_audit_logs` persistence via IPC
 * and uniform actionable error formatting. Logs audit failures strictly to stderr.
 */
export async function runWithToolAudit(
  auditStore: ToolAuditPort,
  toolName: string,
  args: unknown,
  handler: () => Promise<CallToolResult>,
  activity?: ActivityTrackerPort
): Promise<CallToolResult> {
  const startedAt = Date.now();
  const argsSummaryJson = sanitizeArgsForAudit(args);

  activity?.begin();
  try {
    const result = await handler();
    const durationMs = Date.now() - startedAt;
    const isErr = Boolean(result.isError);
    let errText: string | null = null;
    if (isErr && Array.isArray(result.content)) {
      const firstText = result.content.find((c) => c.type === 'text');
      if (firstText && 'text' in firstText) {
        errText = String(firstText.text).slice(0, 500);
      }
    }

    try {
      await auditStore.recordToolAudit({
        toolName,
        argsSummaryJson,
        outcome: isErr ? 'ERROR' : 'OK',
        durationMs,
        errorMessage: errText,
      });
    } catch (auditErr) {
      console.error(`[mcp-audit] Failed to persist tool audit for ${toolName}:`, auditErr);
    }

    return result;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);

    try {
      await auditStore.recordToolAudit({
        toolName,
        argsSummaryJson,
        outcome: 'ERROR',
        durationMs,
        errorMessage: message.slice(0, 500),
      });
    } catch (auditErr) {
      console.error(`[mcp-audit] Failed to persist error audit for ${toolName}:`, auditErr);
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Error (${toolName}): ${message}` }],
    };
  } finally {
    activity?.end();
  }
}

export function formatToolResponse(
  format: 'markdown' | 'json',
  markdown: string,
  data: Record<string, unknown>
): CallToolResult {
  if (format === 'json') {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  }
  return {
    content: [{ type: 'text', text: markdown }],
  };
}
