# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.0.5] — 2026-12-22

### Security
- A notification channel must belong to the server it is saved for, and herald
  checks again before posting. Someone managing one server could make the bot
  post in another by saving that server's channel ID.
- With Discord login on, the status page and its **Poll now** and **Resubscribe all**
  actions only cover servers you manage. Any signed-in user could read every
  server's subscriptions and post history, and trigger those actions for all.

### Fixed
- A post that failed to reach Discord is always retried. The feed cache could
  hide the upload from later polls if YouTube sent cache headers; it is gone.
- Push delivery that breaks after having worked is now noticed: the channel is
  marked `degraded` and re-subscribed, at most every six hours. Before, one
  push ever received hid the problem for good.
- A failed **Test** no longer removes the video from history, which made the
  next poll announce it as new.
- "Last push" on the status page survives a restart, and is per server.

### Changed
- CI runs the backend tests.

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
