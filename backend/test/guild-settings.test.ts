/// <reference path="../src/types/express.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { request, useTempDatabase, withServer } from './helpers';

useTempDatabase('guild-settings');
delete process.env.DISCORD_CLIENT_ID;
delete process.env.DISCORD_CLIENT_SECRET;
process.env.DISCORD_BOT_TOKEN = 'fake.token';

const dbModule = require('../src/database/db');
const guildsModule = require('../src/routes/guilds');
const discord = require('../src/services/discord');

let discordUnreachable = false;
const originalListGuildChannels = discord.listGuildChannels;

Object.defineProperty(discord, 'listGuildChannels', {
  configurable: true,
  writable: true,
  value: async (_token: string, guildId: string) => {
    if (discordUnreachable) {
      throw new Error('Discord unavailable');
    }
    const byGuild: Record<string, Array<{ id: string; name: string; category: null; canSend: boolean }>> = {
      '1001': [{ id: 'chan-a', name: 'a', category: null, canSend: true }],
      '2002': [{ id: 'chan-b', name: 'b', category: null, canSend: true }],
    };
    return byGuild[guildId] || [];
  },
});

test.after(() => {
  discord.listGuildChannels = originalListGuildChannels;
});

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/guilds', guildsModule.guildRouter);
  app.use((_req: any, res: any) => res.status(404).json({ error: 'Not found' }));
  return app;
}

test('settings rejects a notification channel from another guild and survives Discord outages', async () => {
  dbModule.initializeDatabase();
  const db = dbModule.getDatabase();
  db.prepare("INSERT INTO guilds (id, name) VALUES ('1001', 'A')").run();
  db.prepare("INSERT INTO guilds (id, name) VALUES ('2002', 'B')").run();

  discordUnreachable = false;
  await withServer(buildApp(), async (port) => {
    const crossGuild = await request(port, 'POST', '/api/guilds/1001/settings', {
      body: { notifyChannelId: 'chan-b', messageTemplate: '{title} - {link}' },
    });
    assert.equal(crossGuild.status, 400);
    assert.match(String(crossGuild.json?.error), /channel/i);
    const row = db.prepare("SELECT notify_channel_id FROM guilds WHERE id = '1001'").get() as {
      notify_channel_id: string | null;
    };
    assert.equal(row.notify_channel_id, null);

    const unknownChannel = await request(port, 'POST', '/api/guilds/1001/settings', {
      body: { notifyChannelId: 'not-a-channel', messageTemplate: '{title} - {link}' },
    });
    assert.equal(unknownChannel.status, 400);

    const valid = await request(port, 'POST', '/api/guilds/1001/settings', {
      body: { notifyChannelId: 'chan-a', messageTemplate: '{title} - {link}' },
    });
    assert.equal(valid.status, 200);

    discordUnreachable = true;
    const sameChannel = await request(port, 'POST', '/api/guilds/1001/settings', {
      body: { notifyChannelId: 'chan-a', messageTemplate: '{title}' },
    });
    assert.equal(sameChannel.status, 200);
    const updated = db.prepare("SELECT message_template FROM guilds WHERE id = '1001'").get() as {
      message_template: string;
    };
    assert.equal(updated.message_template, '{title}');

    const changedUnreachable = await request(port, 'POST', '/api/guilds/1001/settings', {
      body: { notifyChannelId: 'chan-b', messageTemplate: '{title}' },
    });
    assert.equal(changedUnreachable.status, 502);
    assert.match(String(changedUnreachable.json?.error), /Discord/i);
  });
});
