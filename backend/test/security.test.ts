import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import {
  rejectUnsafePaths,
  resolveDedicatedWebSubHost,
  restrictDedicatedWebSubHost,
  sanitizeLogValue,
} from '../src/util/httpSecurity';
import { createWebsubRouter, verifyHubSignature } from '../src/routes/websub';
import {
  clearPendingIntents,
  computeLeaseExpiry,
  isVerificationAllowed,
  parseTopicChannelId,
  recordPendingIntent,
} from '../src/services/websub';
import { decodeHtmlEntities, parseFeedEntries, sanitizeYouTubeLink } from '../src/services/feed';
import { extractTemplateMentions, renderTemplate, sanitizeFeedText } from '../src/services/notifier';
import { isAllowedYouTubeUrl, resolveChannel } from '../src/services/youtube';
import { SourceRow } from '../src/database/db';

const TEST_CHANNEL_ID = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';
const TEST_TOPIC = `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${TEST_CHANNEL_ID}`;
const TEST_VERIFY_TOKEN = 'test-verify-token-secret-value';
const TEST_HMAC_SECRET = 'test-hmac-secret-value';

interface RawHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendRawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
  }
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method || 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function buildTestApp(options: {
  dedicatedHost?: string | null;
  monitoredChannels?: Set<string>;
  onVerified?: (channelId: string, mode: string, leaseSeconds: number | null) => void;
  onFanOut?: (channelId: string, title: string, link: string, videoId: string) => void;
}) {
  const monitored = options.monitoredChannels ?? new Set([TEST_CHANNEL_ID]);
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
  app.use(rejectUnsafePaths);
  app.use(restrictDedicatedWebSubHost(() => options.dedicatedHost ?? null));

  const websubRouter = createWebsubRouter({
    isVerificationAllowed: (mode, channelId) =>
      isVerificationAllowed(mode, channelId, (id) => monitored.has(id)),
    recordVerification: (channelId, mode, leaseSeconds) => {
      options.onVerified?.(channelId, mode, leaseSeconds);
    },
    findSource: (channelId) =>
      monitored.has(channelId)
        ? ({
            id: 'src-1',
            channel_id: channelId,
            title: 'Example Creator',
            subscription_state: 'verified',
            lease_expires_at: null,
            last_subscribed_at: null,
            last_verified_at: null,
            last_push_at: null,
            last_polled_at: null,
            last_error: null,
            created_at: new Date().toISOString(),
          } as SourceRow)
        : undefined,
    recordPushDelivery: () => undefined,
    fanOut: async (channelId, entry) => {
      options.onFanOut?.(channelId, entry.title, entry.link, entry.videoId);
      return { sent: 1, duplicates: 0, failed: 0, unconfigured: 0 };
    },
  });

  app.use('/api/websub', websubRouter);
  app.get('/api/status', (_req, res) => res.json({ status: 'ok' }));
  app.get('/api/guilds', (_req, res) => res.json({ guilds: [] }));
  app.get('/api/health', (_req, res) => res.type('text/plain').send('ok'));
  app.get('/', (_req, res) => res.type('text/html').send('<div id="root"></div>'));
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = Number(err?.status || err?.statusCode) || 500;
    if (status >= 500) {
      res.status(500).json({ error: 'Internal server error' });
      return;
    }
    const message =
      status === 413
        ? 'Payload too large'
        : status === 415
        ? 'Unsupported content encoding'
        : 'Bad request';
    res.status(status).json({ error: message });
  });

  return app;
}

