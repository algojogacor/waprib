import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Client as DbClient } from '@libsql/client';
import { Client as McpClient } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionAuditStore } from '../src/actions/audit-store.js';
import { ActionGate } from '../src/actions/gate.js';
import { ActionRateLimiter } from '../src/actions/rate-limiter.js';
import { parseConfig } from '../src/config.js';
import { createDbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { RawMediaStorage } from '../src/gatherer/media-storage.js';
import { ReadRepository } from '../src/gatherer/read-repository.js';
import { EphemeralStatusBuffer } from '../src/gatherer/status-buffer.js';
import { GathererStore } from '../src/gatherer/store.js';
import type { DaemonIpcPort } from '../src/ipc/protocol.js';
import { DEFAULT_STAGE_INLINE_MAX_BYTES, MediaStageService } from '../src/mcp/media-stage.js';
import { createWapribMcpServer, runStdioMcpEntrypoint } from '../src/mcp/server.js';

describe('MCP Server, 3MB Hybrid MediaStageService & Concurrency Guard', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupFixture() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-mcp-'));
    const mediaDir = path.join(tmpDir, 'media');
    const stageDir = path.join(tmpDir, 'staged');
    const outboundDir = path.join(tmpDir, 'outbound');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.mkdirSync(stageDir, { recursive: true });
    fs.mkdirSync(outboundDir, { recursive: true });

    const db: DbClient = await createDbClient({ url: `file:${path.join(tmpDir, 'test.sqlite')}` });
    await runMigrations(db);
    cleanups.push(async () => {
      db.close();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Ignore Windows libSQL handle lock lag.
      }
    });

    const store = new GathererStore(db);
    const readRepo = new ReadRepository(db);
    const auditStore = new ActionAuditStore(db);
    const storage = new RawMediaStorage(mediaDir);
    const statusBuffer = new EphemeralStatusBuffer();

    await store.upsertContact({
      jid: '628111111@s.whatsapp.net',
      lid: '1001@lid',
      phone_jid: '628111111@s.whatsapp.net',
      saved_name: 'Budi Kantor',
      push_name: 'Budi',
      verified_name: null,
    });
    await store.upsertContact({
      jid: '628222222@s.whatsapp.net',
      lid: '1002@lid',
      phone_jid: '628222222@s.whatsapp.net',
      saved_name: 'Budi Rumah',
      push_name: 'Budi2',
      verified_name: null,
    });

    // 1. Small image <= 3 MB
    const smallImg = Buffer.from('fake-jpeg-data');
    const msgImg = await store.saveMessage(
      {
        chat_jid: '628111111@s.whatsapp.net',
        chat_type: 'DM',
        provider_message_key: 'IMG-1',
        sender_jid: '628111111@s.whatsapp.net',
        sender_alt_jid: null,
        sender_push_name: 'Budi',
        is_from_me: false,
        source: 'LIVE',
        message_type: 'IMAGE',
        text_body: null,
        caption: 'Foto resi',
        reply_to_key: null,
        quoted_sender_jid: null,
        quoted_text: null,
        is_view_once: false,
        is_ephemeral: false,
        is_edited: false,
        message_timestamp: '2026-11-30T01:10:00.000Z',
        received_at: '2026-11-30T01:10:01.000Z',
        media: {
          media_type: 'IMAGE',
          mime_type: 'image/jpeg',
          original_filename: 'resi.jpg',
          declared_byte_size: smallImg.length,
          duration_seconds: null,
        },
        raw_message_json: JSON.stringify({ key: { id: 'IMG-1', remoteJid: '628111111@s.whatsapp.net', fromMe: false } }),
      },
      { maxMediaBytes: 15_000_000, maxVideoBytes: 25_000_000 }
    );
    const writtenImg = await storage.writeRaw({
      assetId: msgImg.mediaAssetId!,
      buffer: smallImg,
      mimeType: 'image/jpeg',
      originalFilename: 'resi.jpg',
      createdAt: new Date('2026-11-30T01:10:00Z'),
    });
    await store.markMediaDownloaded(msgImg.mediaAssetId!, {
      localPath: writtenImg.relativePath,
      sha256: writtenImg.sha256,
      actualByteSize: writtenImg.byteSize,
    });

    // 2. Small PDF <= 3 MB
    const smallPdf = Buffer.from('%PDF-1.4 sample');
    const msgPdf = await store.saveMessage(
      {
        chat_jid: '628111111@s.whatsapp.net',
        chat_type: 'DM',
        provider_message_key: 'PDF-1',
        sender_jid: '628111111@s.whatsapp.net',
        sender_alt_jid: null,
        sender_push_name: 'Budi',
        is_from_me: false,
        source: 'LIVE',
        message_type: 'DOCUMENT',
        text_body: null,
        caption: null,
        reply_to_key: null,
        quoted_sender_jid: null,
        quoted_text: null,
        is_view_once: false,
        is_ephemeral: false,
        is_edited: false,
        message_timestamp: '2026-11-30T01:11:00.000Z',
        received_at: '2026-11-30T01:11:01.000Z',
        media: {
          media_type: 'DOCUMENT',
          mime_type: 'application/pdf',
          original_filename: 'kontrak.pdf',
          declared_byte_size: smallPdf.length,
          duration_seconds: null,
        },
        raw_message_json: '{}',
      },
      { maxMediaBytes: 15_000_000, maxVideoBytes: 25_000_000 }
    );
    const writtenPdf = await storage.writeRaw({
      assetId: msgPdf.mediaAssetId!,
      buffer: smallPdf,
      mimeType: 'application/pdf',
      originalFilename: 'kontrak.pdf',
      createdAt: new Date('2026-11-30T01:11:00Z'),
    });
    await store.markMediaDownloaded(msgPdf.mediaAssetId!, {
      localPath: writtenPdf.relativePath,
      sha256: writtenPdf.sha256,
      actualByteSize: writtenPdf.byteSize,
    });

    // 3. Large > 3 MB video/doc (3 MB + 128 bytes)
    const largeBuf = Buffer.alloc(DEFAULT_STAGE_INLINE_MAX_BYTES + 128, 7);
    const msgLarge = await store.saveMessage(
      {
        chat_jid: '628111111@s.whatsapp.net',
        chat_type: 'DM',
        provider_message_key: 'VID-1',
        sender_jid: '628111111@s.whatsapp.net',
        sender_alt_jid: null,
        sender_push_name: 'Budi',
        is_from_me: false,
        source: 'LIVE',
        message_type: 'VIDEO',
        text_body: null,
        caption: 'Video demo',
        reply_to_key: null,
        quoted_sender_jid: null,
        quoted_text: null,
        is_view_once: false,
        is_ephemeral: false,
        is_edited: false,
        message_timestamp: '2026-11-30T01:12:00.000Z',
        received_at: '2026-11-30T01:12:01.000Z',
        media: {
          media_type: 'VIDEO',
          mime_type: 'video/mp4',
          original_filename: 'demo.mp4',
          declared_byte_size: largeBuf.length,
          duration_seconds: 12,
        },
        raw_message_json: '{}',
      },
      { maxMediaBytes: 15_000_000, maxVideoBytes: 25_000_000 }
    );
    const writtenLarge = await storage.writeRaw({
      assetId: msgLarge.mediaAssetId!,
      buffer: largeBuf,
      mimeType: 'video/mp4',
      originalFilename: 'demo.mp4',
      createdAt: new Date('2026-11-30T01:12:00Z'),
    });
    await store.markMediaDownloaded(msgLarge.mediaAssetId!, {
      localPath: writtenLarge.relativePath,
      sha256: writtenLarge.sha256,
      actualByteSize: writtenLarge.byteSize,
    });

    return {
      tmpDir,
      mediaDir,
      stageDir,
      outboundDir,
      db,
      store,
      readRepo,
      auditStore,
      statusBuffer,
      imgAssetId: msgImg.mediaAssetId!,
      pdfAssetId: msgPdf.mediaAssetId!,
      largeAssetId: msgLarge.mediaAssetId!,
      largeSha256: writtenLarge.sha256,
    };
  }

  it('enforces 3 MB hybrid media staging threshold and strict max-1 concurrency guard', async () => {
    const f = await setupFixture();
    const delayStage = new MediaStageService({
      assetLookup: f.readRepo,
      mediaDir: f.mediaDir,
      stageDir: f.stageDir,
      inlineMaxBytes: DEFAULT_STAGE_INLINE_MAX_BYTES,
      onBeforeStageWork: async () => {
        await new Promise((r) => setTimeout(r, 20));
      },
    });

    const [rImg, rPdf, rLarge] = await Promise.all([
      delayStage.stageMedia({ assetId: f.imgAssetId }),
      delayStage.stageMedia({ assetId: f.pdfAssetId }),
      delayStage.stageMedia({ assetId: f.largeAssetId }),
    ]);

    expect(delayStage.getConcurrencyStats().maxObservedConcurrency).toBe(1);
    expect(rImg.delivery).toBe('inline_image');
    expect(rImg.inlineBase64).toBe(Buffer.from('fake-jpeg-data').toString('base64'));

    expect(rPdf.delivery).toBe('inline_resource');
    expect(rPdf.inlineBase64).toBe(Buffer.from('%PDF-1.4 sample').toString('base64'));

    expect(rLarge.delivery).toBe('staged_path');
    expect(rLarge.inlineBase64).toBeUndefined();
    expect(rLarge.sha256).toBe(f.largeSha256);
    expect(rLarge.scpCommand).toContain('scp forfh:');
    expect(fs.existsSync(rLarge.stagedPath!)).toBe(true);
  });

  it('serves all read & two-step action tools over MCP InMemoryTransport and redacts tokens in tool audit logs', async () => {
    const f = await setupFixture();
    const dispatched = vi.fn(async () => ({ summary: 'Sent text MSG-77', data: { id: 'MSG-77' } }));
    const gate = new ActionGate({
      auditStore: f.auditStore,
      readContext: f.readRepo,
      statusBuffer: f.statusBuffer,
      rateLimiter: new ActionRateLimiter({ minCooldownMs: 100, maxPerMinute: 20 }),
      allowedMediaDirs: [f.outboundDir, f.stageDir],
      getMode: () => 'full',
      dispatcher: dispatched,
    });

    const ipcMock: DaemonIpcPort = {
      getHealth: async () => ({
        connectionStatus: 'CONNECTED',
        retryCount: 0,
        syncMode: 'LIVE_ONLY',
        mcpMode: 'full',
        pid: process.pid,
        uptimeSeconds: 1,
      }),
      getArchiveStats: () => f.store.getStats(),
      resolveContact: (input) => f.readRepo.resolveContact(input),
      listChats: (input) => f.readRepo.listChats(input),
      readMessages: (input) => f.readRepo.readMessages(input),
      searchMessages: (input) => f.readRepo.searchMessages(input),
      getMediaAsset: (lookup) => f.readRepo.getMediaAsset(lookup),
      getGroupInfo: (groupJid) => f.readRepo.getGroupInfo(groupJid),
      recordToolAudit: (entry) => f.auditStore.recordToolAudit(entry),
      listStatuses: async (filter) => f.statusBuffer.list(filter),
      checkWhatsAppNumbers: async (nums) =>
        nums.map((n) => ({ input: n, jid: `${n}@s.whatsapp.net`, exists: true, lid: null })),
      getProfileInfo: async ({ jid }) => ({
        jid,
        bioStatus: 'Available',
        bioSetAt: null,
        profilePictureUrl: null,
      }),
      getLiveGroupMetadata: async () => {
        throw new Error('not called');
      },
      prepareAction: (input) => gate.prepareAction(input),
      confirmAction: (input) => gate.confirmAction(input),
      cancelAction: (id) => gate.cancelAction(id),
      listPendingActions: (limit) => gate.listPendingActions(limit),
    };

    const mcpServer = createWapribMcpServer({
      ipcClient: ipcMock,
      mediaStage: new MediaStageService({
        assetLookup: ipcMock,
        mediaDir: f.mediaDir,
        stageDir: f.stageDir,
      }),
      syncCaptureHistory: false,
      mcpMode: 'full',
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new McpClient({ name: 'vitest-client', version: '1.0.0' });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
    cleanups.push(async () => {
      await mcpClient.close();
      await mcpServer.close();
    });

    const serverInstructions = mcpClient.getInstructions();
    expect(serverInstructions).toContain('waprib_prepare_action');
    expect(serverInstructions).toContain('waprib_confirm_action');
    expect(serverInstructions).toContain('draft_only');

    const toolsList = await mcpClient.listTools();
    expect(toolsList.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'waprib_get_status_overview',
        'waprib_resolve_contact',
        'waprib_list_chats',
        'waprib_read_messages',
        'waprib_search_messages',
        'waprib_stage_media',
        'waprib_list_statuses',
        'waprib_get_group_info',
        'waprib_check_whatsapp_number',
        'waprib_get_profile_info',
        'waprib_prepare_action',
        'waprib_confirm_action',
        'waprib_cancel_action',
        'waprib_list_pending_actions',
      ])
    );

    // Ambiguous name query in read_messages returns recovery error without guessing
    const ambiguous = await mcpClient.callTool({
      name: 'waprib_read_messages',
      arguments: { contact_query: 'Budi' },
    });
    expect(ambiguous.isError).toBe(true);

    // Inline image returned visually
    const imgTool = await mcpClient.callTool({
      name: 'waprib_stage_media',
      arguments: { asset_id: f.imgAssetId },
    });
    expect(imgTool.isError).toBeFalsy();
    expect(imgTool.content[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });

    // Prepare -> Confirm strict two-step
    const prep = await mcpClient.callTool({
      name: 'waprib_prepare_action',
      arguments: {
        action_type: 'send_text',
        chat_jid: '628111111@s.whatsapp.net',
        text: 'Halo via MCP!',
        response_format: 'json',
      },
    });
    expect(prep.isError).toBeFalsy();
    expect(dispatched).not.toHaveBeenCalled();

    const prepData = prep.structuredContent as { actionId: string; confirmationToken: string };
    const conf = await mcpClient.callTool({
      name: 'waprib_confirm_action',
      arguments: {
        action_id: prepData.actionId,
        confirmation_token: prepData.confirmationToken,
        response_format: 'json',
      },
    });
    expect(conf.isError).toBeFalsy();
    expect(dispatched).toHaveBeenCalledTimes(1);

    // Verify tool audit trail recorded call and redacted confirmation_token
    const toolLogs = await f.auditStore.listToolAuditLogs(20);
    const confirmLog = toolLogs.find((l) => l.toolName === 'waprib_confirm_action');
    expect(confirmLog?.outcome).toBe('OK');
    expect(confirmLog?.argsSummaryJson).toContain('[REDACTED]');
    expect(confirmLog?.argsSummaryJson).not.toContain(prepData.confirmationToken);
  });

  it('auto-closes thin-client stdio MCP entrypoint when idle timeout expires without DB handle', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const fakeIpc = {
      getHealth: vi.fn(),
      getArchiveStats: vi.fn(),
      resolveContact: vi.fn(),
      listChats: vi.fn(),
      readMessages: vi.fn(),
      searchMessages: vi.fn(),
      getMediaAsset: vi.fn(),
      getGroupInfo: vi.fn(),
      recordToolAudit: vi.fn(async () => {}),
      listStatuses: vi.fn(),
      checkWhatsAppNumbers: vi.fn(),
      getProfileInfo: vi.fn(),
      getLiveGroupMetadata: vi.fn(),
      prepareAction: vi.fn(),
      confirmAction: vi.fn(),
      cancelAction: vi.fn(),
      listPendingActions: vi.fn(),
    } satisfies DaemonIpcPort;

    const cfg = parseConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    const started = Date.now();
    const exitResult = await runStdioMcpEntrypoint({
      config: cfg,
      ipcClient: fakeIpc,
      stdin,
      stdout,
      idleTimeoutMs: 60,
    });
    expect(exitResult.closeReason).toBe('idle_timeout');
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    stdin.destroy();
    stdout.destroy();
  });
});
