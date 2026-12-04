# Production foundation: first implementation

This change keeps the existing YouTube room protocol and database permissions.

## Implemented

- Stop playback polling and late callbacks after leaving, including leaving during the initial request or membership renewal. Queued commands cannot send after closure.
- Share concurrent playback reads and recoveries. Renew named membership before foreground/network playback recovery. Recover again after a socket reconnect.
- Reconcile playback every 30 seconds when subscribed and every five seconds when disconnected. Membership heartbeat runs every 15 seconds, within the server's 75-second lease. Chat still refreshes immediately on Realtime inserts.
- Add a trailing snapshot read when an event overtakes a read, so coalescing cannot leave an old queue behind.
- Set transport text from subscription state rather than from a successful polling response.
- Keep the mobile YouTube viewport at least 200px high.
- Add invitation-focused landing layout and native sharing with clipboard fallback.
- Recover from render/lazy-chunk failures with a reload screen that preserves the invitation URL. Explain network failures without exposing browser exception text.
- Add GitHub Actions test/build/dependency-audit checks.
- Add Vercel response headers: nosniff, denied embedding of Baithak, origin-preserving referrers and a permissions policy. CSP is **report-only** pending browser verification of third-party origins. It is not an enforced XSS defense yet.

## Validation

Run `npm ci`, `npm test`, `npm run build`, and `npm audit --audit-level=high`.
The added session tests cover teardown during in-flight work, deduplication, membership-first recovery, healthy/degraded timer behavior, delayed events, queued commands, stale host authority and trailing queue reconciliation.

Test the deployed frontend on Android and iPhone, including blocked autoplay, voice permissions, native sharing cancellation, and a 320px viewport. Backend and real-network testing is required before treating this as a production release.

## Backend availability blocker

On 4 December 2026, restoring Baithak (`srdiobwssgiuwenbmxvd`) was refused because the account has two active free projects. The owner authorized pausing Khwaish (`cujojmczwfgyjzpympby`) to free the slot. Supabase refused that pause with:

> Cannot pause project while it is currently hibernating. Please reach out to support.

A database connection check timed out. Rechecking metadata still reported ACTIVE_HEALTHY, but a subsequent pause returned the same hibernation error. No other project was paused or deleted, no paid plan was selected, and no database schema or data was changed.

The platform state must be resolved through Supabase before restoring Baithak. Then verify installed schema/RLS, anonymous authentication, room admission, chat, host transfer, voice, room expiry, and cleanup scheduling. Keep the existing Google key restricted to authorized origins and YouTube Data API.

## Remaining before broad launch

Server-enforced abuse limits and protected signup; authorized ephemeral Broadcast; lower signal polling; moderation and invite revocation; monitored retention cleanup; real Supabase concurrency tests; browser E2E and load tests; and SFU/TURN deployment before increasing room size.

The voice mesh remains capped at six participants. This change adds no paid API dependencies and makes no claim of 20–50-person readiness.
