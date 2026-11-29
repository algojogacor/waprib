import { type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ActionAuditStore } from '../../actions/audit-store.js';
import type { DaemonIpcPort } from '../../ipc/protocol.js';
import { formatToolResponse, runWithToolAudit } from '../audit-helper.js';

export interface ActionToolsDeps {
  ipcClient: DaemonIpcPort;
  auditStore: Pick<ActionAuditStore, 'recordToolAudit'>;
}

const PrepareToolInputSchema = z.strictObject({
  action_type: z
    .enum([
      'send_text',
      'send_media',
      'forward_message',
      'edit_message',
      'delete_message',
      'send_reaction',
      'send_poll',
      'mark_read',
      'send_presence',
      'group_participants',
      'group_update_subject',
      'group_update_description',
      'group_update_setting',
      'group_invite',
      'group_leave',
      'chat_modify',
      'block_contact',
      'post_status',
      'download_status_media',
      'fetch_message_history',
    ])
    .describe('WhatsApp action variant to draft'),
  chat_jid: z.string().trim().optional().describe('Target DM/Group JID (@s.whatsapp.net, @g.us, @lid)'),
  group_jid: z.string().trim().optional().describe('Target Group JID (@g.us) for group_* actions'),
  jid: z.string().trim().optional().describe('Target JID for block_contact'),
  author_jid: z.string().trim().optional().describe('Status author JID for download_status_media'),
  text: z.string().optional(),
  new_text: z.string().optional(),
  mentions: z.array(z.string().trim()).optional(),
  quoted_message_key: z.string().trim().optional(),
  mark_read_message_keys: z.array(z.string().trim()).optional(),
  typing_delay_ms: z.number().int().min(0).max(5000).optional(),
  media_kind: z.enum(['image', 'video', 'document', 'audio', 'sticker']).optional(),
  file_path: z.string().trim().optional().describe('File inside allowed outbound/staged directories'),
  mime_type: z.string().trim().optional(),
  file_name: z.string().trim().optional(),
  caption: z.string().optional(),
  ptt: z.boolean().optional().describe('Set true to send audio as Voice Note'),
  gif_playback: z.boolean().optional(),
  view_once: z.boolean().optional(),
  from_chat_jid: z.string().trim().optional(),
  to_chat_jid: z.string().trim().optional(),
  force_forward: z.boolean().optional(),
  provider_message_key: z.string().trim().optional(),
  provider_message_keys: z.array(z.string().trim()).optional(),
  emoji: z.string().optional(),
  name: z.string().optional().describe('Poll question'),
  values: z.array(z.string()).optional().describe('Poll options (2..12)'),
  selectable_count: z.number().int().min(1).max(12).optional(),
  presence: z.enum(['unavailable', 'available', 'composing', 'recording', 'paused']).optional(),
  operation: z.string().trim().optional().describe('Sub-operation for group_participants, group_invite, chat_modify, or block_contact'),
  participants: z.array(z.string().trim()).optional(),
  subject: z.string().optional(),
  description: z.string().optional(),
  setting: z.enum(['announcement', 'not_announcement', 'locked', 'unlocked']).optional(),
  invite_code: z.string().trim().optional(),
  mute_duration_minutes: z.number().int().min(1).max(525600).optional(),
  content_type: z.enum(['text', 'image', 'video']).optional(),
  background_color: z.string().optional(),
  font: z.number().int().optional(),
  status_jid_list: z.array(z.string().trim()).optional(),
  oldest_message_key: z.string().trim().optional(),
  count: z.number().int().min(1).max(100).optional(),
  response_format: z.enum(['markdown', 'json']).default('markdown'),
});

