# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Security
- Saving a notification channel now checks that the channel belongs to that
  Discord server, and sending verifies the channel's server again at delivery
  time, so a manager of one server can no longer make the bot post in another.
- With Discord login enabled, status responses are limited to the servers the
  caller manages: `?guildId=` on another server is refused, and subscriptions,
  recent posts, counts, and last notification/push/poll activity exclude other
  servers. Poll-now and resubscribe-all likewise act only on managed servers.

### Fixed
- Removed the conditional-GET feed cache. A cached `304` could keep the poller
  from retrying an upload whose Discord send had failed, and YouTube does not
  send validators anyway; every poll now reads the full feed.
- Push health now marks a source `degraded` when a missed upload arrives even
  if an earlier push had been delivered, stays degraded until a new push (or
  fresh verification) proves delivery, and re-subscribes with a backoff so it
  cannot loop handshakes every sweep.
- The **Test** button no longer deletes the video's history before posting;
  a failed test leaves history exactly as it was, and a successful one records
  the manual post without consuming the normal dedupe claim.

### Changed
- CI now runs the backend test suite. The job still installs with
  `--ignore-scripts` and rebuilds only `better-sqlite3` so the tests can open
  SQLite without enabling every dependency's install scripts.

## [1.0.4] — 2026-12-16

### Security
- Backend dependencies updated to clear every `npm audit` advisory, among them
  a body-parser denial of service that was reachable without authentication
  through the public WebSub callback.
- Feed text can no longer ping anyone: video titles, authors and channel names
  have their `@` mentions broken, and a message only pings the users and roles
  written into the guild's own template.
- When `WEBSUB_CALLBACK_BASE_URL` names its own host, that host answers only
  `GET`/`POST /api/websub/callback`, so the dashboard API is not reachable
  through it even if the proxy in front lets a request through. Paths with dot
  segments, encoded slashes, backslashes or `//` are refused before routing.
- The verification handshake checks `hub.mode`, accepts only canonical YouTube
  topic URLs, confirms a subscribe only for a monitored channel and an
  unsubscribe only one herald asked for, restricts the echoed challenge, and
  clamps the lease to 60 s – 30 days.
- Push bodies: the signature is checked before anything else, each signature
  header has to name its algorithm correctly, compressed bodies are refused,
  and the limit dropped from 4 MB to 256 KB (`WEBSUB_MAX_BODY_SIZE`).
- The Atom parser no longer throws on invalid numeric entities, uses linear
  scans instead of backtracking regexes, takes at most 15 entries per push and
  keeps only valid video ids and https YouTube links.
- Resolving a channel URL fetches YouTube addresses only and checks every
  redirect hop.
- Error responses no longer echo internal messages or setting names, untrusted
  values are sanitised before they are logged, and the verify token comparison
  no longer depends on its length.

### Added
- Backend test suite (`npm test` in `backend/`).

## [1.0.3] — 2026-09-17

### Changed
- Dependency upgrades, notably better-sqlite3 9 to 13, verified against a real
  database before merging.
- `latest` is now only applied when the tag being published is the newest
  semver in the repository, so re-running an older tag's workflow cannot drag
  it backwards onto a superseded release.
- Dependabot ignores majors for the framework-shaped dependencies (express,
  React, Vite, TypeScript, the Node base image) and for type packages that must
  track a runtime. Those are migrations needing code changes, not bumps.
- `main` is protected: pull requests and passing CI are required.

## [1.0.2] — 2026-09-17

### Added
- A favicon for the dashboard, so the browser tab carries the logo rather than
  the generic default.
- Dependabot for both npm trees, the GitHub Actions workflows, and the base
  images.

### Changed
- The header mark now exists as an SVG asset rather than only as a CSS rule,
  and the README shows it, with a light-background variant.

## [1.0.1] — 2026-09-17

### Fixed
- The pre-1.0 migration silently dropped send history, because the copy was
  guarded on a column that had already been replaced by the time the guard ran.
  An empty history makes the poller treat every video in a feed as new, so
  anything published after a channel was originally added gets re-announced.

## [1.0.0] — 2026-09-17

First public release.

### Added
- Multi-server support. One bot instance serves any number of Discord servers,
  each with its own watched YouTube channels, notification channel, and message
  template.
- Server picker dashboard with Discord server icons and an **Add to server**
  invite link derived from the bot token.
- Optional Discord OAuth login. When configured, each person sees only the
  servers where they hold Manage Server.
- RSS feed poller running alongside WebSub push, so uploads still arrive when
  Google's hub is throttling or has dropped a subscription.
- Subscription health reporting that distinguishes `active` (a push genuinely
  arrived), `verified` (subscribed, nothing uploaded since), `degraded` (an
  upload bypassed a live subscription), and `polling` (push not configured).
- Single container image serving both the API and the dashboard.
- Automatic migration from a pre-1.0 single-server database, preserving send
  history so nothing is re-announced.
