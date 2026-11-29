import { pino, type LevelWithSilent, type Logger } from 'pino';
import type { WhatsAppNormalizer } from '../whatsapp/normalizer.js';
import type {
  MessageSourceMode,
  NormalizedCallEvent,
  NormalizedChat,
  NormalizedContact,
  NormalizedGroup,
  NormalizedGroupParticipantDelta,
  NormalizedMessage,
  NormalizedMessageDelete,
  NormalizedMessageEdit,
  NormalizedReaction,
  NormalizedStatusUpdate,
  WhatsAppEventSource,
} from '../whatsapp/types.js';
import type { SaveMessageLimits, SaveMessageResult } from './store.js';

export interface GathererHandlerStore {
  upsertContact(contact: NormalizedContact): Promise<void>;
  upsertLidPnMapping(mapping: { lid: string; pn: string }): Promise<void>;
  upsertChat(chat: NormalizedChat): Promise<void>;
  upsertGroup(group: NormalizedGroup): Promise<void>;
  applyGroupParticipantDelta(delta: NormalizedGroupParticipantDelta): Promise<void>;
  saveMessage(message: NormalizedMessage, limits: SaveMessageLimits): Promise<SaveMessageResult>;
  saveHistoryBatch(
    batch: {
      lidPnMappings: Array<{ lid: string; pn: string }>;
      contacts: NormalizedContact[];
      chats: NormalizedChat[];
      messages: NormalizedMessage[];
    },
    limits: SaveMessageLimits
  ): Promise<{ messagesInserted: number; mediaQueued: number }>;
  applyMessageEdit(edit: NormalizedMessageEdit): Promise<boolean>;
  applyMessageDelete(del: NormalizedMessageDelete): Promise<boolean>;
  upsertReaction(reaction: NormalizedReaction): Promise<void>;
  saveCallLog(call: NormalizedCallEvent): Promise<void>;
}

export interface StatusBufferSink {
  add(status: NormalizedStatusUpdate): void;
}

export interface GathererHandlerDeps {
  source: WhatsAppEventSource;
  normalizer: WhatsAppNormalizer;
  store: GathererHandlerStore;
  statusBuffer: StatusBufferSink;
  limits: SaveMessageLimits;
  captureHistoryMessages: boolean;
  historyChunkSize?: number;
  logLevel?: LevelWithSilent;
}

/**
 * Binds passive WhatsApp event streams to SQLite store & ephemeral status buffer.
 * Contains zero Baileys socket/proto imports and zero outbound send logic.
 */
export class GathererEventHandler {
  private readonly logger: Logger;
  private readonly chunkSize: number;
  private writeChain: Promise<void> = Promise.resolve();
  private bound = false;

  constructor(private readonly deps: GathererHandlerDeps) {
    this.logger = pino({ level: deps.logLevel ?? 'info', base: { mod: 'gatherer-handler' } });
    this.chunkSize = deps.historyChunkSize ?? 200;
  }

  public bind(): void {
    if (this.bound) return;
    this.bound = true;

    const { source } = this.deps;

    source.on('messages.upsert', (payload) => {
      this.enqueue('messages.upsert', () => this.handleMessagesUpsert(payload.messages));
    });

    source.on('messages.update', (updates) => {
      this.enqueue('messages.update', () => this.handleMessagesUpdate(updates));
    });

    source.on('messages.delete', (deletion) => {
      this.enqueue('messages.delete', () => this.handleMessagesDelete(deletion));
    });

    source.on('messages.reaction', (reactions) => {
      this.enqueue('messages.reaction', () => this.handleMessagesReaction(reactions));
    });

    source.on('messaging-history.set', (history) => {
      this.enqueue('messaging-history.set', () => this.handleHistorySync(history));
    });

    source.on('contacts.upsert', (contacts) => {
      this.enqueue('contacts.upsert', () => this.handleContacts(contacts));
    });

    source.on('contacts.update', (contacts) => {
      this.enqueue('contacts.update', () => this.handleContacts(contacts));
    });

    source.on('lid-mapping.update', (mapping) => {
      this.enqueue('lid-mapping.update', async () => {
        if (mapping?.lid && mapping?.pn) {
          await this.deps.store.upsertLidPnMapping(mapping);
        }
      });
    });

    source.on('chats.upsert', (chats) => {
      this.enqueue('chats.upsert', () => this.handleChats(chats));
    });

    source.on('chats.update', (chats) => {
      this.enqueue('chats.update', () => this.handleChats(chats));
    });

    source.on('groups.upsert', (groups) => {
      this.enqueue('groups.upsert', () => this.handleGroups(groups));
    });

    source.on('groups.update', (groups) => {
      this.enqueue('groups.update', () => this.handleGroups(groups));
    });

    source.on('group-participants.update', (update) => {
      this.enqueue('group-participants.update', async () => {
        const delta = this.deps.normalizer.normalizeGroupParticipantUpdate(update);
        if (delta) {
          await this.deps.store.applyGroupParticipantDelta(delta);
        }
      });
    });

    source.on('call', (calls) => {
      this.enqueue('call', () => this.handleCalls(calls));
    });
  }

  /**
   * Waits for all currently queued write tasks to settle (useful in shutdown & tests).
   */
  public async flush(): Promise<void> {
    await this.writeChain;
  }

  private enqueue(label: string, fn: () => Promise<void>): void {
    this.writeChain = this.writeChain
      .then(fn)
      .catch((err) => {
        this.logger.error({ err, event: label }, 'Error handling passive WhatsApp event');
      });
  }

