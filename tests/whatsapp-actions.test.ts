import { describe, it, expect, vi } from 'vitest';
import { BufferJSON, type WASocket } from '@whiskeysockets/baileys';
import { BaileysActions } from '../src/whatsapp/actions.js';

function createMockSocket() {
  const sendMessage = vi.fn(async (jid: string) => ({
    key: { id: 'SENT-1', remoteJid: jid, fromMe: true },
    messageTimestamp: 1_795_975_500,
  }));
  const readMessages = vi.fn(async () => {});
  const sendPresenceUpdate = vi.fn(async () => {});
  const groupMetadata = vi.fn(async (jid: string) => ({
    id: jid,
    subject: 'Tim Dev',
    desc: 'Diskusi',
    owner: '628111@s.whatsapp.net',
    announce: true,
    restrict: false,
    ephemeralDuration: 86400,
    participants: [
      { id: '628111@s.whatsapp.net', phoneNumber: '628111@s.whatsapp.net', admin: 'superadmin' },
    ],
  }));
  const groupParticipantsUpdate = vi.fn(async (_g: string, participants: string[]) =>
    participants.map((jid) => ({ jid, status: '200', content: { tag: 'add', attrs: {} } }))
  );
  const groupUpdateSubject = vi.fn(async () => {});
  const groupUpdateDescription = vi.fn(async () => {});
  const groupSettingUpdate = vi.fn(async () => {});
  const groupInviteCode = vi.fn(async () => 'INVITE123');
  const groupRevokeInvite = vi.fn(async () => 'REVOKED456');
  const groupAcceptInvite = vi.fn(async () => '999@g.us');
  const groupLeave = vi.fn(async () => {});
  const onWhatsApp = vi.fn(async (...nums: string[]) =>
    nums.map((n) => ({ jid: `${n}@s.whatsapp.net`, exists: true }))
  );
  const fetchStatus = vi.fn(async (jid: string) => [
    { id: jid, status: { status: 'Sibuk ngoding', setAt: new Date('2026-11-30T00:00:00Z') } },
  ]);
  const profilePictureUrl = vi.fn(async () => 'https://example.com/pic.jpg');
  const chatModify = vi.fn(async () => {});
  const updateBlockStatus = vi.fn(async () => {});
  const fetchMessageHistory = vi.fn(async () => 'SYNC-REQ-1');

  const sock = {
    sendMessage,
    readMessages,
    sendPresenceUpdate,
    groupMetadata,
    groupParticipantsUpdate,
    groupUpdateSubject,
    groupUpdateDescription,
    groupSettingUpdate,
    groupInviteCode,
    groupRevokeInvite,
    groupAcceptInvite,
    groupLeave,
    onWhatsApp,
    fetchStatus,
    profilePictureUrl,
    chatModify,
    updateBlockStatus,
    fetchMessageHistory,
  } as unknown as WASocket;

  return {
    sock,
    sendMessage,
    readMessages,
    sendPresenceUpdate,
    groupParticipantsUpdate,
    groupInviteCode,
    chatModify,
    updateBlockStatus,
    fetchMessageHistory,
  };
}

