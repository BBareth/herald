/// <reference path="../src/types/express.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { request, useTempDatabase, withServer } from './helpers';

useTempDatabase('manual-test-history');
delete process.env.DISCORD_CLIENT_ID;
delete process.env.DISCORD_CLIENT_SECRET;
process.env.DISCORD_BOT_TOKEN = 'fake.token';

const dbModule = require('../src/database/db');
const guildsModule = require('../src/routes/guilds');
const discord = require('../src/services/discord');

const CHANNEL_ID = 'UCdddddddddddddddddddddd';
const VIDEO_ID = 'vidnewest01';
const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
  <title>Creator</title>
  <entry>
    <yt:videoId>${VIDEO_ID}</yt:videoId>
    <yt:channelId>${CHANNEL_ID}</yt:channelId>
    <title>Newest video</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=${VIDEO_ID}"/>
    <published>2026-01-01T00:00:00Z</published>
  </entry>
</feed>`;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/guilds', guildsModule.guildRouter);
  app.use((_req: any, res: any) => res.status(404).json({ error: 'Not found' }));
  return app;
}

test('a failed Test post leaves history untouched and a successful one records it without consuming the claim', async () => {
  dbModule.initializeDatabase();
  const db = dbModule.getDatabase();
  db.prepare(
    "INSERT INTO guilds (id, name, notify_channel_id, message_template) VALUES ('g1', 'One', 'chan-1', '{title}'), ('g2', 'Two', 'chan-2', '{title}')"
  ).run();
  db.prepare(
    "INSERT INTO youtube_sources (id, channel_id, title, subscription_state) VALUES ('s1', ?, 'Creator', 'polling')"
  ).run(CHANNEL_ID);
  db.prepare(
    `INSERT INTO watches (id, guild_id, source_id, channel_url)
     VALUES ('w1', 'g1', 's1', 'https://www.youtube.com/channel/${CHANNEL_ID}'),
            ('w2', 'g2', 's1', 'https://www.youtube.com/channel/${CHANNEL_ID}')`
  ).run();
  db.prepare(
    `INSERT INTO video_history (id, watch_id, video_id, title, source, sent_at)
     VALUES ('hist-1', 'w1', ?, 'Known title', 'poll', '2025-01-01 00:00:00')`
  ).run(VIDEO_ID);

  const originalFetch = global.fetch;
  const originalSendMessage = discord.sendMessage;
  let deliver = false;
  const sent: Array<{ channelId: string; message: string }> = [];
  (global as any).fetch = async (input: any) => {
    const url = String(input);
    if (url.includes('youtube.com/feeds/videos.xml')) {
      return new Response(FEED_XML, { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  Object.defineProperty(discord, 'sendMessage', {
    configurable: true,
    writable: true,
    value: async (_token: string, channelId: string, message: string) => {
      if (!deliver) {
        return false;
      }
      sent.push({ channelId, message });
      return true;
    },
  });

  const historyFor = (watchId: string) =>
    db.prepare('SELECT * FROM video_history WHERE watch_id = ? ORDER BY sent_at').all(watchId) as Array<
      Record<string, any>
    >;

  try {
    await withServer(buildApp(), async (port) => {
      const before = historyFor('w1');
      assert.equal(before.length, 1);

      const failedKnown = await request(port, 'POST', '/api/guilds/g1/watches/w1/test');
      assert.equal(failedKnown.status, 502);
      assert.deepEqual(historyFor('w1'), before);

      const failedUnknown = await request(port, 'POST', '/api/guilds/g2/watches/w2/test');
      assert.equal(failedUnknown.status, 502);
      assert.deepEqual(historyFor('w2'), []);

      deliver = true;
      const successfulKnown = await request(port, 'POST', '/api/guilds/g1/watches/w1/test');
      assert.equal(successfulKnown.status, 200);
      const afterKnown = historyFor('w1');
      assert.equal(afterKnown.length, 1);
      assert.equal(afterKnown[0].source, 'manual');
      assert.equal(afterKnown[0].title, 'Newest video');
      assert.notEqual(afterKnown[0].sent_at, '2025-01-01 00:00:00');

      // The test still posts even when the video is already in history.
      const repeatedKnown = await request(port, 'POST', '/api/guilds/g1/watches/w1/test');
      assert.equal(repeatedKnown.status, 200);
      assert.equal(sent.length, 2);
      assert.equal(historyFor('w1').length, 1);

      const successfulUnknown = await request(port, 'POST', '/api/guilds/g2/watches/w2/test');
      assert.equal(successfulUnknown.status, 200);
      const afterUnknown = historyFor('w2');
      assert.equal(afterUnknown.length, 1);
      assert.equal(afterUnknown[0].source, 'manual');
      assert.equal(afterUnknown[0].title, 'Newest video');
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
