import express, { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { SourceRow, getDatabase } from '../database/db';
import { FeedEntry, extractTopicChannelId, parseFeedEntries } from '../services/feed';
import { FanoutResult, fanOut } from '../services/notifier';
import {
  isVerificationAllowed,
  parseTopicChannelId,
  recordPushDelivery,
  recordVerification,
} from '../services/websub';
import { sanitizeLogValue } from '../util/httpSecurity';
import { createLogger } from '../util/logger';

const log = createLogger('websub-cb');

const WEBSUB_MAX_BODY_SIZE = process.env.WEBSUB_MAX_BODY_SIZE || '256kb';
const MAX_PUSH_ENTRIES = 15;
const CHALLENGE_RE = /^[A-Za-z0-9._~+/=-]{1,512}$/;
const SHA256_SIG_RE = /^sha256=([0-9a-f]{64})$/i;
const SHA1_SIG_RE = /^sha1=([0-9a-f]{40})$/i;

let lastPushAt: string | null = null;

export function getLastPushAt(): string | null {
  return lastPushAt;
}

function singleQueryParam(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Constant-time equality over fixed-size SHA-256 digests so comparison timing
 * does not even reveal the expected token's byte length.
 */
export function timingSafeTokenEqual(expected: string, received: string): boolean {
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const receivedDigest = crypto.createHash('sha256').update(received, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, receivedDigest);
}

export type SignatureCheckResult = 'valid' | 'missing' | 'invalid';

/**
 * Verifies the hub's HMAC over the exact raw request bytes.
 * - X-Hub-Signature-256 must carry a sha256=<64-hex> digest.
 * - X-Hub-Signature may carry sha256=<64-hex> or sha1=<40-hex> (Google's
 *   pubsubhubbub.appspot.com hub still signs with HMAC-SHA1).
 */
export function verifyHubSignature(
  raw: Buffer,
  secret: string,
  headers: { sha256?: string | string[]; sha1?: string | string[] }
): SignatureCheckResult {
  if (Array.isArray(headers.sha256) || Array.isArray(headers.sha1)) {
    return 'invalid';
  }

  const sha256Header = headers.sha256?.trim() || '';
  const sha1Header = headers.sha1?.trim() || '';

  if (sha256Header) {
    const match = sha256Header.match(SHA256_SIG_RE);
    if (!match) {
      return 'invalid';
    }
    const expected = crypto.createHmac('sha256', secret).update(raw).digest();
    const received = Buffer.from(match[1], 'hex');
    return crypto.timingSafeEqual(expected, received) ? 'valid' : 'invalid';
  }

  if (sha1Header) {
    const sha256Match = sha1Header.match(SHA256_SIG_RE);
    if (sha256Match) {
      const expected = crypto.createHmac('sha256', secret).update(raw).digest();
      const received = Buffer.from(sha256Match[1], 'hex');
      return crypto.timingSafeEqual(expected, received) ? 'valid' : 'invalid';
    }
    const sha1Match = sha1Header.match(SHA1_SIG_RE);
    if (sha1Match) {
      const expected = crypto.createHmac('sha1', secret).update(raw).digest();
      const received = Buffer.from(sha1Match[1], 'hex');
      return crypto.timingSafeEqual(expected, received) ? 'valid' : 'invalid';
    }
    return 'invalid';
  }

  return 'missing';
}

export interface WebSubRouterDeps {
  isVerificationAllowed: (mode: 'subscribe' | 'unsubscribe', channelId: string) => boolean;
  recordVerification: (channelId: string, mode: string, leaseSeconds: number | null) => void;
  findSource: (channelId: string) => SourceRow | undefined;
  recordPushDelivery: (channelId: string) => void;
  fanOut: (
    youtubeChannelId: string,
    entry: FeedEntry,
    sourceTitle: string | null,
    source: 'websub'
  ) => Promise<FanoutResult>;
}

const defaultDeps: WebSubRouterDeps = {
  isVerificationAllowed: (mode, channelId) => isVerificationAllowed(mode, channelId),
  recordVerification,
  findSource: (channelId) =>
    getDatabase()
      .prepare('SELECT * FROM youtube_sources WHERE channel_id = ? LIMIT 1')
      .get(channelId) as SourceRow | undefined,
  recordPushDelivery,
  fanOut,
};

export function createWebsubRouter(overrides: Partial<WebSubRouterDeps> = {}): Router {
  const deps: WebSubRouterDeps = { ...defaultDeps, ...overrides };
  const router = Router();

  // GET is the hub's subscription verification handshake.
  router.get('/callback', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

    const expectedToken = process.env.WEBSUB_VERIFY_TOKEN?.trim();
    if (!expectedToken) {
      log.error('WEBSUB_VERIFY_TOKEN is not set');
      return res.status(500).type('text/plain').send('Server misconfigured');
    }

    const verifyToken = singleQueryParam(req.query['hub.verify_token']);
    const mode = singleQueryParam(req.query['hub.mode']);
    const topic = singleQueryParam(req.query['hub.topic']);
    const challenge = singleQueryParam(req.query['hub.challenge']);
    const leaseRaw = singleQueryParam(req.query['hub.lease_seconds']);

    if (!verifyToken || !timingSafeTokenEqual(expectedToken, verifyToken)) {
      log.warn(`Rejected verification with bad token for topic ${sanitizeLogValue(topic || '')}`);
      return res.status(403).type('text/plain').send('Invalid verify token');
    }

    if (mode !== 'subscribe' && mode !== 'unsubscribe') {
      log.warn(`Rejected verification with invalid mode ${sanitizeLogValue(mode || '')}`);
      return res.status(400).type('text/plain').send('Invalid mode');
    }

    if (!challenge || !CHALLENGE_RE.test(challenge)) {
      log.warn('Rejected verification with missing or invalid challenge');
      return res.status(400).type('text/plain').send('Invalid challenge');
    }

    const channelId = topic ? parseTopicChannelId(topic) : null;
    if (!channelId) {
      log.warn(`Rejected verification with invalid topic ${sanitizeLogValue(topic || '')}`);
      return res.status(400).type('text/plain').send('Invalid topic');
    }

    if (!deps.isVerificationAllowed(mode, channelId)) {
      log.warn(`Rejected unsolicited ${mode} verification for ${sanitizeLogValue(channelId)}`);
      return res.status(404).type('text/plain').send('Unknown subscription');
    }

    const parsedLease = leaseRaw && /^\d+$/.test(leaseRaw) ? Number(leaseRaw) : null;
    const leaseSeconds = parsedLease !== null && Number.isFinite(parsedLease) && parsedLease > 0
      ? parsedLease
      : null;

    // Recording the hub's own lease length is what lets the renewal loop act
    // before expiry instead of on a blind timer.
    deps.recordVerification(channelId, mode, leaseSeconds);

    log.info(
      `Verified ${mode} for ${channelId}${leaseSeconds ? ` (lease ${leaseSeconds}s)` : ''}`
    );
    return res.status(200).type('text/plain; charset=utf-8').send(challenge);
  });

  // POST carries the Atom payload for a new (or edited) upload.
  router.post(
    '/callback',
    express.raw({ type: () => true, limit: WEBSUB_MAX_BODY_SIZE, inflate: false }),
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const secret = process.env.WEBSUB_SECRET?.trim();
        if (!secret) {
          log.error('WEBSUB_SECRET is not set');
          return res.status(500).json({ error: 'Server misconfigured' });
        }

        // HMAC must be computed over the exact bytes received, so the body stays
        // a Buffer rather than a charset-decoded string.
        const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

        const sigStatus = verifyHubSignature(raw, secret, {
          sha256: req.headers['x-hub-signature-256'],
          sha1: req.headers['x-hub-signature'],
        });
        if (sigStatus === 'missing') {
          log.warn('Rejected push without a signature header');
          return res.status(403).json({ error: 'Missing signature' });
        }
        if (sigStatus === 'invalid') {
          log.warn('Rejected push with an invalid signature');
          return res.status(403).json({ error: 'Invalid signature' });
        }

        if (raw.length === 0) {
          return res.status(400).json({ error: 'Empty payload' });
        }

        // Acknowledge before doing any work: the hub gives callbacks a short
        // timeout and counts a slow response as a delivery failure.
        res.status(204).send();
        lastPushAt = new Date().toISOString();

        const payload = raw.toString('utf8');
        const entries = parseFeedEntries(payload, MAX_PUSH_ENTRIES);
        if (entries.length === 0) {
          return;
        }

        const seen = new Set<string>();
        const topicChannelId = extractTopicChannelId(payload);

        for (const entry of entries) {
          const key = `${entry.channelId}:${entry.videoId}`;
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);

          // Match on the entry's channelId, then fall back to the subscription
          // topic's channelId (collaboration videos credit a collaborator rather
          // than the channel we actually subscribed to).
          let source = deps.findSource(entry.channelId);
          if (!source && topicChannelId && topicChannelId !== entry.channelId) {
            source = deps.findSource(topicChannelId);
            if (source) {
              log.info(
                `Matched ${entry.videoId} via topic channel ${topicChannelId} (entry said ${entry.channelId})`
              );
            }
          }

          if (!source) {
            log.debug(`Ignoring ${entry.videoId} from unmonitored channel ${entry.channelId}`);
            continue;
          }

          // Record delivery before the dedupe check: a repeat push for a video we
          // already have still proves the subscription is live.
          deps.recordPushDelivery(source.channel_id);

          // One upload, every guild watching that creator.
          const result = await deps.fanOut(source.channel_id, entry, source.title, 'websub');
          if (result.sent > 0) {
            log.info(`Fanned ${entry.videoId} out to ${result.sent} guild(s)`);
          }
        }
      } catch (error) {
        log.error('Callback processing failed', error);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to process webhook' });
        }
      }
    }
  );

  // Never let unmatched paths under /api/websub fall through to static files or
  // other Express middleware.
  router.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  return router;
}

export const websubRouter = createWebsubRouter();
