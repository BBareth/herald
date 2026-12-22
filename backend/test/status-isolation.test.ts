/// <reference path="../src/types/express.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import { request, useTempDatabase, withServer } from './helpers';

useTempDatabase('status-isolation');
process.env.DISCORD_CLIENT_ID = 'test-client-id';
process.env.DISCORD_CLIENT_SECRET = 'test-client-secret';
process.env.WEBSUB_CALLBACK_BASE_URL = 'https://hook.example.test';
process.env.WEBSUB_VERIFY_TOKEN = 'test-verify-token';
process.env.WEBSUB_SECRET = 'test-secret';
process.env.POLL_SPACING_MS = '0';
process.env.DISCORD_BOT_TOKEN = 'fake.token';

const dbModule = require('../src/database/db');
const auth = require('../src/services/auth');
const statusModule = require('../src/routes/status');
const discord = require('../src/services/discord');
const websub = require('../src/services/websub');

const GUILD_A = '100000000000000001';
const GUILD_B = '200000000000000002';
const CHANNEL_A = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const CHANNEL_B = 'UCbbbbbbbbbbbbbbbbbbbbbb';

function buildApp() {
  const app = express();
  app.use(cookieParser());
  app.use((req: any, _res: any, next: any) => {
    req.user = auth.readSession(req.cookies?.herald_session);
    next();
  });
  app.use('/api/status', (req: any, res: any, next: any) => {
    if (auth.authEnabled() && !req.user) {
      return res.status(401).json({ error: 'Sign in with Discord' });
    }
    next();
  });
  app.use('/api/status', statusModule.statusRouter);
  app.use((_req: any, res: any) => res.status(404).json({ error: 'Not found' }));
  return app;
}

