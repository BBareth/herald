import test from 'node:test';
import assert from 'node:assert/strict';
import { useTempDatabase } from './helpers';

useTempDatabase('delivery-cache');
process.env.POLL_SPACING_MS = '0';
process.env.DISCORD_BOT_TOKEN = 'fake.token';
delete process.env.WEBSUB_CALLBACK_BASE_URL;
delete process.env.WEBSUB_VERIFY_TOKEN;
delete process.env.WEBSUB_SECRET;

const dbModule = require('../src/database/db');
const poller = require('../src/services/poller');
const discord = require('../src/services/discord');

const CHANNEL_ID = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
  <title>Creator</title>
  <entry>
    <yt:videoId>vid00000001</yt:videoId>
    <yt:channelId>${CHANNEL_ID}</yt:channelId>
    <title>First upload</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=vid00000001"/>
    <published>2026-01-01T00:00:00Z</published>
  </entry>
</feed>`;

test('a failed send is retried on the next poll even when the feed sends an ETag', async () => {
  dbModule.initializeDatabase();
  const db = dbModule.getDatabase();
  db.prepare("INSERT INTO guilds (id, name, notify_channel_id) VALUES ('g1', 'Guild', 'chan-1')").run();
  db.prepare(
    "INSERT INTO youtube_sources (id, channel_id, title) VALUES ('s1', ?, 'Creator')"
  ).run(CHANNEL_ID);
  db.prepare(
    `INSERT INTO watches (id, guild_id, source_id, channel_url, created_at)
     VALUES ('w1', 'g1', 's1', 'https://www.youtube.com/channel/${CHANNEL_ID}', '2020-01-01 00:00:00')`
  ).run();

  const originalFetch = global.fetch;
  const originalSendMessage = discord.sendMessage;
  let discordUp = false;
  const sent: string[] = [];
  let conditionalRequests = 0;

  (global as any).fetch = async (input: any, init?: any) => {
    const url = String(input);
    if (!url.includes('youtube.com/feeds/videos.xml')) {
      throw new Error(`unexpected fetch ${url}`);
    }
    const headers = (init?.headers || {}) as Record<string, string>;
    if (headers['If-None-Match'] || headers['If-Modified-Since']) {
      conditionalRequests++;
      if (headers['If-None-Match'] === '"feed-etag-1"') {
        return new Response(null, { status: 304, headers: { etag: '"feed-etag-1"' } });
      }
    }
    return new Response(FEED_XML, {
      status: 200,
      headers: {
        etag: '"feed-etag-1"',
        'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
      },
    });
  };
  Object.defineProperty(discord, 'sendMessage', {
    configurable: true,
    writable: true,
    value: async (_token: string, channelId: string, message: string) => {
      if (!discordUp) {
        return false;
      }
      sent.push(`${channelId}:${message}`);
      return true;
    },
  });

  try {
    await poller.pollAllSources();
    assert.equal(sent.length, 0);

    discordUp = true;
    await poller.pollAllSources();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /chan-1:First upload/);
    assert.equal(conditionalRequests, 0);
  } finally {
    (global as any).fetch = originalFetch;
    Object.defineProperty(discord, 'sendMessage', {
      configurable: true,
      writable: true,
      value: originalSendMessage,
    });
  }
});
