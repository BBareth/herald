/// <reference path="../src/types/express.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { request, useTempDatabase, withServer } from './helpers';

useTempDatabase('push-health');
delete process.env.DISCORD_CLIENT_ID;
delete process.env.DISCORD_CLIENT_SECRET;
process.env.DISCORD_BOT_TOKEN = 'fake.token';
process.env.WEBSUB_CALLBACK_BASE_URL = 'https://hook.example.test';
process.env.WEBSUB_VERIFY_TOKEN = 'test-verify-token';
process.env.WEBSUB_SECRET = 'test-secret';
process.env.POLL_SPACING_MS = '0';
process.env.WEBSUB_REQUEST_SPACING_MS = '0';

const dbModule = require('../src/database/db');
const websub = require('../src/services/websub');
const poller = require('../src/services/poller');
const discord = require('../src/services/discord');
const statusModule = require('../src/routes/status');

const GUILD_ID = '100000000000000001';
const CHANNEL_ID = 'UCcccccccccccccccccccccc';

function buildApp() {
  const app = express();
  app.use('/api/status', statusModule.statusRouter);
  app.use((_req: any, res: any) => res.status(404).json({ error: 'Not found' }));
  return app;
}

function feedXml(entries: Array<{ id: string; title: string; published: string }>) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
  <title>Creator</title>
  ${entries
    .map(
      (entry) => `<entry>
    <yt:videoId>${entry.id}</yt:videoId>
    <yt:channelId>${CHANNEL_ID}</yt:channelId>
    <title>${entry.title}</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=${entry.id}"/>
    <published>${entry.published}</published>
  </entry>`
    )
    .join('\n')}
</feed>`;
}

function seed() {
  const db = dbModule.getDatabase();
  db.prepare("INSERT INTO guilds (id, name, notify_channel_id) VALUES (?, 'Guild', 'chan-1')").run(
    GUILD_ID
  );
  const lease = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO youtube_sources
       (id, channel_id, title, subscription_state, lease_expires_at, last_push_at, last_subscribed_at)
     VALUES ('src-1', ?, 'Creator', 'active', ?, '2025-01-01 00:00:00', '2025-01-01 00:00:00')`
  ).run(CHANNEL_ID, lease);
  db.prepare(
    `INSERT INTO watches (id, guild_id, source_id, channel_url, created_at)
     VALUES ('watch-1', ?, 'src-1', 'https://www.youtube.com/channel/${CHANNEL_ID}', '2020-01-01 00:00:00')`
  ).run(GUILD_ID);
}

async function getSourceState(port: number): Promise<any> {
  const res = await request(port, 'GET', `/api/status?guildId=${GUILD_ID}`);
  assert.equal(res.status, 200);
  return res.json.subscriptions[0];
}

test('push health degrades after an old push and recovers on a later push or fresh verification', async () => {
  dbModule.initializeDatabase();
  seed();
  const app = buildApp();
  await withServer(app, async (port) => {
    const before = await getSourceState(port);
    assert.equal(before.state, 'active');

    websub.recordMissedPush(CHANNEL_ID, 'Upload bypassed push');
    const degraded = await getSourceState(port);
    assert.equal(degraded.state, 'degraded');

    websub.recordVerification(CHANNEL_ID, 'subscribe', 432000);
    const verified = await getSourceState(port);
    assert.equal(verified.state, 'verified');

    websub.recordPushDelivery(CHANNEL_ID);
    const activeAgain = await getSourceState(port);
    assert.equal(activeAgain.state, 'active');

    // A stale poll snapshot must not degrade a source whose push landed meanwhile.
    websub.recordMissedPush(CHANNEL_ID, 'Stale snapshot', '1999-01-01 00:00:00');
    const stillActive = await getSourceState(port);
    assert.equal(stillActive.state, 'active');
  });
});

test('a degraded source re-subscribes once per missed push instead of every sweep', async () => {
  const db = dbModule.getDatabase();
  const originalFetch = global.fetch;
  const hubRequests: string[] = [];
  (global as any).fetch = async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes('pubsubhubbub')) {
      hubRequests.push(new URLSearchParams(String(init?.body || '')).get('hub.topic') || '');
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    websub.recordMissedPush(CHANNEL_ID, 'Upload bypassed push');
    const first = await websub.syncSubscriptions();
    assert.equal(first.renewed, 1);
    assert.equal(hubRequests.length, 1);
    assert.ok(hubRequests[0].includes(CHANNEL_ID));
    // Preserve degraded until a push or verification proves delivery.
    const row = db
      .prepare("SELECT subscription_state FROM youtube_sources WHERE channel_id = ?")
      .get(CHANNEL_ID) as { subscription_state: string };
    assert.equal(row.subscription_state, 'degraded');

    const second = await websub.syncSubscriptions();
    assert.equal(second.renewed, 0);
    assert.equal(hubRequests.length, 1);

    // A later push makes it active, and fresh missed-push evidence may renew again.
    websub.recordPushDelivery(CHANNEL_ID);
    websub.recordMissedPush(CHANNEL_ID, 'Another upload bypassed push');
    const third = await websub.syncSubscriptions();
    assert.equal(third.renewed, 1);
    assert.equal(hubRequests.length, 2);
  } finally {
    (global as any).fetch = originalFetch;
  }
});

test('poller only degrades for an upload older than the missed-push grace window', async () => {
  const db = dbModule.getDatabase();
  db.prepare('DELETE FROM watches WHERE id = ?').run('watch-1');
  db.prepare('DELETE FROM youtube_sources WHERE id = ?').run('src-1');
  db.prepare('DELETE FROM guilds WHERE id = ?').run(GUILD_ID);
  seed();

  const originalFetch = global.fetch;
  const originalSendMessage = discord.sendMessage;
  const sent: string[] = [];
  let entries = [
    {
      id: 'vidfresh01',
      title: 'Fresh upload',
      published: new Date(Date.now() - 60_000).toISOString(),
    },
  ];
  (global as any).fetch = async (input: any) => {
    const url = String(input);
    if (url.includes('youtube.com/feeds/videos.xml')) {
      return new Response(feedXml(entries), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  Object.defineProperty(discord, 'sendMessage', {
    configurable: true,
    writable: true,
    value: async (_token: string, channelId: string, message: string) => {
      sent.push(`${channelId}:${message}`);
      return true;
    },
  });

  const app = buildApp();
  try {
    await withServer(app, async (port) => {
      await poller.pollAllSources();
      assert.equal(sent.length, 1);
      const freshState = await getSourceState(port);
      assert.notEqual(freshState.state, 'degraded');

      entries = [
        ...entries,
        {
          id: 'vidolder01',
          title: 'Old upload',
          published: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        },
      ];
      await poller.pollAllSources();
      assert.equal(sent.length, 2);
      const oldState = await getSourceState(port);
      assert.equal(oldState.state, 'degraded');
    });
  } finally {
    (global as any).fetch = originalFetch;
    Object.defineProperty(discord, 'sendMessage', {
      configurable: true,
      writable: true,
      value: originalSendMessage,
    });
  }
});
