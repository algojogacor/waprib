import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import {
  GathererEventHandler,
  type GathererHandlerStore,
  type StatusBufferSink,
} from '../src/gatherer/handler.js';
import type { WhatsAppNormalizer } from '../src/whatsapp/normalizer.js';
import type { NormalizedMessage, WhatsAppEventSource } from '../src/whatsapp/types.js';

function makeMockStore(): GathererHandlerStore {
  return {
    upsertContact: vi.fn(async () => {}),
    upsertLidPnMapping: vi.fn(async () => {}),
    upsertChat: vi.fn(async () => {}),
    upsertGroup: vi.fn(async () => {}),
    applyGroupParticipantDelta: vi.fn(async () => {}),
    saveMessage: vi.fn(async () => ({ inserted: true, messageId: 'm1', mediaAssetId: null })),
    saveHistoryBatch: vi.fn(async () => ({ messagesInserted: 0, mediaQueued: 0 })),
    applyMessageEdit: vi.fn(async () => true),
    applyMessageDelete: vi.fn(async () => true),
    upsertReaction: vi.fn(async () => {}),
    saveCallLog: vi.fn(async () => {}),
  };
}

function makeFakeMessage(id: string, source: 'LIVE' | 'HISTORY_SYNC'): NormalizedMessage {
  return {
    chat_jid: '628111@s.whatsapp.net',
    chat_type: 'DM',
    provider_message_key: id,
    sender_jid: '628111@s.whatsapp.net',
    sender_alt_jid: null,
    sender_push_name: 'Alice',
    is_from_me: false,
    source,
    message_type: 'TEXT',
    text_body: 'hi',
    caption: null,
    reply_to_key: null,
    quoted_sender_jid: null,
    quoted_text: null,
    is_view_once: false,
    is_ephemeral: false,
    is_edited: false,
    message_timestamp: '2026-11-30T00:00:00.000Z',
    received_at: '2026-11-30T00:00:01.000Z',
    media: null,
    raw_message_json: '{}',
  };
}

describe('GathererEventHandler', () => {
  it('in Live-Only mode preserves contacts/chats/LID mappings from history bootstrap while discarding historical messages', async () => {
    const source = new EventEmitter() as unknown as WhatsAppEventSource & EventEmitter;
    const store = makeMockStore();
    const statusBuffer: StatusBufferSink = { add: vi.fn() };

    const normalizer: WhatsAppNormalizer = {
      normalizeUpsert: vi.fn((raw, src) => {
        const obj = raw as { id: string; isStatus?: boolean };
        if (obj.isStatus) {
          return {
            kind: 'status',
            status: {
              provider_message_key: obj.id,
              author_jid: '628111@s.whatsapp.net',
              author_alt_jid: null,
              author_push_name: 'A',
              message_type: 'TEXT',
              text_body: 'story',
              caption: null,
              has_media: false,
              mime_type: null,
              message_timestamp: '2026-11-30T00:00:00.000Z',
              received_at: '2026-11-30T00:00:00.000Z',
              raw_message_json: '{}',
            },
          };
        }
        return { kind: 'message', message: makeFakeMessage(obj.id, src) };
      }),
      normalizeContact: vi.fn((c) => ({
        jid: (c as { id: string }).id,
        lid: null,
        phone_jid: null,
        saved_name: 'Saved',
        push_name: null,
        verified_name: null,
      })),
      normalizeChat: vi.fn((ch) => ({
        jid: (ch as { id: string }).id,
        chat_type: 'DM',
        name: 'Alice',
        description: null,
        unread_count: 0,
        is_archived: false,
        is_pinned: false,
        mute_end_time: null,
        ephemeral_expiration: null,
        last_message_at: null,
        raw_metadata_json: '{}',
      })),
      normalizeGroup: vi.fn(() => null),
      normalizeGroupParticipantUpdate: vi.fn(() => null),
      normalizeMessageUpdate: vi.fn(() => null),
      normalizeMessageDelete: vi.fn(() => []),
      normalizeReactionEvent: vi.fn(() => null),
      normalizeCallEvent: vi.fn(() => null),
    };

    const handler = new GathererEventHandler({
      source,
      normalizer,
      store,
      statusBuffer,
      limits: { maxMediaBytes: 15_000_000, maxVideoBytes: 25_000_000 },
      captureHistoryMessages: false,
      logLevel: 'silent',
    });
    handler.bind();

    source.emit('messaging-history.set', {
      chats: [{ id: '628111@s.whatsapp.net' }],
      contacts: [{ id: '628111@s.whatsapp.net' }],
      lidPnMappings: [{ lid: '111@lid', pn: '628111@s.whatsapp.net' }],
      messages: [{ id: 'OLD-MSG-1' }],
      syncType: 0,
    });

    source.emit('messages.upsert', {
      type: 'notify',
      messages: [{ id: 'LIVE-1' }, { id: 'STATUS-1', isStatus: true }],
    });

    await handler.flush();

    expect(store.saveHistoryBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        lidPnMappings: [{ lid: '111@lid', pn: '628111@s.whatsapp.net' }],
        messages: [],
      }),
      expect.any(Object)
    );
    expect(store.saveMessage).toHaveBeenCalledTimes(1);
    expect(statusBuffer.add).toHaveBeenCalledTimes(1);
  });

  it('persists chunked HISTORY_SYNC messages when captureHistoryMessages=true', async () => {
    const source = new EventEmitter() as unknown as WhatsAppEventSource & EventEmitter;
    const store = makeMockStore();
    const normalizer: WhatsAppNormalizer = {
      normalizeUpsert: vi.fn((raw, src) => ({
        kind: 'message',
        message: makeFakeMessage((raw as { id: string }).id, src),
      })),
      normalizeContact: vi.fn(() => null),
      normalizeChat: vi.fn(() => null),
      normalizeGroup: vi.fn(() => null),
      normalizeGroupParticipantUpdate: vi.fn(() => null),
      normalizeMessageUpdate: vi.fn(() => null),
      normalizeMessageDelete: vi.fn(() => []),
      normalizeReactionEvent: vi.fn(() => null),
      normalizeCallEvent: vi.fn(() => null),
    };

    const handler = new GathererEventHandler({
      source,
      normalizer,
      store,
      statusBuffer: { add: vi.fn() },
      limits: { maxMediaBytes: 15_000_000, maxVideoBytes: 25_000_000 },
      captureHistoryMessages: true,
      historyChunkSize: 2,
      logLevel: 'silent',
    });
    handler.bind();

    source.emit('messaging-history.set', {
      chats: [],
      contacts: [],
      messages: [{ id: 'H1' }, { id: 'H2' }, { id: 'H3' }],
      syncType: 2,
    });

    await handler.flush();
    expect(store.saveHistoryBatch).toHaveBeenCalledTimes(2);
  });
});
