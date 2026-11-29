import { type CallToolResult, type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ActionAuditStore } from '../../actions/audit-store.js';
import type { GathererStore } from '../../gatherer/store.js';
import type { ReadRepository } from '../../gatherer/read-repository.js';
import type { DaemonIpcPort } from '../../ipc/protocol.js';
import { formatToolResponse, runWithToolAudit } from '../audit-helper.js';
import type { MediaStageService } from '../media-stage.js';

export interface ReadToolsDeps {
  readRepo: ReadRepository;
  gathererStore: Pick<GathererStore, 'getStats'>;
  ipcClient: DaemonIpcPort;
  mediaStage: MediaStageService;
  auditStore: Pick<ActionAuditStore, 'recordToolAudit'>;
  syncCaptureHistory: boolean;
  mcpMode: string;
}

const ResponseFormatSchema = z
  .enum(['markdown', 'json'])
  .default('markdown')
  .describe("'markdown' for readable context, 'json' for structured JSON output");

export function registerReadTools(server: McpServer, deps: ReadToolsDeps): void {
  server.registerTool(
    'waprib_get_status_overview',
    {
      title: 'Get Status Overview',
      description:
        'Check waprib gatherer health, live daemon WhatsApp connection state, SQLite archive counts, media queue status, and active MCP mode.',
      inputSchema: z.strictObject({
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_get_status_overview', args, async () => {
        const stats = await deps.gathererStore.getStats();
        let daemon: Awaited<ReturnType<DaemonIpcPort['getHealth']>> | { unavailable: string };
        try {
          daemon = await deps.ipcClient.getHealth();
        } catch (err) {
          daemon = { unavailable: err instanceof Error ? err.message : String(err) };
        }

        const data = {
          daemon,
          syncMode: deps.syncCaptureHistory ? 'HISTORY_SYNC' : 'LIVE_ONLY',
          mcpMode: deps.mcpMode,
          stats,
        };
        const md = [
          '### waprib Status Overview',
          `- **Daemon IPC**: ${'unavailable' in daemon ? `UNAVAILABLE (${daemon.unavailable})` : `${daemon.connectionStatus} (PID ${daemon.pid}, mode=${daemon.mcpMode})`}`,
          `- **Sync Mode**: ${data.syncMode}`,
          `- **Queue Mode**: ${stats.accelerateUntil ? `ACCELERATED until ${stats.accelerateUntil}` : 'NORMAL'}`,
          `- **Archive Counts**: ${stats.contacts} contacts, ${stats.chats} chats, ${stats.messages} messages, ${stats.reactions} reactions, ${stats.calls} calls`,
          `- **Media Queue**: ${JSON.stringify(stats.mediaByStatus)}`,
        ].join('\n');
        return formatToolResponse(args.response_format, md, data);
      })
  );

  server.registerTool(
    'waprib_resolve_contact',
    {
      title: 'Resolve Contact or Group Name',
      description:
        'Resolve a saved contact name, nickname, group subject, Indonesian 08xx/628xx phone number, or @lid to canonical WhatsApp JIDs. Always call this when user refers to someone by name instead of JID.',
      inputSchema: z.strictObject({
        query: z.string().trim().min(1).max(120).describe('Saved name, group name, phone number, or JID/LID'),
        chat_type: z.enum(['DM', 'GROUP', 'OTHER']).optional().describe('Optional filter by DM or GROUP'),
        limit: z.number().int().min(1).max(50).default(10).describe('Maximum candidates to return'),
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_resolve_contact', args, async () => {
        const candidates = await deps.readRepo.resolveContact({
          query: args.query,
          chatType: args.chat_type,
          limit: args.limit,
        });
        const md =
          candidates.length === 0
            ? `No contact or chat matched "${args.query}". Try a shorter keyword or phone digits, or check WhatsApp number registration with waprib_check_whatsapp_number.`
            : [
                `### Contact Matches for "${args.query}" (${candidates.length})`,
                ...candidates.map(
                  (c, idx) =>
                    `${idx + 1}. **${c.displayName}** — \`${c.jid}\` (${c.chatType}, match=${c.matchReason}${c.lid ? `, lid=${c.lid}` : ''})`
                ),
              ].join('\n');
        return formatToolResponse(args.response_format, md, {
          query: args.query,
          count: candidates.length,
          candidates,
        });
      })
  );

  server.registerTool(
    'waprib_list_chats',
    {
      title: 'List Chats',
      description:
        'List archived WhatsApp DM and Group chats sorted by pinned state and latest activity, with human-resolved display names and last message previews.',
      inputSchema: z.strictObject({
        chat_type: z.enum(['DM', 'GROUP', 'OTHER']).optional(),
        include_archived: z.boolean().default(false),
        search: z.string().trim().max(120).optional().describe('Optional filter by chat name or JID'),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_list_chats', args, async () => {
        const page = await deps.readRepo.listChats({
          chatType: args.chat_type,
          includeArchived: args.include_archived,
          search: args.search,
          limit: args.limit,
          offset: args.offset,
        });
        const lines = page.items.map((c) => {
          const flags = [
            c.isPinned ? 'PINNED' : '',
            c.isArchived ? 'ARCHIVED' : '',
            c.unreadCount > 0 ? `unread:${c.unreadCount}` : '',
          ]
            .filter(Boolean)
            .join(', ');
          const preview = c.lastMessagePreview
            ? ` — "${c.lastMessagePreview}"`
            : c.lastMessageType
              ? ` — [${c.lastMessageType}]`
              : '';
          return `- **${c.displayName}** (\`${c.jid}\`, ${c.chatType}${flags ? `, ${flags}` : ''}) @ ${c.lastMessageAt ?? 'unknown'}${preview}`;
        });
        const md = [
          `### Chats (${page.offset + 1}..${page.offset + page.count} of ${page.total})`,
          ...(lines.length ? lines : ['(no matching chats)']),
          ...(page.hasMore ? [`\nNext page: offset=${page.nextOffset}`] : []),
        ].join('\n');
        return formatToolResponse(args.response_format, md, { ...page });
      })
  );

  server.registerTool(
    'waprib_read_messages',
    {
      title: 'Read Chat Messages',
      description:
        'Read conversation messages in chronological order with resolved sender names, reply/quote chains, edit/delete markers, reactions, media metadata (asset_id), and message keys. Accepts chat_jid OR contact_query (errors cleanly if contact_query is ambiguous).',
      inputSchema: z.strictObject({
        chat_jid: z.string().trim().min(4).optional().describe('Exact DM/Group JID'),
        contact_query: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe('Saved contact/group name when chat_jid is unknown'),
        limit: z.number().int().min(1).max(100).default(25),
        offset: z.number().int().min(0).default(0),
        after_iso: z.string().trim().optional(),
        before_iso: z.string().trim().optional(),
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_read_messages', args, async () => {
        let targetJid = args.chat_jid;
        if (!targetJid) {
          if (!args.contact_query) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Provide either chat_jid or contact_query. Use waprib_list_chats or waprib_resolve_contact first.',
                },
              ],
            };
          }
          const matches = await deps.readRepo.resolveContact({ query: args.contact_query, limit: 5 });
          if (matches.length === 0) {
            return {
              isError: true,
              content: [{ type: 'text', text: `No chat/contact matched "${args.contact_query}".` }],
            };
          }
          const top = matches[0]!;
          const second = matches[1];
          const isUnambiguousExact =
            matches.length === 1 ||
            ((top.matchReason === 'exact_saved_name' ||
              top.matchReason === 'exact_chat_name' ||
              top.matchReason === 'exact_identifier') &&
              (!second || second.score < top.score));
          if (!isUnambiguousExact) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Ambiguous contact_query "${args.contact_query}". Pick one chat_jid explicitly:\n${matches.map((m) => `- ${m.displayName}: ${m.jid}`).join('\n')}`,
                },
              ],
            };
          }
          targetJid = top.jid;
        }

        const thread = await deps.readRepo.readMessages({
          chatJid: targetJid,
          limit: args.limit,
          offset: args.offset,
          afterIso: args.after_iso,
          beforeIso: args.before_iso,
        });

        const lines = thread.items.map((m) => {
          const dir = m.isFromMe ? 'ME' : m.senderName;
          const flags = [
            m.isEdited ? 'EDITED' : '',
            m.isDeleted ? 'DELETED' : '',
            m.isViewOnce ? 'VIEW_ONCE' : '',
          ]
            .filter(Boolean)
            .join(',');
          const quotePart = m.replyToKey
            ? `\n  > Reply to ${m.quotedSenderName ?? 'msg'} (${m.replyToKey}): ${m.quotedText ?? '(media/no text)'}`
            : '';
          const body = m.textBody ?? m.caption ?? `[${m.messageType}]`;
          const mediaPart = m.media
            ? `\n  [Media: asset_id=\`${m.media.assetId}\`, type=${m.media.mediaType}, mime=${m.media.mimeType}, name=${m.media.originalFilename ?? 'unnamed'}, status=${m.media.downloadStatus}, bytes=${m.media.actualByteSize ?? m.media.declaredByteSize ?? '?'}]`
            : '';
          const reactPart =
            m.reactions.length > 0
              ? `\n  [Reactions: ${m.reactions.map((r) => `${r.emoji}x${r.count} (${r.reactors.join(', ')})`).join(', ')}]`
              : '';
          return `- [${m.messageTimestamp}] **${dir}** (key=\`${m.providerMessageKey}\`${flags ? `, ${flags}` : ''}): ${body}${quotePart}${mediaPart}${reactPart}`;
        });

        const md = [
          `### Thread: ${thread.chatName ?? targetJid} (\`${targetJid}\`) — ${thread.count} of ${thread.total}`,
          ...(lines.length ? lines : ['(no messages in this range)']),
          ...(thread.hasMore ? [`\nOlder messages available at offset=${thread.nextOffset}`] : []),
        ].join('\n');

        return formatToolResponse(args.response_format, md, {
          chatJid: targetJid,
          ...thread,
        });
      })
  );

  server.registerTool(
    'waprib_search_messages',
    {
      title: 'Search Messages',
      description:
        'Search archived text, captions, and media filenames across all chats or inside a specific chat_jid.',
      inputSchema: z.strictObject({
        query: z.string().trim().min(1).max(200).optional(),
        chat_jid: z.string().trim().optional(),
        media_type: z.enum(['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER']).optional(),
        after_iso: z.string().trim().optional(),
        before_iso: z.string().trim().optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_search_messages', args, async () => {
        const res = await deps.readRepo.searchMessages({
          query: args.query,
          chatJid: args.chat_jid,
          mediaType: args.media_type,
          afterIso: args.after_iso,
          beforeIso: args.before_iso,
          limit: args.limit,
          offset: args.offset,
        });
        const md = [
          `### Search Results (${res.count} of ${res.total})`,
          ...(res.items.length
            ? res.items.map(
                (m) =>
                  `- [${m.messageTimestamp}] (${m.chatName} \`${m.chatJid}\`) **${m.isFromMe ? 'ME' : m.senderName}** (key=\`${m.providerMessageKey}\`): ${m.textBody ?? m.caption ?? `[${m.messageType}]`}${m.media ? ` [asset_id=\`${m.media.assetId}\`]` : ''}`
              )
            : ['(no matches)']),
        ].join('\n');
        return formatToolResponse(args.response_format, md, { ...res });
      })
  );

  server.registerTool(
    'waprib_stage_media',
    {
      title: 'Stage or View Raw Media',
      description:
        'Retrieve a raw downloaded media file without text/OCR/STT extraction (serialized with max-1 concurrency to protect VM RAM). Files <= 3 MB return inline ImageContent (visual) or EmbeddedResource blob; files > 3 MB copy to data/staged/ and return remote path, SHA-256, and scp command.',
      inputSchema: z.strictObject({
        asset_id: z.string().trim().min(1).optional().describe('media_assets.id from waprib_read_messages'),
        chat_jid: z.string().trim().optional(),
        provider_message_key: z.string().trim().optional(),
        staged_status_path: z
          .string()
          .trim()
          .optional()
          .describe('Optional path inside data/staged/status returned by download_status_media'),
        delivery_mode: z.enum(['auto', 'stage_only']).default('auto'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_stage_media', args, async () => {
        const staged = await deps.mediaStage.stageMedia({
          assetId: args.asset_id,
          chatJid: args.chat_jid,
          providerMessageKey: args.provider_message_key,
          stagedStatusPath: args.staged_status_path,
          deliveryMode: args.delivery_mode,
        });

        const summaryText = [
          `Asset: \`${staged.assetId}\` (${staged.mediaType}, ${staged.mimeType})`,
          `Filename: ${staged.originalFilename ?? 'unnamed'}`,
          `Size: ${staged.byteSize} bytes`,
          `SHA-256: \`${staged.sha256}\``,
          `Delivery: \`${staged.delivery}\``,
          ...(staged.stagedPath ? [`Staged Path (forfh): \`${staged.stagedPath}\``] : []),
          ...(staged.scpCommand ? [`Copy to local: \`${staged.scpCommand}\``] : []),
        ].join('\n');

        const result: CallToolResult = { content: [{ type: 'text', text: summaryText }] };
        if (staged.delivery === 'inline_image' && staged.inlineBase64) {
          result.content.unshift({
            type: 'image',
            data: staged.inlineBase64,
            mimeType: staged.mimeType,
          });
        } else if (staged.delivery === 'inline_resource' && staged.inlineBase64 && staged.resourceUri) {
          result.content.unshift({
            type: 'resource',
            resource: {
              uri: staged.resourceUri,
              mimeType: staged.mimeType,
              blob: staged.inlineBase64,
            },
          });
        }
        return result;
      })
  );

  server.registerTool(
    'waprib_list_statuses',
    {
      title: 'List Ephemeral WhatsApp Statuses',
      description:
        'List recent WhatsApp status/story updates currently buffered in daemon RAM (24h TTL). To view status media, prepare+confirm download_status_media then call waprib_stage_media.',
      inputSchema: z.strictObject({
        author_jid: z.string().trim().optional(),
        limit: z.number().int().min(1).max(100).default(25),
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_list_statuses', args, async () => {
        const items = await deps.ipcClient.listStatuses({
          authorJid: args.author_jid,
          limit: args.limit,
        });
        const md = [
          `### Buffered Statuses (${items.length})`,
          ...(items.length
            ? items.map(
                (s) =>
                  `- [${s.message_timestamp}] **${s.author_push_name ?? s.author_jid}** (\`${s.author_jid}\`, key=\`${s.provider_message_key}\`, ${s.message_type}${s.has_media ? `, media=${s.mime_type}` : ''}): ${s.text_body ?? s.caption ?? '(media only)'}`
              )
            : ['(status buffer is empty)']),
        ].join('\n');
        return formatToolResponse(args.response_format, md, { count: items.length, items });
      })
  );

  server.registerTool(
    'waprib_get_group_info',
    {
      title: 'Get Group Metadata & Participants',
      description:
        'Inspect group subject, description, roles, and resolved participant names from SQLite archive, or set refresh_from_wa=true to query live WhatsApp groupMetadata via daemon.',
      inputSchema: z.strictObject({
        group_jid: z.string().trim().min(6).refine((v) => v.endsWith('@g.us')),
        refresh_from_wa: z.boolean().default(false),
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_get_group_info', args, async () => {
        if (args.refresh_from_wa) {
          const live = await deps.ipcClient.getLiveGroupMetadata(args.group_jid);
          const md = [
            `### Live Group: ${live.subject} (\`${live.groupJid}\`)`,
            `- Announce only: ${live.announceOnly}, Locked settings: ${live.lockedSettings}`,
            `- Participants: ${live.participants.length}`,
            ...live.participants.map(
              (p) => `  - \`${p.participant_jid}\` (${p.role}${p.participant_alt_jid ? `, pn=${p.participant_alt_jid}` : ''})`
            ),
          ].join('\n');
          return formatToolResponse(args.response_format, md, { source: 'live', group: live });
        }

        const stored = await deps.readRepo.getGroupInfo(args.group_jid);
        if (!stored) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Group ${args.group_jid} not found in SQLite archive. Retry with refresh_from_wa=true.`,
              },
            ],
          };
        }
        const md = [
          `### Group: ${stored.subject ?? stored.groupJid} (\`${stored.groupJid}\`)`,
          ...(stored.description ? [`- Description: ${stored.description}`] : []),
          `- Participants (${stored.participants.length}):`,
          ...stored.participants.map(
            (p) => `  - **${p.displayName}** (\`${p.participantJid}\`, ${p.role})`
          ),
        ].join('\n');
        return formatToolResponse(args.response_format, md, { source: 'archive', group: stored });
      })
  );

  server.registerTool(
    'waprib_check_whatsapp_number',
    {
      title: 'Check WhatsApp Registration',
      description:
        'Check whether one or more phone numbers are registered on WhatsApp via live daemon USync query.',
      inputSchema: z.strictObject({
        phone_numbers: z.array(z.string().trim().min(6)).min(1).max(20),
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_check_whatsapp_number', args, async () => {
        const results = await deps.ipcClient.checkWhatsAppNumbers(args.phone_numbers);
        const md = [
          '### WhatsApp Number Check',
          ...results.map(
            (r) => `- ${r.input}: exists=${r.exists}${r.jid ? ` -> \`${r.jid}\`` : ''}${r.lid ? ` (lid=\`${r.lid}\`)` : ''}`
          ),
        ].join('\n');
        return formatToolResponse(args.response_format, md, { results });
      })
  );

  server.registerTool(
    'waprib_get_profile_info',
    {
      title: 'Get Contact Bio & Profile Photo',
      description:
        'Fetch live WhatsApp bio/about text and profile picture URL for a contact or group JID.',
      inputSchema: z.strictObject({
        jid: z.string().trim().min(5),
        picture_type: z.enum(['preview', 'image']).default('preview'),
        response_format: ResponseFormatSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      runWithToolAudit(deps.auditStore, 'waprib_get_profile_info', args, async () => {
        const profile = await deps.ipcClient.getProfileInfo({
          jid: args.jid,
          pictureType: args.picture_type,
        });
        const md = [
          `### Profile: \`${profile.jid}\``,
          `- Bio: ${profile.bioStatus ?? '(hidden or unset)'}${profile.bioSetAt ? ` (setAt ${profile.bioSetAt})` : ''}`,
          `- Profile Picture URL: ${profile.profilePictureUrl ?? '(none or restricted)'}`,
        ].join('\n');
        return formatToolResponse(args.response_format, md, { ...profile });
      })
  );
}
