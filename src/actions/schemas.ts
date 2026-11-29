import { z } from 'zod';

const waJidSchema = z
  .string()
  .trim()
  .min(5)
  .refine(
    (v) =>
      v.endsWith('@s.whatsapp.net') ||
      v.endsWith('@g.us') ||
      v.endsWith('@lid') ||
      v === 'status@broadcast',
    { message: 'Expected valid WhatsApp JID (@s.whatsapp.net, @g.us, or @lid)' }
  );

const waChatJidSchema = z
  .string()
  .trim()
  .min(5)
  .refine((v) => v.endsWith('@s.whatsapp.net') || v.endsWith('@g.us') || v.endsWith('@lid'), {
    message: 'Expected DM or Group JID (@s.whatsapp.net, @g.us, or @lid)',
  });

const waGroupJidSchema = z
  .string()
  .trim()
  .min(6)
  .refine((v) => v.endsWith('@g.us'), { message: 'Expected group JID ending with @g.us' });

const typingDelaySchema = z.number().int().min(0).max(5000).optional();

export const PrepareActionInputSchema = z.discriminatedUnion('action_type', [
  z.strictObject({
    action_type: z.literal('send_text'),
    chat_jid: waChatJidSchema,
    text: z.string().trim().min(1).max(65536),
    mentions: z.array(waJidSchema).max(100).optional(),
    quoted_message_key: z.string().trim().min(1).optional(),
    mark_read_message_keys: z.array(z.string().trim().min(1)).max(20).optional(),
    typing_delay_ms: typingDelaySchema,
  }),
  z.strictObject({
    action_type: z.literal('send_media'),
    chat_jid: waChatJidSchema,
    media_kind: z.enum(['image', 'video', 'document', 'audio', 'sticker']),
    file_path: z.string().trim().min(1),
    mime_type: z.string().trim().min(3).max(128),
    file_name: z.string().trim().min(1).max(255).optional(),
    caption: z.string().max(4096).optional(),
    ptt: z.boolean().optional(),
    gif_playback: z.boolean().optional(),
    view_once: z.boolean().optional(),
    mentions: z.array(waJidSchema).max(100).optional(),
    quoted_message_key: z.string().trim().min(1).optional(),
    mark_read_message_keys: z.array(z.string().trim().min(1)).max(20).optional(),
    typing_delay_ms: typingDelaySchema,
  }),
  z.strictObject({
    action_type: z.literal('forward_message'),
    from_chat_jid: waChatJidSchema,
    provider_message_key: z.string().trim().min(1),
    to_chat_jid: waChatJidSchema,
    force_forward: z.boolean().optional(),
  }),
  z.strictObject({
    action_type: z.literal('edit_message'),
    chat_jid: waChatJidSchema,
    provider_message_key: z.string().trim().min(1),
    new_text: z.string().trim().min(1).max(65536),
  }),
  z.strictObject({
    action_type: z.literal('delete_message'),
    chat_jid: waChatJidSchema,
    provider_message_key: z.string().trim().min(1),
  }),
  z.strictObject({
    action_type: z.literal('send_reaction'),
    chat_jid: waChatJidSchema,
    provider_message_key: z.string().trim().min(1),
    emoji: z.string().max(16),
  }),
  z.strictObject({
    action_type: z.literal('send_poll'),
    chat_jid: waChatJidSchema,
    name: z.string().trim().min(1).max(255),
    values: z.array(z.string().trim().min(1).max(100)).min(2).max(12),
    selectable_count: z.number().int().min(1).max(12).default(1),
  }),
  z.strictObject({
    action_type: z.literal('mark_read'),
    chat_jid: waChatJidSchema,
    provider_message_keys: z.array(z.string().trim().min(1)).min(1).max(50),
  }),
  z.strictObject({
    action_type: z.literal('send_presence'),
    chat_jid: waChatJidSchema,
    presence: z.enum(['unavailable', 'available', 'composing', 'recording', 'paused']),
  }),
  z.strictObject({
    action_type: z.literal('group_participants'),
    group_jid: waGroupJidSchema,
    operation: z.enum(['add', 'remove', 'promote', 'demote']),
    participants: z.array(waJidSchema).min(1).max(50),
  }),
  z.strictObject({
    action_type: z.literal('group_update_subject'),
    group_jid: waGroupJidSchema,
    subject: z.string().trim().min(1).max(100),
  }),
  z.strictObject({
    action_type: z.literal('group_update_description'),
    group_jid: waGroupJidSchema,
    description: z.string().max(2048).optional(),
  }),
  z.strictObject({
    action_type: z.literal('group_update_setting'),
    group_jid: waGroupJidSchema,
    setting: z.enum(['announcement', 'not_announcement', 'locked', 'unlocked']),
  }),
  z.strictObject({
    action_type: z.literal('group_invite'),
    operation: z.enum(['get_code', 'revoke_code', 'accept_invite']),
    group_jid: waGroupJidSchema.optional(),
    invite_code: z.string().trim().min(6).optional(),
  }),
  z.strictObject({
    action_type: z.literal('group_leave'),
    group_jid: waGroupJidSchema,
  }),
  z.strictObject({
    action_type: z.literal('chat_modify'),
    chat_jid: waChatJidSchema,
    operation: z.enum(['archive', 'unarchive', 'pin', 'unpin', 'mute', 'unmute']),
    mute_duration_minutes: z.number().int().min(1).max(525600).optional(),
  }),
  z.strictObject({
    action_type: z.literal('block_contact'),
    jid: waChatJidSchema,
    operation: z.enum(['block', 'unblock']),
  }),
  z.strictObject({
    action_type: z.literal('post_status'),
    content_type: z.enum(['text', 'image', 'video']),
    text: z.string().max(700).optional(),
    file_path: z.string().trim().min(1).optional(),
    mime_type: z.string().trim().min(3).max(128).optional(),
    caption: z.string().max(700).optional(),
    background_color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
    font: z.number().int().min(0).max(10).optional(),
    status_jid_list: z.array(waJidSchema).min(1).max(500),
  }),
  z.strictObject({
    action_type: z.literal('download_status_media'),
    author_jid: waChatJidSchema,
    provider_message_key: z.string().trim().min(1),
  }),
  z.strictObject({
    action_type: z.literal('fetch_message_history'),
    chat_jid: waChatJidSchema,
    oldest_message_key: z.string().trim().min(1),
    count: z.number().int().min(1).max(100).default(25),
  }),
]);

export type PrepareActionInput = z.infer<typeof PrepareActionInputSchema>;