function feedXml(channelId: string, videoId: string, title: string, published: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
  <title>${title}</title>
  <entry>
    <yt:videoId>${videoId}</yt:videoId>
    <yt:channelId>${channelId}</yt:channelId>
    <title>${title}</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=${videoId}"/>
    <published>${published}</published>
  </entry>
</feed>`;
}

test('status and actions are scoped to manageable guilds when login is enabled', async () => {
  dbModule.initializeDatabase();
  const db = dbModule.getDatabase();
  const futureLease = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  db.prepare(
    "INSERT INTO guilds (id, name, notify_channel_id) VALUES (?, 'A', 'chan-a'), (?, 'B', 'chan-b')"
  ).run(GUILD_A, GUILD_B);
  db.prepare(
    `INSERT INTO youtube_sources
       (id, channel_id, title, subscription_state, lease_expires_at, last_push_at)
     VALUES ('src-a', ?, 'Channel A', 'active', ?, '2026-01-01 00:00:00'),
            ('src-b', ?, 'Channel B', 'active', ?, '2026-02-01 00:00:00')`
  ).run(CHANNEL_A, futureLease, CHANNEL_B, futureLease);
  db.prepare(
    `INSERT INTO watches (id, guild_id, source_id, channel_url, created_at)
     VALUES ('watch-a', ?, 'src-a', 'https://www.youtube.com/channel/${CHANNEL_A}', '2020-01-01 00:00:00'),
            ('watch-b', ?, 'src-b', 'https://www.youtube.com/channel/${CHANNEL_B}', '2020-01-01 00:00:00')`
  ).run(GUILD_A, GUILD_B);
  db.prepare(
    `INSERT INTO video_history (id, watch_id, video_id, title, source, sent_at)
     VALUES ('h-a', 'watch-a', 'vid00000001', 'Video A', 'poll', '2026-01-01 00:00:00'),
            ('h-b', 'watch-b', 'vid00000002', 'Video B', 'poll', '2026-02-01 00:00:00')`
  ).run();
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO sessions (id, user_id, username, avatar, guild_ids, expires_at)
     VALUES ('sess-a', 'u1', 'alice', NULL, ?, ?),
            ('sess-ab', 'u2', 'aaron', NULL, ?, ?),
            ('sess-none', 'u3', 'nobody', NULL, '[]', ?)`
  ).run(JSON.stringify([GUILD_A]), expires, JSON.stringify([GUILD_A, GUILD_B]), expires, expires);

  const app = buildApp();
  await withServer(app, async (port) => {
    // Login disabled: the full status view is unchanged.
    delete process.env.DISCORD_CLIENT_ID;
    delete process.env.DISCORD_CLIENT_SECRET;
    const openStatus = await request(port, 'GET', '/api/status');
    assert.equal(openStatus.status, 200);
    assert.equal(openStatus.json.subscriptions.length, 2);
    assert.equal(openStatus.json.recent.length, 2);
    assert.equal(openStatus.json.lastNotificationAt, '2026-02-01 00:00:00');

    process.env.DISCORD_CLIENT_ID = 'test-client-id';
    process.env.DISCORD_CLIENT_SECRET = 'test-client-secret';

    // Asking for another server's status is forbidden.
    const forbidden = await request(port, 'GET', `/api/status?guildId=${GUILD_B}`, {
      headers: { cookie: 'herald_session=sess-a' },
    });
    assert.equal(forbidden.status, 403);

    // Own server status works.
    const ownGuild = await request(port, 'GET', `/api/status?guildId=${GUILD_A}`, {
      headers: { cookie: 'herald_session=sess-a' },
    });
    assert.equal(ownGuild.status, 200);
    assert.equal(ownGuild.json.subscriptions.length, 1);
    assert.equal(ownGuild.json.subscriptions[0].channelId, CHANNEL_A);
    assert.equal(ownGuild.json.recent.length, 1);
    assert.equal(ownGuild.json.recent[0].video_id, 'vid00000001');
    assert.equal(ownGuild.json.websub.total, 1);
    assert.equal(ownGuild.json.websub.active, 1);
    assert.equal(ownGuild.json.lastNotificationAt, '2026-01-01 00:00:00');
    assert.equal(ownGuild.json.websub.lastPushAt, '2026-01-01T00:00:00.000Z');

    // No guildId: every guild-derived field is limited to manageable servers.
    const unscoped = await request(port, 'GET', '/api/status', {
      headers: { cookie: 'herald_session=sess-a' },
    });
    assert.equal(unscoped.status, 200);
    assert.equal(unscoped.json.subscriptions.length, 1);
    assert.equal(unscoped.json.subscriptions[0].channelId, CHANNEL_A);
    assert.equal(unscoped.json.recent.length, 1);
    assert.equal(unscoped.json.recent[0].video_id, 'vid00000001');
    assert.equal(unscoped.json.websub.total, 1);
    assert.equal(unscoped.json.websub.healthy, 1);
    assert.equal(unscoped.json.websub.active, 1);
    assert.equal(unscoped.json.lastNotificationAt, '2026-01-01 00:00:00');
    assert.equal(unscoped.json.websub.lastPushAt, '2026-01-01T00:00:00.000Z');
    assert.ok(!unscoped.body.includes('Channel B'));
    assert.ok(!unscoped.body.includes('vid00000002'));

    const noGuilds = await request(port, 'GET', '/api/status', {
      headers: { cookie: 'herald_session=sess-none' },
    });
    assert.equal(noGuilds.status, 200);
    assert.deepEqual(noGuilds.json.subscriptions, []);
    assert.deepEqual(noGuilds.json.recent, []);
    assert.equal(noGuilds.json.websub.total, 0);
    assert.equal(noGuilds.json.lastNotificationAt, null);
    assert.equal(noGuilds.json.websub.lastPushAt, null);

    const bothGuilds = await request(port, 'GET', '/api/status', {
      headers: { cookie: 'herald_session=sess-ab' },
    });
    assert.equal(bothGuilds.status, 200);
    assert.equal(bothGuilds.json.subscriptions.length, 2);
    assert.equal(bothGuilds.json.recent.length, 2);
    assert.equal(bothGuilds.json.lastNotificationAt, '2026-02-01 00:00:00');
    assert.equal(bothGuilds.json.websub.lastPushAt, '2026-02-01T00:00:00.000Z');

    // resubscribe-all only touches sources watched by the caller's guilds.
    const originalFetch = global.fetch;
    const hubTopics: string[] = [];
    (global as any).fetch = async (input: any, init?: any) => {
      const url = String(input);
      if (url === 'https://pubsubhubbub.appspot.com/subscribe') {
        const params = new URLSearchParams(String(init?.body || ''));
        hubTopics.push(params.get('hub.topic') || '');
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    let polledChannels: string[] = [];
    const sent: Array<{ channelId: string; guildId: string }> = [];
    const originalSendMessage = discord.sendMessage;
    try {
      const resub = await request(port, 'POST', '/api/status/resubscribe-all', {
        headers: { cookie: 'herald_session=sess-a' },
      });
      assert.equal(resub.status, 200);
      assert.equal(hubTopics.length, 1);
      assert.ok(hubTopics[0].includes(CHANNEL_A));
      assert.ok(!hubTopics[0].includes(CHANNEL_B));
      websub.clearPendingIntents();

      // poll-now only fetches and notifies sources watched by manageable guilds.
      const published = new Date(Date.now() - 60_000).toISOString();
      (global as any).fetch = async (input: any) => {
        const url = String(input);
        if (url.includes('youtube.com/feeds/videos.xml')) {
          polledChannels.push(url);
          if (url.includes(CHANNEL_A)) {
            return new Response(feedXml(CHANNEL_A, 'vid00000003', 'New A', published), {
              status: 200,
            });
          }
          return new Response(feedXml(CHANNEL_B, 'vid00000004', 'New B', published), {
            status: 200,
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      };
      Object.defineProperty(discord, 'sendMessage', {
        configurable: true,
        writable: true,
        value: async (_token: string, channelId: string, _message: string, guildId: string) => {
          sent.push({ channelId, guildId });
          return true;
        },
      });

      const poll = await request(port, 'POST', '/api/status/poll-now', {
        headers: { cookie: 'herald_session=sess-a' },
      });
      assert.equal(poll.status, 200);
      assert.equal(poll.json.checked, 1);
      assert.equal(poll.json.sent, 1);
      assert.equal(polledChannels.length, 1);
      assert.ok(polledChannels[0].includes(CHANNEL_A));
      assert.deepEqual(sent, [{ channelId: 'chan-a', guildId: GUILD_A }]);

      // With login disabled, poll-now still acts globally (only B is still new).
      delete process.env.DISCORD_CLIENT_ID;
      delete process.env.DISCORD_CLIENT_SECRET;
      polledChannels = [];
      const globalPoll = await request(port, 'POST', '/api/status/poll-now');
      assert.equal(globalPoll.status, 200);
      assert.equal(globalPoll.json.checked, 2);
      assert.equal(globalPoll.json.sent, 1);
      assert.equal(polledChannels.length, 2);
      assert.deepEqual(sent[sent.length - 1], { channelId: 'chan-b', guildId: GUILD_B });
    } finally {
      (global as any).fetch = originalFetch;
      Object.defineProperty(discord, 'sendMessage', {
        configurable: true,
        writable: true,
        value: originalSendMessage,
      });
    }
  });
});
