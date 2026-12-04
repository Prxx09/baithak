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

## Backend restored and server guards deployed

On 4 December 2026, the owner paused Khwaish, freeing the second free-project slot. Baithak was restored and reached ACTIVE_HEALTHY. Its installed watch/playlist schema, RLS policies and private function grants were inspected before additive changes.

Applied migrations (filenames match the remote migration versions):

- `supabase/migrations/20261204051925_server_guards.sql`
- `supabase/migrations/20261204052014_maintenance_schedule.sql`

The insert guards run for direct API writes as well as existing checked room RPCs. They preserve membership and sender checks, constrain signal payloads, overwrite forged chat/signal timestamps with server time, and enforce atomic per-identity windows. Private counters have RLS and no guest table/function grants. These guards do not replace protection against mass anonymous signups or distributed attacks.

| Operation | Budget per guest identity |
| --- | --- |
| Create room | 5 per 10 minutes; existing three-open-room cap also applies |
| Join/rejoin | 30 per minute |
| Queue entries | 60 per minute, including playlist imports |
| Chat | 8 per 5 seconds and 60 per minute |
| Activity recipient rows | 100 per 10 seconds |
| Voice recipient rows | 300 per 10 seconds |
| Total signal payload bytes | 2 MiB per 10 seconds |

Recipient-row limits account for the current five-peer fan-out; reassess before increasing room capacity. Concurrent budget increments serialize on a private counter row. Failed statements roll back their counters and inserts together. Allowed windows are operator-defined, not client-selectable.

The `baithak-maintenance` cron job runs every five minutes as postgres. Each run deletes at most 100 rooms expired more than one day ago, 5,000 signals older than five minutes, and 5,000 stale budget rows. Cascades affect only Baithak data. It never deletes auth users. Only this job's history older than seven days is pruned. Completion/run failures are inspectable in `cron.job_run_details`; alert integration is still pending.

For a fresh manual installation, run `supabase/setup.sql`, then the two additive migrations above. Existing installations must not rerun setup.sql. Historical database setup used manual SQL and the repository's original migration predates the watch upgrade; a fully automated reset/push baseline remains follow-up work. Do not run an indiscriminate migration repair or db push against the restored database.

## Live verification

The local suite passes 99 tests, the production build succeeds, and the dependency audit reports zero known vulnerabilities. The live HTTP smoke run passed 14 checks and ended its room. The scheduled maintenance job has a successful recorded run.

Use the opt-in smoke command with a publishable key only:

```sh
SUPABASE_URL=https://your-project.supabase.co SUPABASE_PUBLISHABLE_KEY=sb_publishable_example node scripts/smoke-backend.mjs
```

It creates three isolated anonymous identities and one temporary room, validates room/queue/host/chat/signal authorization, and ends the room in a finally block. It retains no tokens or credentials. The auth identities remain for the app's eventual anonymous-account retention policy; expired room data follows the scheduled policy.

This executor can reach HTTP APIs through its configured proxy, but its Node WebSocket subscription timed out. `SMOKE_REALTIME=0` explicitly limits the script to HTTP/API checks; its output marks Realtime as untested and does not silently pass that step. Browser verification separately confirmed two named sessions with live subscriptions, cross-session chat, both embedded players loading the shared video, host transfer revoking the old host's controls, and owner room closure. Microphone capture, actual voice quality, independent networks, precise video drift and physical mobile behavior remain unverified.

Supabase advisors report no critical finding; anonymous-policy notices are expected for this deliberately guest-based product and must continue to be evaluated with its membership restrictions. The password-protection notice is unrelated to the current passwordless guest flow. Do not disable guest access just to silence that notice. See https://supabase.com/docs/guides/database/database-advisors?queryGroups=lint&lint=0012_auth_allow_anonymous_sign_ins for the advisor explanation.

## Remaining before broad launch

Protected signup and distributed abuse controls; authorized ephemeral Broadcast; lower signal polling; moderation and invite revocation; cleanup failure alerting; real Supabase concurrency tests; browser E2E and load tests; and SFU/TURN deployment before increasing room size.

The voice mesh remains capped at six participants. This change adds no paid API dependencies and makes no claim of 20–50-person readiness.
