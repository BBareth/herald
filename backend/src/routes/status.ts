import { Router, Request, Response } from 'express';
import { getBotToken, listSources } from '../database/db';
import { connectedAs, isConnected } from '../services/discord';
import {
  getLastSweepAt,
  getCallbackUrl,
  syncSubscriptions,
  websubConfigured,
} from '../services/websub';
import { getPollerStatus, pollAllSources } from '../services/poller';
import { recentNotifications } from '../services/notifier';
import { authEnabled, mayManageGuild } from '../services/auth';

export const statusRouter = Router();

const startedAt = Date.now();

/** The servers a caller may see: all of them (`null`) while login is off. */
function visibleGuildIds(req: Request): string[] | null {
  return authEnabled() ? req.user?.guildIds ?? [] : null;
}

// A single view of "is this thing actually working?". The failure this project
// was built around — every WebSub lease silently expiring — was invisible until
// you went and asked Google's hub directly.
statusRouter.get('/', (req: Request, res: Response) => {
  const now = Date.now();

  // Scoped to one server when asked, otherwise to every server the caller sees.
  const requested = typeof req.query.guildId === 'string' ? req.query.guildId : null;
  if (requested !== null && !mayManageGuild(req.user ?? null, requested)) {
    return res.status(403).json({ error: 'You do not manage that server' });
  }
  const guildIds = requested !== null ? [requested] : visibleGuildIds(req);

  const sources = listSources(guildIds);
  const recent = recentNotifications(guildIds);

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
      lastPushAt: sources.reduce<string | null>(
        (latest, { last_push_at: at }) => (at && (!latest || at > latest) ? at : latest),
        null
      ),
      healthy: subscriptions.filter(
        (s) => s.state === 'active' || s.state === 'verified' || s.state === 'polling'
      ).length,
      active: subscriptions.filter((s) => s.state === 'active').length,
      degraded: subscriptions.filter((s) => s.state === 'degraded').length,
      total: subscriptions.length,
    },
    poller: getPollerStatus(),
    lastNotificationAt: recent[0]?.sent_at ?? null,
    subscriptions,
    recent,
  });
});

statusRouter.post('/resubscribe-all', async (req: Request, res: Response) => {
  const result = await syncSubscriptions(true, visibleGuildIds(req));
  res.json({ success: true, ...result });
});

statusRouter.post('/poll-now', async (req: Request, res: Response) => {
  const result = await pollAllSources(visibleGuildIds(req));
  res.json({ success: true, ...result });
});