describe('BaileysActions (Phase 2 WhatsAppActionPort)', () => {
  it('throws clear error when WhatsApp socket is disconnected', async () => {
    const actions = new BaileysActions({ getSocket: () => null });
    await expect(
      actions.sendText({ chatJid: '628111@s.whatsapp.net', text: 'Halo' })
    ).rejects.toThrow(/not connected/i);
  });

  it('sends text with revived quote, explicit markRead, typing presence, and mentions', async () => {
    const m = createMockSocket();
    const sleeps: number[] = [];
    const actions = new BaileysActions({
      getSocket: () => m.sock,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const quotedRaw = JSON.stringify(
      { key: { id: 'Q-1', remoteJid: '628111@s.whatsapp.net', fromMe: false }, message: { conversation: 'hi' } },
      BufferJSON.replacer
    );

    const res = await actions.sendText({
      chatJid: '628111@s.whatsapp.net',
      text: 'Halo @628222',
      mentions: ['628222@s.whatsapp.net'],
      quotedRawMessageJson: quotedRaw,
      markReadKeys: [{ remoteJid: '628111@s.whatsapp.net', id: 'Q-1', fromMe: false }],
      typingDelayMs: 900,
    });

    expect(res.providerMessageKey).toBe('SENT-1');
    expect(m.readMessages).toHaveBeenCalledWith([
      { remoteJid: '628111@s.whatsapp.net', id: 'Q-1', fromMe: false },
    ]);
    expect(m.sendPresenceUpdate).toHaveBeenNthCalledWith(1, 'composing', '628111@s.whatsapp.net');
    expect(m.sendPresenceUpdate).toHaveBeenNthCalledWith(2, 'paused', '628111@s.whatsapp.net');
    expect(sleeps).toEqual([900]);
    expect(m.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { text: 'Halo @628222', mentions: ['628222@s.whatsapp.net'] },
      expect.objectContaining({ quoted: expect.objectContaining({ key: expect.objectContaining({ id: 'Q-1' }) }) })
    );
  });

  it('streams media by file URL, supports VN ptt, forward, edit, delete, react, and poll', async () => {
    const m = createMockSocket();
    const actions = new BaileysActions({ getSocket: () => m.sock, sleep: async () => {} });

    await actions.sendMedia({
      chatJid: '628111@s.whatsapp.net',
      mediaKind: 'audio',
      filePath: '/tmp/vn.ogg',
      mimeType: 'audio/ogg; codecs=opus',
      ptt: true,
    });
    expect(m.sendMessage).toHaveBeenLastCalledWith(
      '628111@s.whatsapp.net',
      { audio: { url: '/tmp/vn.ogg' }, mimetype: 'audio/ogg; codecs=opus', ptt: true },
      {}
    );

    const rawMsg = JSON.stringify({ key: { id: 'FWD-1', remoteJid: '6281@s.whatsapp.net' }, message: { conversation: 'fwd' } });
    await actions.forwardMessage({ toChatJid: '6282@s.whatsapp.net', rawMessageJson: rawMsg, forceForward: true });
    expect(m.sendMessage).toHaveBeenLastCalledWith(
      '6282@s.whatsapp.net',
      expect.objectContaining({ force: true, forward: expect.any(Object) })
    );

    await actions.editMessage({ key: { remoteJid: '6281@s.whatsapp.net', id: 'E-1', fromMe: true }, newText: 'Edited' });
    expect(m.sendMessage).toHaveBeenLastCalledWith(
      '6281@s.whatsapp.net',
      { text: 'Edited', edit: { remoteJid: '6281@s.whatsapp.net', id: 'E-1', fromMe: true } }
    );

    await actions.deleteMessage({ key: { remoteJid: '6281@s.whatsapp.net', id: 'D-1', fromMe: true } });
    expect(m.sendMessage).toHaveBeenLastCalledWith(
      '6281@s.whatsapp.net',
      { delete: { remoteJid: '6281@s.whatsapp.net', id: 'D-1', fromMe: true } }
    );

    await actions.sendReaction({ key: { remoteJid: '6281@s.whatsapp.net', id: 'R-1', fromMe: false }, emoji: '🔥' });
    expect(m.sendMessage).toHaveBeenLastCalledWith(
      '6281@s.whatsapp.net',
      { react: { text: '🔥', key: { remoteJid: '6281@s.whatsapp.net', id: 'R-1', fromMe: false } } }
    );

    await actions.sendPoll({ chatJid: '123@g.us', name: 'Makan?', values: ['Bakso', 'Mie'], selectableCount: 1 });
    expect(m.sendMessage).toHaveBeenLastCalledWith(
      '123@g.us',
      { poll: { name: 'Makan?', values: ['Bakso', 'Mie'], selectableCount: 1 } }
    );
  });

  it('handles group management, chatModify, block, profile, onWhatsApp, status post, and backfill', async () => {
    const m = createMockSocket();
    const actions = new BaileysActions({ getSocket: () => m.sock });

    const meta = await actions.getGroupMetadata('123@g.us');
    expect(meta.subject).toBe('Tim Dev');
    expect(meta.participants[0]!.role).toBe('SUPERADMIN');

    const partRes = await actions.groupParticipantsUpdate({
      groupJid: '123@g.us',
      participants: ['628222@s.whatsapp.net'],
      action: 'promote',
    });
    expect(partRes).toEqual([{ jid: '628222@s.whatsapp.net', status: '200' }]);

    expect(await actions.groupInviteCode('123@g.us')).toBe('INVITE123');
    expect(await actions.groupAcceptInvite('https://chat.whatsapp.com/ABC999')).toBe('999@g.us');

    await actions.chatModify({
      chatJid: '628111@s.whatsapp.net',
      modification: {
        kind: 'archive',
        archived: true,
        lastMessages: [{ key: { remoteJid: '628111@s.whatsapp.net', id: 'M-1', fromMe: false }, messageTimestamp: 1700000 }],
      },
    });
    expect(m.chatModify).toHaveBeenCalledWith(
      {
        archive: true,
        lastMessages: [{ key: { remoteJid: '628111@s.whatsapp.net', id: 'M-1', fromMe: false }, messageTimestamp: 1700000 }],
      },
      '628111@s.whatsapp.net'
    );

    await actions.updateBlockStatus({ jid: '628111@s.whatsapp.net', action: 'block' });
    expect(m.updateBlockStatus).toHaveBeenCalledWith('628111@s.whatsapp.net', 'block');

    const profile = await actions.fetchProfileInfo({ jid: '628111@s.whatsapp.net' });
    expect(profile.bioStatus).toBe('Sibuk ngoding');
    expect(profile.profilePictureUrl).toBe('https://example.com/pic.jpg');

    const nums = await actions.onWhatsApp(['+62 812-345']);
    expect(nums[0]).toEqual({ input: '62812345', jid: '62812345@s.whatsapp.net', exists: true, lid: null });

    await actions.postStatus({
      contentType: 'text',
      text: 'Status halo',
      backgroundColor: '#123456',
      statusJidList: ['628111@s.whatsapp.net'],
    });
    expect(m.sendMessage).toHaveBeenLastCalledWith(
      'status@broadcast',
      { text: 'Status halo' },
      expect.objectContaining({ broadcast: true, statusJidList: ['628111@s.whatsapp.net'] })
    );

    const syncId = await actions.fetchMessageHistory({
      count: 20,
      oldestMsgKey: { remoteJid: '628111@s.whatsapp.net', id: 'OLD-1', fromMe: false },
      oldestMsgTimestampMs: 1700000000,
    });
    expect(syncId).toBe('SYNC-REQ-1');
  });
});
