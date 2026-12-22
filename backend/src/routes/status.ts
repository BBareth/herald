import { Router, Request, Response } from 'express';
import { SourceRow, getBotToken, getDatabase } from '../database/db';
import { connectedAs, isConnected } from '../services/discord';
import {
  getLastSweepAt,
  getCallbackUrl,
  syncSubscriptions,
  websubConfigured,
} from '../services/websub';
import { getPollerStatus, pollAllSources } from '../services/poller';
import { lastNotificationAt } from '../services/notifier';
import { getLastPushAt } from './websub';
import { authEnabled, mayManageGuild } from '../services/auth';

export const statusRouter = Router();

const startedAt = Date.now();

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

// null means unrestricted (login disabled); an empty list means no guilds at
// all, which must not fall back to querying everything.
function sourcesForGuilds(guildIds: string[] | null): SourceRow[] {
  const db = getDatabase();
  if (guildIds === null) {
    return db.prepare('SELECT * FROM youtube_sources').all() as SourceRow[];
  }
  if (guildIds.length === 0) {
    return [];
  }
  return db
    .prepare(
      `SELECT DISTINCT s.* FROM youtube_sources s
       JOIN watches w ON w.source_id = s.id
       WHERE w.guild_id IN (${placeholders(guildIds.length)})`
    )
    .all(...guildIds) as SourceRow[];
}

function recentForGuilds(guildIds: string[] | null): unknown[] {
  const db = getDatabase();
  if (guildIds === null) {
    return db
      .prepare(
        `SELECT v.video_id, v.title, v.source, v.sent_at, s.title AS channel_title
         FROM video_history v
         JOIN watches w ON w.id = v.watch_id
         JOIN youtube_sources s ON s.id = w.source_id
         WHERE v.source != 'baseline'
         ORDER BY v.sent_at DESC LIMIT 15`
      )
      .all() as unknown[];
  }
  if (guildIds.length === 0) {
    return [];
  }
  return db
    .prepare(
      `SELECT v.video_id, v.title, v.source, v.sent_at, s.title AS channel_title
       FROM video_history v
       JOIN watches w ON w.id = v.watch_id
       JOIN youtube_sources s ON s.id = w.source_id
       WHERE v.source != 'baseline' AND w.guild_id IN (${placeholders(guildIds.length)})
       ORDER BY v.sent_at DESC LIMIT 15`
    )
    .all(...guildIds) as unknown[];
}

function latestPushAt(sources: SourceRow[]): string | null {
  let latest: number | null = null;
  for (const source of sources) {
    if (!source.last_push_at) {
      continue;
    }
    const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(source.last_push_at)
      ? `${source.last_push_at.replace(' ', 'T')}Z`
      : source.last_push_at;
    const at = Date.parse(iso);
    if (!Number.isNaN(at) && (latest === null || at > latest)) {
      latest = at;
    }
  }
  return latest === null ? null : new Date(latest).toISOString();
}

// A single view of "is this thing actually working?". The failure this project
// was built around — every WebSub lease silently expiring — was invisible until
// you went and asked Google's hub directly.
statusRouter.get('/', (req: Request, res: Response) => {
  const db = getDatabase();
  const now = Date.now();

  // Scoped to one server when asked, so a server admin sees only their own.
  const requestedGuildId = typeof req.query.guildId === 'string' ? req.query.guildId : null;
  const authOn = authEnabled();

  // With login enabled every request is restricted to guilds the caller may
  // manage; without a guildId that means all their manageable guilds, never
  // every server the bot is in.
  let accessGuildIds: string[] | null = null;
  if (authOn) {
    if (requestedGuildId !== null) {
      if (!mayManageGuild(req.user ?? null, requestedGuildId)) {
        return res.status(403).json({ error: 'You do not manage that server' });
      }
      accessGuildIds = [requestedGuildId];
    } else {
      accessGuildIds = req.user?.guildIds ?? [];
    }
  }

  // Sources and recent history keep their existing ?guildId behaviour with
  // login disabled; the other aggregates were global in that mode and stay so.
  const sourceGuildIds = authOn
    ? accessGuildIds
    : requestedGuildId
    ? [requestedGuildId]
    : null;
  const scopedGuildIds = authOn ? accessGuildIds : null;

  const sources = sourcesForGuilds(sourceGuildIds);

  const pushEnabled = websubConfigured();

  const subscriptions = sources.map((source) => {
    const expiresAt = source.lease_expires_at ? Date.parse(source.lease_expires_at) : null;
    const leaseValid = expiresAt !== null && !Number.isNaN(expiresAt) && expiresAt > now;
    const expired = expiresAt !== null && !Number.isNaN(expiresAt) && expiresAt <= now;

    // Derived from evidence rather than the stored label:
    //   active   - a push has actually been delivered
    //   verified - lease is live and the hub confirmed it; nothing uploaded
    //              since to prove delivery, which is normal for a quiet channel
    //   degraded - lease is live but an upload demonstrably bypassed it, even
    //              if an older push was delivered before that
    const state = !pushEnabled
      ? 'polling'
      : leaseValid
      ? source.subscription_state === 'degraded'
        ? 'degraded'
        : source.subscription_state === 'verified'
        ? 'verified'
        : source.last_push_at
        ? 'active'
        : 'verified'
      : expired
      ? 'expired'
      : source.subscription_state || 'unknown';

    return {
      id: source.id,
      channelId: source.channel_id,
      title: source.title || source.channel_id,
      state,
      leaseExpiresAt: source.lease_expires_at,
      lastVerifiedAt: source.last_verified_at,
      lastPushAt: source.last_push_at,
      lastPolledAt: source.last_polled_at,
      lastError: source.last_error,
    };
  });

  const recent = recentForGuilds(sourceGuildIds);

  res.json({
    uptimeSeconds: Math.round((now - startedAt) / 1000),
    authEnabled: authEnabled(),
    discord: {
      connected: isConnected(),
      tag: connectedAs(),
      tokenConfigured: Boolean(getBotToken()),
    },
    websub: {
      enabled: pushEnabled,
      callbackUrl: pushEnabled ? getCallbackUrl() : null,
      lastSweepAt: getLastSweepAt(),
      lastPushAt: scopedGuildIds === null ? getLastPushAt() : latestPushAt(sources),
      healthy: subscriptions.filter(
        (s) => s.state === 'active' || s.state === 'verified' || s.state === 'polling'
      ).length,
      active: subscriptions.filter((s) => s.state === 'active').length,
      degraded: subscriptions.filter((s) => s.state === 'degraded').length,
      total: subscriptions.length,
    },
    poller: getPollerStatus(scopedGuildIds),
    lastNotificationAt: lastNotificationAt(scopedGuildIds),
    subscriptions,
    recent,
  });
});

statusRouter.post('/resubscribe-all', async (req: Request, res: Response) => {
  const guildFilter = authEnabled() ? req.user?.guildIds ?? [] : undefined;
  const result = await syncSubscriptions(true, guildFilter);
  res.json({ success: true, ...result });
});

statusRouter.post('/poll-now', async (req: Request, res: Response) => {
  const guildFilter = authEnabled() ? req.user?.guildIds ?? [] : undefined;
  const result = await pollAllSources(guildFilter);
  res.json({ success: true, ...result });
});