  private async processNormalizedUpsert(rawMsg: unknown, source: MessageSourceMode): Promise<void> {
    const item = this.deps.normalizer.normalizeUpsert(rawMsg, source);
    if (!item) return;

    if (item.kind === 'status') {
      this.deps.statusBuffer.add(item.status);
      return;
    }
    if (item.kind === 'message') {
      await this.deps.store.saveMessage(item.message, this.deps.limits);
      return;
    }
    if (item.kind === 'edit') {
      await this.deps.store.applyMessageEdit(item.edit);
      return;
    }
    if (item.kind === 'delete') {
      await this.deps.store.applyMessageDelete(item.delete);
      return;
    }
    if (item.kind === 'reaction') {
      await this.deps.store.upsertReaction(item.reaction);
    }
  }

  private async handleMessagesUpsert(messages: unknown[]): Promise<void> {
    for (const rawMsg of messages) {
      try {
        await this.processNormalizedUpsert(rawMsg, 'LIVE');
      } catch (err) {
        this.logger.warn({ err }, 'Failed processing single message upsert');
      }
    }
  }

  private async handleMessagesUpdate(updates: unknown[]): Promise<void> {
    for (const upd of updates) {
      const edit = this.deps.normalizer.normalizeMessageUpdate(upd);
      if (edit) {
        await this.deps.store.applyMessageEdit(edit);
      }
    }
  }

  private async handleMessagesDelete(deletion: unknown): Promise<void> {
    const deletes = this.deps.normalizer.normalizeMessageDelete(deletion);
    for (const del of deletes) {
      await this.deps.store.applyMessageDelete(del);
    }
  }

  private async handleMessagesReaction(reactions: unknown[]): Promise<void> {
    for (const r of reactions) {
      const normalized = this.deps.normalizer.normalizeReactionEvent(r);
      if (normalized) {
        await this.deps.store.upsertReaction(normalized);
      }
    }
  }

  private async handleContacts(contacts: unknown[]): Promise<void> {
    for (const c of contacts) {
      const normalized = this.deps.normalizer.normalizeContact(c);
      if (normalized) {
        await this.deps.store.upsertContact(normalized);
      }
    }
  }

  private async handleChats(chats: unknown[]): Promise<void> {
    for (const ch of chats) {
      const normalized = this.deps.normalizer.normalizeChat(ch);
      if (normalized) {
        await this.deps.store.upsertChat(normalized);
      }
    }
  }

  private async handleGroups(groups: unknown[]): Promise<void> {
    for (const g of groups) {
      const normalized = this.deps.normalizer.normalizeGroup(g);
      if (normalized) {
        await this.deps.store.upsertGroup(normalized);
      }
    }
  }

  private async handleCalls(calls: unknown[]): Promise<void> {
    for (const c of calls) {
      const normalized = this.deps.normalizer.normalizeCallEvent(c);
      if (normalized) {
        await this.deps.store.saveCallLog(normalized);
      }
    }
  }

  private async handleHistorySync(history: {
    chats: unknown[];
    contacts: unknown[];
    messages: unknown[];
    lidPnMappings?: Array<{ lid: string; pn: string }>;
    syncType?: number | null;
  }): Promise<void> {
    const contacts = (history.contacts || [])
      .map((c) => this.deps.normalizer.normalizeContact(c))
      .filter((c): c is NormalizedContact => c !== null);

    const chats = (history.chats || [])
      .map((ch) => this.deps.normalizer.normalizeChat(ch))
      .filter((ch): ch is NormalizedChat => ch !== null);

    const lidPnMappings = (history.lidPnMappings || []).filter((m) => Boolean(m?.lid && m?.pn));

    if (!this.deps.captureHistoryMessages) {
      // Live-Only mode: persist contacts, chats, and LID mappings; discard historical messages
      await this.deps.store.saveHistoryBatch(
        { lidPnMappings, contacts, chats, messages: [] },
        this.deps.limits
      );
      this.logger.info(
        {
          syncType: history.syncType ?? null,
          contacts: contacts.length,
          chats: chats.length,
          lidPnMappings: lidPnMappings.length,
          skippedHistoryMessages: history.messages?.length ?? 0,
        },
        'Processed Live-Only bootstrap metadata (historical messages skipped)'
      );
      return;
    }

    // History sync capture enabled: chunk messages to bound memory & transaction size
    const rawMsgs = history.messages || [];
    const normalizedMessages: NormalizedMessage[] = [];
    for (const m of rawMsgs) {
      const item = this.deps.normalizer.normalizeUpsert(m, 'HISTORY_SYNC');
      if (!item) continue;
      if (item.kind === 'message') {
        normalizedMessages.push(item.message);
      } else if (item.kind === 'status') {
        this.deps.statusBuffer.add(item.status);
      }
    }

    if (normalizedMessages.length === 0) {
      await this.deps.store.saveHistoryBatch(
        { lidPnMappings, contacts, chats, messages: [] },
        this.deps.limits
      );
      return;
    }

    let totalInserted = 0;
    let totalQueued = 0;
    for (let i = 0; i < normalizedMessages.length; i += this.chunkSize) {
      const slice = normalizedMessages.slice(i, i + this.chunkSize);
      const res = await this.deps.store.saveHistoryBatch(
        {
          lidPnMappings: i === 0 ? lidPnMappings : [],
          contacts: i === 0 ? contacts : [],
          chats: i === 0 ? chats : [],
          messages: slice,
        },
        this.deps.limits
      );
      totalInserted += res.messagesInserted;
      totalQueued += res.mediaQueued;
    }

    this.logger.info(
      {
        syncType: history.syncType ?? null,
        messagesInserted: totalInserted,
        mediaQueued: totalQueued,
      },
      'Persisted history sync batch'
    );
  }
}
