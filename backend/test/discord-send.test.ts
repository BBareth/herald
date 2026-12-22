import test from 'node:test';
import assert from 'node:assert/strict';

// Inject a fake Discord client so sendMessage's guild check can be exercised
// without opening a real gateway connection.
const Module = require('node:module');
const realDiscord = require('discord.js');

interface FakeChannel {
  id: string;
  guildId: string | null;
  isTextBased(): boolean;
  send(payload: unknown): Promise<void>;
}

const fakeChannels = new Map<string, FakeChannel>();
const sentTo: string[] = [];

class FakeClient {
  user = { setPresence: () => undefined, tag: 'herald#0001' };
  guilds = { fetch: async () => new Map() };
  channels = {
    fetch: async (channelId: string) => {
      const channel = fakeChannels.get(channelId);
      if (!channel) {
        throw new Error('Unknown channel');
      }
      return channel;
    },
  };
  ready = false;
  once(): this {
    return this;
  }
  on(): this {
    return this;
  }
  async login(): Promise<string> {
    this.ready = true;
    return 'fake-token';
  }
  isReady(): boolean {
    return this.ready;
  }
  async destroy(): Promise<void> {
    return undefined;
  }
}

const fakeDiscordJs = new Proxy(realDiscord, {
  get(target, property, receiver) {
    if (property === 'Client') {
      return FakeClient;
    }
    return Reflect.get(target, property, receiver);
  },
});

const originalLoad = Module._load;
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'discord.js') {
    return fakeDiscordJs;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const discord = require('../src/services/discord');

test.after(() => {
  Module._load = originalLoad;
});

function addChannel(id: string, guildId: string | null) {
  fakeChannels.set(id, {
    id,
    guildId,
    isTextBased: () => true,
    send: async () => {
      sentTo.push(id);
    },
  });
}

test('sendMessage refuses a channel that belongs to another guild and logs it', async () => {
  addChannel('same-guild', 'guild-a');
  addChannel('other-guild', 'guild-b');
  addChannel('direct-message', null);

  const allowed = await discord.sendMessage(
    'fake-token',
    'same-guild',
    'hello',
    'guild-a',
    { parse: [] }
  );
  assert.equal(allowed, true);
  assert.deepEqual(sentTo, ['same-guild']);

  const captured: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    captured.push(args.map(String).join(' '));
  };
  try {
    const crossGuild = await discord.sendMessage(
      'fake-token',
      'other-guild',
      'hello',
      'guild-a',
      { parse: [] }
    );
    assert.equal(crossGuild, false);
    const dm = await discord.sendMessage(
      'fake-token',
      'direct-message',
      'hello',
      'guild-a',
      { parse: [] }
    );
    assert.equal(dm, false);
  } finally {
    console.error = originalConsoleError;
  }

  assert.deepEqual(sentTo, ['same-guild']);
  assert.ok(
    captured.some((line) => line.includes('other-guild') && line.includes('guild-a')),
    `expected refusal to be logged, got: ${captured.join('\n')}`
  );
});