async function withServer(
  app: express.Application,
  fn: (port: number) => Promise<void>
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await fn(address.port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('path hygiene rejects traversal, encoded slashes, backslashes, and double slashes', async () => {
  const app = buildTestApp({ dedicatedHost: 'youtube-bot-hook.example.test' });
  await withServer(app, async (port) => {
    const unsafePaths = [
      '/api/websub/../guilds',
      '/api/websub/../../api/status',
      '/api/websub/%2e%2e/guilds',
      '/api/websub/%2E%2E%2Fstatus',
      '/api/websub/..\\guilds',
      '/api/websub/%2e%2e%5cguilds',
      '//api/guilds',
      '/api//websub/callback',
      '/api/websub/./callback',
      '/api/websub/callback%00',
      '/api/websub/%ZZ',
    ];

    for (const p of unsafePaths) {
      const res = await sendRawRequest(port, {
        path: p,
        headers: { host: 'youtube-bot-hook.example.test' },
      });
      assert.equal(res.status, 400, `Expected 400 for ${p}, got ${res.status}`);
    }
  });
});

test('dedicated WebSub host isolates /api/websub/callback from dashboard and API routes', async () => {
  assert.equal(
    resolveDedicatedWebSubHost({ WEBSUB_CALLBACK_BASE_URL: 'https://hook.example.test' }),
    'hook.example.test'
  );
  assert.equal(
    resolveDedicatedWebSubHost({
      WEBSUB_CALLBACK_BASE_URL: 'https://shared.example.test',
      PUBLIC_BASE_URL: 'https://shared.example.test',
    }),
    null
  );
  assert.equal(
    resolveDedicatedWebSubHost({ WEBSUB_CALLBACK_BASE_URL: 'http://localhost:8080' }),
    null
  );

  const app = buildTestApp({ dedicatedHost: 'hook.example.test' });
  await withServer(app, async (port) => {
    for (const blockedPath of [
      '/',
      '/api/status',
      '/api/guilds',
      '/api/health',
      '/api/websub/other',
      '/api/websub/callback/extra',
    ]) {
      const res = await sendRawRequest(port, {
        path: blockedPath,
        headers: { host: 'hook.example.test' },
      });
      assert.equal(res.status, 404, `Expected 404 on hook host for ${blockedPath}, got ${res.status}`);
    }

    const deleteRes = await sendRawRequest(port, {
      method: 'DELETE',
      path: '/api/websub/callback',
      headers: { host: 'hook.example.test' },
    });
    assert.equal(deleteRes.status, 404);

    // Non-dedicated LAN host still reaches dashboard & API normally.
    const lanStatus = await sendRawRequest(port, {
      path: '/api/status',
      headers: { host: '192.0.2.10:8080' },
    });
    assert.equal(lanStatus.status, 200);

    // Unknown subpath under /api/websub on LAN host terminates at 404 inside router.
    const lanSub = await sendRawRequest(port, {
      path: '/api/websub/unknown',
      headers: { host: '192.0.2.10:8080' },
    });
    assert.equal(lanSub.status, 404);
  });
});

test('GET /api/websub/callback enforces token, mode, challenge syntax, topic, and subscription intent', async () => {
  const prevToken = process.env.WEBSUB_VERIFY_TOKEN;
  process.env.WEBSUB_VERIFY_TOKEN = TEST_VERIFY_TOKEN;
  clearPendingIntents();

  const recorded: Array<{ channelId: string; mode: string; leaseSeconds: number | null }> = [];
  const app = buildTestApp({
    dedicatedHost: 'hook.example.test',
    onVerified: (channelId, mode, leaseSeconds) =>
      recorded.push({ channelId, mode, leaseSeconds }),
  });

  try {
    await withServer(app, async (port) => {
      const headers = { host: 'hook.example.test' };

      // Wrong token -> 403
      const badToken = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=subscribe&hub.topic=${encodeURIComponent(TEST_TOPIC)}&hub.challenge=abc123&hub.verify_token=wrong`,
        headers,
      });
      assert.equal(badToken.status, 403);
      assert.equal(badToken.headers['cache-control'], 'no-store');
      assert.match(String(badToken.headers['content-security-policy']), /sandbox/);

      // Query param object/array injection -> never 500
      const objQuery = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=subscribe&hub.topic=${encodeURIComponent(TEST_TOPIC)}&hub.challenge[toString]=1&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(objQuery.status, 400);

      // HTML / markup characters in challenge -> 400 (never reflected)
      const markupChallenge = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=subscribe&hub.topic=${encodeURIComponent(TEST_TOPIC)}&hub.challenge=${encodeURIComponent('<b>hello</b>')}&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(markupChallenge.status, 400);
      assert.ok(!markupChallenge.body.includes('<b>'));

      // Invalid mode -> 400
      const badMode = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=denied&hub.topic=${encodeURIComponent(TEST_TOPIC)}&hub.challenge=abc123&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(badMode.status, 400);

      // Foreign topic URL -> 400
      const foreignTopic = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=subscribe&hub.topic=${encodeURIComponent(`https://example.invalid/?channel_id=${TEST_CHANNEL_ID}`)}&hub.challenge=abc123&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(foreignTopic.status, 400);

      // Unmonitored YouTube channel -> 404
      const unwatched = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=subscribe&hub.topic=${encodeURIComponent('https://www.youtube.com/xml/feeds/videos.xml?channel_id=UCzzzzzzzzzzzzzzzzzzzzzz')}&hub.challenge=abc123&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(unwatched.status, 404);

      // Unsolicited unsubscribe for monitored channel -> 404
      const unsolicitedUnsub = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=unsubscribe&hub.topic=${encodeURIComponent(TEST_TOPIC)}&hub.challenge=abc123&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(unsolicitedUnsub.status, 404);

      // Valid subscribe for monitored channel -> 200 text/plain
      const validSub = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=subscribe&hub.topic=${encodeURIComponent(TEST_TOPIC)}&hub.challenge=challenge_Token-123&hub.lease_seconds=432000&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(validSub.status, 200);
      assert.equal(validSub.body, 'challenge_Token-123');
      assert.match(String(validSub.headers['content-type']), /^text\/plain/i);
      assert.equal(validSub.headers['x-content-type-options'], 'nosniff');

      // Pending unsubscribe intent allows exactly one confirmation, then rejects replay
      recordPendingIntent('unsubscribe', TEST_CHANNEL_ID);
      const validUnsub = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=unsubscribe&hub.topic=${encodeURIComponent(TEST_TOPIC)}&hub.challenge=unsub_456&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(validUnsub.status, 200);
      assert.equal(validUnsub.body, 'unsub_456');

      const replayUnsub = await sendRawRequest(port, {
        path: `/api/websub/callback?hub.mode=unsubscribe&hub.topic=${encodeURIComponent(TEST_TOPIC)}&hub.challenge=unsub_456&hub.verify_token=${TEST_VERIFY_TOKEN}`,
        headers,
      });
      assert.equal(replayUnsub.status, 404);
    });

    assert.equal(recorded.length, 2);
  } finally {
    clearPendingIntents();
    if (prevToken === undefined) delete process.env.WEBSUB_VERIFY_TOKEN;
    else process.env.WEBSUB_VERIFY_TOKEN = prevToken;
  }
});

test('POST /api/websub/callback verifies exact raw HMAC, rejects mismatched algorithms, gzip, and oversized bodies', async () => {
  const prevSecret = process.env.WEBSUB_SECRET;
  process.env.WEBSUB_SECRET = TEST_HMAC_SECRET;

  const delivered: Array<{ channelId: string; title: string; link: string; videoId: string }> = [];
  const app = buildTestApp({
    dedicatedHost: 'hook.example.test',
    onFanOut: (channelId, title, link, videoId) =>
      delivered.push({ channelId, title, link, videoId }),
  });

  const sampleFeed = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
  <link rel="self" href="${TEST_TOPIC}"/>
  <entry>
    <yt:videoId>dQw4w9WgXcQ</yt:videoId>
    <yt:channelId>${TEST_CHANNEL_ID}</yt:channelId>
    <title>New Upload — café</title>
    <link rel="alternate" href="https://phishing.example.invalid/watch?v=dQw4w9WgXcQ"/>
    <author><name>Creator</name></author>
  </entry>
</feed>`,
    'utf8'
  );

  const sha256Sig = `sha256=${crypto.createHmac('sha256', TEST_HMAC_SECRET).update(sampleFeed).digest('hex')}`;
  const sha1Sig = `sha1=${crypto.createHmac('sha1', TEST_HMAC_SECRET).update(sampleFeed).digest('hex')}`;

  try {
    // Direct signature unit assertions
    assert.equal(verifyHubSignature(sampleFeed, TEST_HMAC_SECRET, { sha256: sha256Sig }), 'valid');
    assert.equal(verifyHubSignature(sampleFeed, TEST_HMAC_SECRET, { sha1: sha1Sig }), 'valid');
    assert.equal(
      verifyHubSignature(sampleFeed, TEST_HMAC_SECRET, { sha256: sha1Sig }),
      'invalid',
      'X-Hub-Signature-256 must not accept sha1= digests'
    );
    assert.equal(
      verifyHubSignature(sampleFeed, TEST_HMAC_SECRET, { sha1: 'md5=0000' }),
      'invalid'
    );

    await withServer(app, async (port) => {
      const baseHeaders = {
        host: 'hook.example.test',
        'content-type': 'application/atom+xml',
      };

      // Unsigned -> 403
      const unsigned = await sendRawRequest(port, {
        method: 'POST',
        path: '/api/websub/callback',
        headers: baseHeaders,
        body: sampleFeed,
      });
      assert.equal(unsigned.status, 403);

      // Mismatched header/algorithm -> 403
      const mismatched = await sendRawRequest(port, {
        method: 'POST',
        path: '/api/websub/callback',
        headers: { ...baseHeaders, 'x-hub-signature-256': sha1Sig },
        body: sampleFeed,
      });
      assert.equal(mismatched.status, 403);

      // Empty body without Content-Length and validly signed -> 400 (never "[object Object]")
      const emptySig = `sha256=${crypto.createHmac('sha256', TEST_HMAC_SECRET).update(Buffer.alloc(0)).digest('hex')}`;
      const emptySigned = await sendRawRequest(port, {
        method: 'POST',
        path: '/api/websub/callback',
        headers: { host: 'hook.example.test', 'x-hub-signature-256': emptySig },
      });
      assert.equal(emptySigned.status, 400);

      // Compressed body rejected before HMAC (inflate: false) -> 415
      const gzBody = zlib.gzipSync(sampleFeed);
      const gzRes = await sendRawRequest(port, {
        method: 'POST',
        path: '/api/websub/callback',
        headers: { ...baseHeaders, 'content-encoding': 'gzip', 'x-hub-signature-256': sha256Sig },
        body: gzBody,
      });
      assert.equal(gzRes.status, 415);

      // Oversized body (> 256kb) -> 413
      const bigBody = Buffer.alloc(300 * 1024, 'a');
      const bigRes = await sendRawRequest(port, {
        method: 'POST',
        path: '/api/websub/callback',
        headers: { ...baseHeaders, 'x-hub-signature-256': sha256Sig },
        body: bigBody,
      });
      assert.equal(bigRes.status, 413);

      // Valid SHA-256 signed push -> 204, non-YouTube link replaced with canonical watch URL
      const okSha256 = await sendRawRequest(port, {
        method: 'POST',
        path: '/api/websub/callback',
        headers: { ...baseHeaders, 'x-hub-signature-256': sha256Sig },
        body: sampleFeed,
      });
      assert.equal(okSha256.status, 204);

      // Valid SHA-1 signed push (Google hub compatibility) -> 204
      const okSha1 = await sendRawRequest(port, {
        method: 'POST',
        path: '/api/websub/callback',
        headers: { ...baseHeaders, 'x-hub-signature': sha1Sig },
        body: sampleFeed,
      });
      assert.equal(okSha1.status, 204);

      // Give async post-response fanOut a tick to complete
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(delivered.length, 2);
      assert.equal(delivered[0].link, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      assert.equal(delivered[0].title, 'New Upload — café');

      // Missing secret does not leak env var name
      delete process.env.WEBSUB_SECRET;
      const misconf = await sendRawRequest(port, {
        method: 'POST',
        path: '/api/websub/callback',
        headers: baseHeaders,
        body: sampleFeed,
      });
      assert.equal(misconf.status, 500);
      assert.ok(!misconf.body.includes('WEBSUB_SECRET'));
    });
  } finally {
    if (prevSecret === undefined) delete process.env.WEBSUB_SECRET;
    else process.env.WEBSUB_SECRET = prevSecret;
  }
});

test('lease clamping, topic validation, and log sanitization handle adversarial inputs', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  // Huge lease must not throw RangeError and must clamp to 30 days
  const maxExpiry = computeLeaseExpiry(1e20, now);
  assert.equal(maxExpiry, new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString());
  // Tiny lease clamps to 60s
  const minExpiry = computeLeaseExpiry(1, now);
  assert.equal(minExpiry, new Date(now + 60 * 1000).toISOString());

  assert.equal(parseTopicChannelId(TEST_TOPIC), TEST_CHANNEL_ID);
  assert.equal(parseTopicChannelId('http://www.youtube.com/xml/feeds/videos.xml?channel_id=' + TEST_CHANNEL_ID), null);
  assert.equal(parseTopicChannelId('https://evil.example/xml/feeds/videos.xml?channel_id=' + TEST_CHANNEL_ID), null);

  const sanitized = sanitizeLogValue('line1\r\nFAKE LOG ENTRY\t' + 'x'.repeat(200), 40);
  assert.ok(!sanitized.includes('\n') && !sanitized.includes('\r'));
  assert.ok(sanitized.length <= 41);
});

test('feed parser resists entity crashes, ReDoS, invalid video IDs, and phishing links', () => {
  // Out-of-range and surrogate numeric entities must not throw RangeError
  assert.equal(decodeHtmlEntities('&#9999999; &#x110000; &#55296; &amp;'), '&#9999999; &#x110000; &#55296; &');

  assert.equal(
    sanitizeYouTubeLink('https://evil.example/phish', 'dQw4w9WgXcQ'),
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  );
  assert.equal(
    sanitizeYouTubeLink('javascript:alert(1)', 'dQw4w9WgXcQ'),
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  );
  assert.equal(
    sanitizeYouTubeLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ'),
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  );

  // Pathological unclosed tags and repeated link attributes finish quickly (no ReDoS)
  const start = Date.now();
  const pathological =
    '<link ' + 'rel="alternate" '.repeat(5000) + '>' + '<entry>'.repeat(5000);
  const parsed = parseFeedEntries(pathological);
  assert.equal(parsed.length, 0);
  assert.ok(Date.now() - start < 500, 'Feed parsing took too long on pathological input');

  // Invalid videoId entries are discarded
  const badIdFeed = `<feed><entry><yt:channelId>${TEST_CHANNEL_ID}</yt:channelId><yt:videoId>bad id @everyone</yt:videoId><title>hi</title></entry></feed>`;
  assert.equal(parseFeedEntries(badIdFeed).length, 0);
});

test('Discord notifier neutralizes feed mentions while preserving template role/user mentions', () => {
  const template = '<@&111111111111111111> <@222222222222222222> {title} by {channel} - {link}';
  const mentions = extractTemplateMentions(template);
  assert.deepEqual(mentions, {
    parse: [],
    users: ['222222222222222222'],
    roles: ['111111111111111111'],
  });

  const rendered = renderTemplate(
    template,
    {
      channelId: TEST_CHANNEL_ID,
      videoId: 'dQw4w9WgXcQ',
      title: 'Check @everyone @here <@&999999999999999999> <@888888888888888888>',
      link: 'https://evil.example/fake',
      author: 'Evil @everyone',
      published: '2026-01-01T00:00:00Z',
      updated: '2026-01-01T00:00:00Z',
    },
    'Channel @here'
  );

  // Template's own mentions stay intact
  assert.ok(rendered.startsWith('<@&111111111111111111> <@222222222222222222> '));
  // Untrusted mentions are broken with zero-width spaces
  assert.ok(!rendered.includes('@everyone'));
  assert.ok(!rendered.includes('@here'));
  assert.ok(!rendered.includes('<@&999999999999999999>'));
  assert.ok(!rendered.includes('<@888888888888888888>'));
  // Phishing link replaced
  assert.ok(rendered.endsWith('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
  assert.equal(sanitizeFeedText('@everyone'), '@\u200beveryone');
});

test('YouTube channel resolver rejects non-YouTube URLs (SSRF guard)', async () => {
  assert.equal(isAllowedYouTubeUrl('https://www.youtube.com/@mkbhd'), true);
  assert.equal(isAllowedYouTubeUrl('https://youtu.be/dQw4w9WgXcQ'), true);
  assert.equal(isAllowedYouTubeUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedYouTubeUrl('http://127.0.0.1:8080/api/status'), false);
  assert.equal(isAllowedYouTubeUrl('https://youtube.com.evil.example/@test'), false);
  assert.equal(await resolveChannel('http://127.0.0.1:8080/api/status'), null);
});
