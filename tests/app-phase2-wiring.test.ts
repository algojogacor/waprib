import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthenticationState, UserFacingSocketConfig, WASocket } from '@whiskeysockets/baileys';
import { Client as McpClient } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { createPassiveGathererApp } from '../src/index.js';
import { DaemonIpcClient } from '../src/ipc/client.js';
import { MediaStageService } from '../src/mcp/media-stage.js';
import { createWapribMcpServer } from '../src/mcp/server.js';

function makeIpcPath(tmpDir: string): string {
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(randomUUID()).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\waprib-e2e-${hash}`;
  }
  return path.join(tmpDir, 'waprib.sock');
}

describe('Phase 2 Full Daemon <-> IPC <-> MCP Server E2E Wiring', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('connects daemon IPC + MCP server cleanly, stays passive on incoming events, and executes only confirmed two-step actions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waprib-p2-e2e-'));
    const mediaDir = path.join(tmpDir, 'media');
    const stageDir = path.join(tmpDir, 'staged');
    const outboundDir = path.join(tmpDir, 'outbound');
    const authDir = path.join(tmpDir, 'auth_state');
    const ipcPath = makeIpcPath(tmpDir);

    const ev = new EventEmitter();
    const sendMessage = vi.fn(async (jid: string) => ({
      key: { id: 'OUT-CONFIRM-1', remoteJid: jid, fromMe: true },
      messageTimestamp: 1795976000,
    }));
    const readMessages = vi.fn(async () => {});
    const sendPresenceUpdate = vi.fn(async () => {});

    const cfg = parseConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DB_URL: `file:${path.join(tmpDir, 'wa.sqlite')}`,
      MEDIA_DIR: mediaDir,
      WA_AUTH_STATE_DIR: authDir,
      WA_SYNC_FULL_HISTORY: 'false',
      WA_CAPTURE_HISTORY_MESSAGES: 'false',
      WAPRIB_MCP_MODE: 'full',
      WA_STAGE_DIR: stageDir,
      WAPRIB_OUTBOUND_MEDIA_DIR: outboundDir,
      WA_IPC_SOCKET_PATH: ipcPath,
      WA_ACTION_MIN_COOLDOWN_MS: '250',
      WA_ACTION_MAX_PER_MINUTE: '20',
    });

    const groupMetadata = vi.fn(async (groupJid: string) => ({
      id: groupJid,
      subject: 'Grup E2E Sync',
      desc: 'Deskripsi E2E',
      owner: '628123456789@s.whatsapp.net',
      announce: false,
      restrict: false,
      participants: [
        {
          id: '1001@lid',
          phoneNumber: '628123456789@s.whatsapp.net',
          admin: 'superadmin',
        },
      ],
    }));

    const app = await createPassiveGathererApp(cfg, {
      printQr: false,
      sleep: (_ms, signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 25);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        }),
      downloadFn: async () => Buffer.from('RAW_BYTES'),
      connectionConfig: {
        customAuthStateProvider: async () => ({
          state: {
            creds: { registered: true } as unknown as AuthenticationState['creds'],
            keys: { get: async () => ({}), set: async () => {} },
          },
          saveCreds: async () => {},
        }),
        customVersionFetcher: async () => ({ version: [2, 3000, 1043857760], isLatest: true }),
        customSocketFactory: (socketCfg: Partial<UserFacingSocketConfig>) =>
          ({
            ev,
            authState: socketCfg.auth,
            end: vi.fn(),
            sendMessage,
            readMessages,
            sendPresenceUpdate,
            groupMetadata,
          }) as unknown as WASocket,
      },
    });

    await app.start();

    const ipcClient = new DaemonIpcClient({ socketPath: ipcPath });
    const mcpServer = createWapribMcpServer({
      ipcClient,
      mediaStage: new MediaStageService({
        assetLookup: ipcClient,
        mediaDir,
        stageDir,
        inlineMaxBytes: cfg.mcp.stageInlineMaxBytes,
      }),
      syncCaptureHistory: cfg.sync.captureHistoryMessages,
      mcpMode: cfg.mcp.mode,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new McpClient({ name: 'phase2-e2e-client', version: '1.0.0' });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    cleanups.push(async () => {
      await mcpClient.close();
      await mcpServer.close();
      await app.stop();
      await new Promise((r) => setTimeout(r, 25));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      } catch {
        // Ignore Windows handle lock.
      }
    });

    // Simulate incoming contact + DM message + status@broadcast update
    ev.emit('contacts.upsert', [
      { id: '628123456789@s.whatsapp.net', name: 'Pak Bos', notify: 'Bos' },
    ]);
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628123456789@s.whatsapp.net', fromMe: false, id: 'IN-BOS-1' },
          pushName: 'Bos',
          messageTimestamp: 1795975900,
          message: { conversation: 'Tolong kirim update nanti ya' },
        },
      ],
    });
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: 'status@broadcast', participant: '628123456789@s.whatsapp.net', id: 'ST-BOS-1' },
          pushName: 'Bos',
          messageTimestamp: Math.floor(Date.now() / 1000),
          message: { conversation: 'Story kantor' },
        },
      ],
    });

    await app.handler.flush();

    // Gatherer MUST remain 100% passive on incoming messages
    expect(sendMessage).not.toHaveBeenCalled();
    expect(readMessages).not.toHaveBeenCalled();
    expect(sendPresenceUpdate).not.toHaveBeenCalled();

    // Read resolved contact + thread + buffered status via MCP over IPC
    const resolved = await mcpClient.callTool({
      name: 'waprib_resolve_contact',
      arguments: { query: 'Pak Bos', response_format: 'json' },
    });
    const resolvedJson = resolved.structuredContent as {
      candidates: Array<{ jid: string; savedName: string }>;
    };
    expect(resolvedJson.candidates[0]!.jid).toBe('628123456789@s.whatsapp.net');

    const statuses = await mcpClient.callTool({
      name: 'waprib_list_statuses',
      arguments: { response_format: 'json' },
    });
    expect((statuses.structuredContent as { count: number }).count).toBe(1);

    // Prepare explicit reply draft with quoted key + markRead
    const draftRes = await mcpClient.callTool({
      name: 'waprib_prepare_action',
      arguments: {
        action_type: 'send_text',
        chat_jid: '628123456789@s.whatsapp.net',
        text: 'Siap Pak, update segera dikirim.',
        quoted_message_key: 'IN-BOS-1',
        mark_read_message_keys: ['IN-BOS-1'],
        response_format: 'json',
      },
    });
    expect(draftRes.isError).toBeFalsy();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(readMessages).not.toHaveBeenCalled();

    const draft = draftRes.structuredContent as { actionId: string; confirmationToken: string };
    const execRes = await mcpClient.callTool({
      name: 'waprib_confirm_action',
      arguments: {
        action_id: draft.actionId,
        confirmation_token: draft.confirmationToken,
        response_format: 'json',
      },
    });
    expect(execRes.isError).toBeFalsy();
    expect(readMessages).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const auditLogs = await app.auditStore.listActionAuditLogs(10);
    expect(auditLogs.map((a) => a.outcome)).toEqual(
      expect.arrayContaining(['PREPARED', 'EXECUTED'])
    );

    // Live group fetch via MCP persists participants into daemon SQLite for subsequent archive reads
    const liveGroupRes = await mcpClient.callTool({
      name: 'waprib_get_group_info',
      arguments: {
        group_jid: '120363777@g.us',
        refresh_from_wa: true,
        response_format: 'json',
      },
    });
    expect(liveGroupRes.isError).toBeFalsy();
    const archiveGroupRes = await mcpClient.callTool({
      name: 'waprib_get_group_info',
      arguments: {
        group_jid: '120363777@g.us',
        refresh_from_wa: false,
        response_format: 'json',
      },
    });
    expect(archiveGroupRes.isError).toBeFalsy();
    const archiveGroupJson = archiveGroupRes.structuredContent as {
      source: string;
      group: { subject: string; participants: Array<{ displayName: string; role: string }> };
    };
    expect(archiveGroupJson.source).toBe('archive');
    expect(archiveGroupJson.group.subject).toBe('Grup E2E Sync');
    expect(archiveGroupJson.group.participants[0]).toMatchObject({
      displayName: 'Pak Bos',
      role: 'SUPERADMIN',
    });

    // Tool audits from MCP arrived in daemon SQLite over IPC
    const toolAudits = await app.auditStore.listToolAuditLogs(20);
    expect(toolAudits.map((t) => t.toolName)).toContain('waprib_get_group_info');

    // Verify stop() tears down IPC cleanly
    await app.stop();
    await expect(ipcClient.getHealth()).rejects.toMatchObject({ errorCode: 'DAEMON_UNAVAILABLE' });
  });
});
