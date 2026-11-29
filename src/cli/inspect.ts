import { loadDotEnv, parseConfig } from '../config.js';
import { createDbClient } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { GathererStore } from '../gatherer/store.js';

const MAX_ACCELERATE_MINUTES = 240;

async function main(): Promise<void> {
  loadDotEnv();
  const config = parseConfig();
  const db = await createDbClient({ url: config.dbUrl });

  try {
    await runMigrations(db);
    const store = new GathererStore(db);
    const [, , cmd, arg] = process.argv;

    if (cmd === 'accelerate') {
      if (arg === 'off') {
        await store.clearRuntimeFlag('accelerate_until');
        console.log('Download queue accelerate mode: OFF (reverted to NORMAL throttle)');
        return;
      }

      const minutes = Number(arg);
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_ACCELERATE_MINUTES) {
        console.error(
          `Usage: npm run inspect -- accelerate <1..${MAX_ACCELERATE_MINUTES}> | off`
        );
        process.exitCode = 1;
        return;
      }

      const untilIso = new Date(Date.now() + minutes * 60_000).toISOString();
      await store.setRuntimeFlag('accelerate_until', untilIso);
      console.log(`Download queue accelerate mode: ON until ${untilIso} (${minutes}m)`);
      return;
    }

    const stats = await store.getStats();
    const accelActive = await store.isAccelerateModeActive();
    const recent = await store.getRecentMessages(15);

    console.log('=== waprib Gatherer Status ===');
    console.log(`DB URL        : ${config.dbUrl}`);
    console.log(`Sync Mode     : ${config.sync.captureHistoryMessages ? 'HISTORY_SYNC' : 'LIVE_ONLY'}`);
    console.log(
      `Queue Mode    : ${accelActive ? `ACCELERATED (until ${stats.accelerateUntil})` : 'NORMAL'}`
    );
    console.log(`Contacts      : ${stats.contacts}`);
    console.log(`Chats         : ${stats.chats}`);
    console.log(`Messages      : ${stats.messages}`);
    console.log(`Reactions     : ${stats.reactions}`);
    console.log(`Calls         : ${stats.calls}`);
    console.log(`Media Queue   : ${JSON.stringify(stats.mediaByStatus)}`);
    console.log('');
    console.log('=== Recent Messages (max 15) ===');
    if (recent.length === 0) {
      console.log('(no messages stored yet)');
      return;
    }

    for (const m of recent) {
      const dir = m.isFromMe ? 'ME' : 'IN';
      const who = m.senderName || m.senderJid;
      const where = m.chatName || m.chatJid;
      const mediaTag = m.mediaStatus
        ? ` [media:${m.mediaStatus}${m.mediaPath ? ` -> ${m.mediaPath}` : ''}]`
        : '';
      console.log(
        `[${m.messageTimestamp}] [${dir}] (${where}) ${who} [${m.messageType}]: ${m.textPreview ?? '(no text)'}${mediaTag}`
      );
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error('[inspect] Error:', err);
  process.exit(1);
});
