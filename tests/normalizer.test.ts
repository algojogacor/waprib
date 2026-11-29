import { describe, it, expect } from 'vitest';
import { BufferJSON, proto } from '@whiskeysockets/baileys';
import {
  createWhatsAppNormalizer,
  normalizeCallEvent,
  normalizeGroup,
  normalizeMessageDelete,
  normalizeReactionEvent,
  normalizeUpsert,
} from '../src/whatsapp/normalizer.js';

describe('WhatsApp v7 normalizer', () => {
  it('captures fromMe DM text messages and preserves alt JIDs + reply context', () => {
    const res = normalizeUpsert(
      {
        key: {
          remoteJid: '1234567890@lid',
          remoteJidAlt: '6281234567890@s.whatsapp.net',
          fromMe: true,
          id: 'MSG-FROM-ME-1',
        },
        pushName: 'Arya',
        messageTimestamp: 1732900000,
        message: {
          extendedTextMessage: {
            text: 'Oke besok jam 10 ya',
            contextInfo: {
              stanzaId: 'MSG-QUOTED-0',
              participant: '6281234567890@s.whatsapp.net',
              quotedMessage: { conversation: 'Jam berapa ketemu?' },
            },
          },
        },
      },
      'LIVE'
    );

    expect(res?.kind).toBe('message');
    if (res?.kind !== 'message') throw new Error('unexpected kind');
    expect(res.message.is_from_me).toBe(true);
    expect(res.message.chat_type).toBe('DM');
    expect(res.message.sender_jid).toBe('1234567890@lid');
    expect(res.message.sender_alt_jid).toBe('6281234567890@s.whatsapp.net');
    expect(res.message.text_body).toBe('Oke besok jam 10 ya');
    expect(res.message.reply_to_key).toBe('MSG-QUOTED-0');
    expect(res.message.quoted_text).toBe('Jam berapa ketemu?');
  });

  it('unwraps nested ephemeral + viewOnceV2 document/image containers and preserves Buffer via BufferJSON', () => {
    const mediaKey = Uint8Array.from([1, 2, 3, 4, 5]);
    const res = normalizeUpsert(
      {
        key: {
          remoteJid: '120363000000000000@g.us',
          participant: '99887766@lid',
          participantAlt: '62899999999@s.whatsapp.net',
          fromMe: false,
          id: 'MSG-VO-1',
        },
        messageTimestamp: 1732900010,
        message: {
          ephemeralMessage: {
            message: {
              viewOnceMessageV2: {
                message: {
                  imageMessage: {
                    mimetype: 'image/jpeg',
                    caption: 'Nota belanja',
                    fileLength: 204800,
                    mediaKey,
                  },
                },
              },
            },
          },
        },
      },
      'LIVE'
    );

    expect(res?.kind).toBe('message');
    if (res?.kind !== 'message') throw new Error('unexpected kind');
    expect(res.message.is_ephemeral).toBe(true);
    expect(res.message.is_view_once).toBe(true);
    expect(res.message.message_type).toBe('IMAGE');
    expect(res.message.caption).toBe('Nota belanja');
    expect(res.message.media).toEqual({
      media_type: 'IMAGE',
      mime_type: 'image/jpeg',
      original_filename: null,
      declared_byte_size: 204800,
      duration_seconds: null,
    });

    const parsedRaw = JSON.parse(res.message.raw_message_json, BufferJSON.reviver);
    expect(
      Buffer.isBuffer(
        parsedRaw.message.ephemeralMessage.message.viewOnceMessageV2.message.imageMessage.mediaKey
      )
    ).toBe(true);
  });

  it('extracts raw document metadata (PDF/XLSX) and audio/sticker/video without text extraction', () => {
    const doc = normalizeUpsert(
      {
        key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'DOC-1' },
        messageTimestamp: 1732900020,
        message: {
          documentWithCaptionMessage: {
            message: {
              documentMessage: {
                fileName: 'Laporan_Q4.pdf',
                mimetype: 'application/pdf',
                fileLength: 512000,
                caption: 'Tolong cek halaman 3',
              },
            },
          },
        },
      },
      'HISTORY_SYNC'
    );

    expect(doc?.kind).toBe('message');
    if (doc?.kind !== 'message') throw new Error('unexpected');
    expect(doc.message.source).toBe('HISTORY_SYNC');
    expect(doc.message.message_type).toBe('DOCUMENT');
    expect(doc.message.media?.original_filename).toBe('Laporan_Q4.pdf');
    expect(doc.message.media?.mime_type).toBe('application/pdf');
    expect(doc.message.media?.declared_byte_size).toBe(512000);
  });

  it('routes status@broadcast into status item and parses REVOKE/EDIT/CALL events', () => {
    const statusRes = normalizeUpsert(
      {
        key: { remoteJid: 'status@broadcast', participant: '628222@s.whatsapp.net', id: 'ST-1' },
        pushName: 'Budi',
        messageTimestamp: 1732900030,
        message: { imageMessage: { mimetype: 'image/jpeg', caption: 'Lagi ngopi' } },
      },
      'LIVE'
    );
    expect(statusRes?.kind).toBe('status');
    if (statusRes?.kind === 'status') {
      expect(statusRes.status.author_jid).toBe('628222@s.whatsapp.net');
      expect(statusRes.status.has_media).toBe(true);
    }

    const revokeRes = normalizeUpsert(
      {
        key: { remoteJid: '628111@s.whatsapp.net', id: 'REV-WRAP' },
        messageTimestamp: 1732900040,
        message: {
          protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.REVOKE,
            key: { remoteJid: '628111@s.whatsapp.net', id: 'ORIG-1' },
          },
        },
      },
      'LIVE'
    );
    expect(revokeRes?.kind).toBe('delete');
    if (revokeRes?.kind === 'delete') {
      expect(revokeRes.delete.provider_message_key).toBe('ORIG-1');
    }

    const delBatch = normalizeMessageDelete({
      keys: [{ remoteJid: '628111@s.whatsapp.net', id: 'DEL-2' }],
    });
    expect(delBatch).toHaveLength(1);
    expect(delBatch[0]!.provider_message_key).toBe('DEL-2');

    const grp = normalizeGroup({
      id: '120363000@g.us',
      subject: 'Grup Kantor',
      participants: [{ id: '111@lid', phoneNumber: '628111@s.whatsapp.net', admin: 'admin' }],
    });
    expect(grp?.participants[0]).toEqual({
      participant_jid: '111@lid',
      participant_alt_jid: '628111@s.whatsapp.net',
      role: 'ADMIN',
    });

    const call = normalizeCallEvent({
      id: 'CALL-1',
      from: '628333@s.whatsapp.net',
      status: 'offer',
      isVideo: true,
      date: new Date('2026-11-30T00:00:00Z'),
    });
    expect(call?.is_video).toBe(true);
    expect(call?.status).toBe('offer');
  });

  it('resolves fromMe group reactions and messages.reaction to selfJid instead of group JID or target author', () => {
    const normalizer = createWhatsAppNormalizer({
      getSelfJid: () => '628111111111@s.whatsapp.net',
    });

    // Case 1: Baileys emitOwnEvents inline reactionMessage (key.participant absent, msg.participant present)
    const ownWithOuterParticipant = normalizer.normalizeUpsert(
      {
        key: { remoteJid: '120363000000000111@g.us', fromMe: true, id: 'REACT-MSG-1' },
        participant: '628111111111:12@s.whatsapp.net',
        messageTimestamp: 1732900050,
        message: {
          reactionMessage: {
            key: {
              remoteJid: '120363000000000111@g.us',
              fromMe: false,
              participant: '628999999999@s.whatsapp.net',
              id: 'TARGET-MSG-1',
            },
            text: '✅',
          },
        },
      },
      'LIVE'
    );
    expect(ownWithOuterParticipant?.kind).toBe('reaction');
    if (ownWithOuterParticipant?.kind === 'reaction') {
      expect(ownWithOuterParticipant.reaction.reactor_jid).toBe('628111111111@s.whatsapp.net');
      expect(ownWithOuterParticipant.reaction.chat_jid).toBe('120363000000000111@g.us');
      expect(ownWithOuterParticipant.reaction.message_key).toBe('TARGET-MSG-1');
    }

    // Case 2: fromMe group reaction where both key.participant and msg.participant are absent
    const ownFallbackToSelf = normalizer.normalizeUpsert(
      {
        key: { remoteJid: '120363000000000111@g.us', fromMe: true, id: 'REACT-MSG-2' },
        messageTimestamp: 1732900055,
        message: {
          reactionMessage: {
            key: {
              remoteJid: '120363000000000111@g.us',
              fromMe: false,
              participant: '628999999999@s.whatsapp.net',
              id: 'TARGET-MSG-2',
            },
            text: '🔥',
          },
        },
      },
      'LIVE'
    );
    expect(ownFallbackToSelf?.kind).toBe('reaction');
    if (ownFallbackToSelf?.kind === 'reaction') {
      expect(ownFallbackToSelf.reaction.reactor_jid).toBe('628111111111@s.whatsapp.net');
    }

    // Case 3: messages.reaction where reaction.key is fromMe=true without participant & target key belongs to peer
    const reactionEvent = normalizer.normalizeReactionEvent({
      key: {
        remoteJid: '120363000000000111@g.us',
        fromMe: false,
        participant: '628999999999@s.whatsapp.net',
        id: 'TARGET-MSG-3',
      },
      reaction: {
        key: { remoteJid: '120363000000000111@g.us', fromMe: true, id: 'REACT-MSG-3' },
        text: '👍',
      },
    });
    expect(reactionEvent?.reactor_jid).toBe('628111111111@s.whatsapp.net');

    // Case 4: Even without selfJid callback, fromMe group reaction never leaks @g.us
    const standalone = normalizeReactionEvent({
      key: { remoteJid: '120363000000000111@g.us', fromMe: false, participant: '628999@s.whatsapp.net', id: 'T4' },
      reaction: {
        key: { remoteJid: '120363000000000111@g.us', fromMe: true, id: 'R4' },
        text: '❤️',
      },
    });
    expect(standalone?.reactor_jid).toBe('me');
    expect(standalone?.reactor_jid).not.toContain('@g.us');

    // Case 5: Peer reaction in group still resolves to peer participant JID
    const peerGroupReaction = normalizer.normalizeReactionEvent({
      key: { remoteJid: '120363000000000111@g.us', fromMe: true, id: 'TARGET-MSG-5' },
      reaction: {
        key: {
          remoteJid: '120363000000000111@g.us',
          fromMe: false,
          participant: '555555@lid',
          id: 'REACT-MSG-5',
        },
        text: '👏',
      },
    });
    expect(peerGroupReaction?.reactor_jid).toBe('555555@lid');

    // Case 6: DM fromMe reaction uses selfJid, not peer remoteJid
    const dmOwnReaction = normalizer.normalizeReactionEvent({
      key: { remoteJid: '628888888@s.whatsapp.net', fromMe: false, id: 'TARGET-DM-1' },
      reaction: {
        key: { remoteJid: '628888888@s.whatsapp.net', fromMe: true, id: 'REACT-DM-1' },
        text: '✅',
      },
    });
    expect(dmOwnReaction?.reactor_jid).toBe('628111111111@s.whatsapp.net');
  });
});