export function registerActionTools(server: McpServer, deps: ActionToolsDeps): void {
  server.registerTool(
    'waprib_prepare_action',
    {
      title: 'Prepare WhatsApp Action Draft',
      description:
        'Draft and validate a WhatsApp action WITHOUT executing it. Freezes resolved JIDs, quotes, and sandboxed file paths into a short-lived pending draft returning preview_text, action_id, and one-time confirmation_token. Always present preview_text to the owner before calling waprib_confirm_action.',
      inputSchema: PrepareToolInputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_prepare_action', args, async () => {
        const { response_format, ...rawPayload } = args;
        const cleanPayload: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawPayload)) {
          if (v !== undefined) cleanPayload[k] = v;
        }

        const draft = await deps.ipcClient.prepareAction(cleanPayload);
        const md = [
          `### Action Draft Ready (NOT SENT YET)`,
          `- **Action ID**: \`${draft.actionId}\``,
          `- **Type**: \`${draft.actionType}\` (risk=${draft.riskLevel})`,
          `- **Preview**: ${draft.previewText}`,
          `- **Expires At**: ${draft.expiresAt}`,
          `- **Confirmation Token**: \`${draft.confirmationToken}\``,
          `\nAsk the owner to confirm before calling \`waprib_confirm_action\`.`,
        ].join('\n');
        return formatToolResponse(response_format, md, { ...draft });
      })
  );

  server.registerTool(
    'waprib_confirm_action',
    {
      title: 'Execute Confirmed WhatsApp Action',
      description:
        'Execute a previously drafted WhatsApp action using its one-time action_id and confirmation_token. ONLY call this after the owner explicitly instructs and confirms the action preview.',
      inputSchema: z.strictObject({
        action_id: z.string().trim().min(1),
        confirmation_token: z.string().trim().min(1),
        response_format: z.enum(['markdown', 'json']).default('markdown'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_confirm_action', args, async () => {
        const res = await deps.ipcClient.confirmAction({
          actionId: args.action_id,
          confirmationToken: args.confirmation_token,
        });
        const md = [
          `### Action Executed`,
          `- **Action ID**: \`${res.actionId}\``,
          `- **Type**: \`${res.actionType}\``,
          `- **Summary**: ${res.summary}`,
        ].join('\n');
        return formatToolResponse(args.response_format, md, { ...res });
      })
  );

  server.registerTool(
    'waprib_cancel_action',
    {
      title: 'Cancel Pending Action Draft',
      description: 'Cancel a pending unconfirmed action draft by action_id.',
      inputSchema: z.strictObject({
        action_id: z.string().trim().min(1),
        response_format: z.enum(['markdown', 'json']).default('markdown'),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_cancel_action', args, async () => {
        const res = await deps.ipcClient.cancelAction(args.action_id);
        const md = res.cancelled
          ? `Cancelled pending action \`${args.action_id}\`.`
          : `Could not cancel \`${args.action_id}\`: ${res.reason ?? 'unknown'}`;
        return formatToolResponse(args.response_format, md, { actionId: args.action_id, ...res });
      })
  );

  server.registerTool(
    'waprib_list_pending_actions',
    {
      title: 'List Pending Action Drafts',
      description: 'List active unconfirmed action drafts waiting in the queue.',
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(50).default(20),
        response_format: z.enum(['markdown', 'json']).default('markdown'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_list_pending_actions', args, async () => {
        const items = await deps.ipcClient.listPendingActions(args.limit);
        const sanitized = items.map((i) => ({
          id: i.id,
          actionType: i.actionType,
          targetJid: i.targetJid,
          riskLevel: i.riskLevel,
          previewText: i.previewText,
          expiresAt: i.expiresAt,
          createdAt: i.createdAt,
        }));
        const md = [
          `### Pending Action Drafts (${sanitized.length})`,
          ...(sanitized.length
            ? sanitized.map(
                (p) => `- \`${p.id}\` [${p.riskLevel}] ${p.previewText} (expires ${p.expiresAt})`
              )
            : ['(none)']),
        ].join('\n');
        return formatToolResponse(args.response_format, md, {
          count: sanitized.length,
          items: sanitized,
        });
      })
  );
}
