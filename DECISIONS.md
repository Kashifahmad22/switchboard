# Decisions

## What I built
- **Inbound:** HMAC check on the raw body (timing-safe), ±300 s freshness, then one
  `insertOne` keyed `workspace|message_id`. A duplicate key means "already stored", so a 200.
  We answer 2xx only after the write, so a crash before that makes Pigeon retry.
  Display order is `occurred_at`, then `message_id`, not arrival order.
- **Statuses** only move forward (queued 0 < sent 1 < delivered/failed 2), enforced in the
  update filter (`rank < new rank`), so a late `sent` after `delivered` is a no-op.
- **Replies** are a queue in MongoDB. `/reply` stores the row (`workspace|client_ref`, so a
  repeat is the same reply) and answers 202. Every server copy runs the same sender: it
  takes a 10 s lease with `findOneAndUpdate`, calls Pigeon with `Idempotency-Key = client_ref`
  and a 5 s timeout, then marks it done. A crash or dead copy just lets the lease expire and
  another copy re-sends with the same key; Pigeon dedupes. Timeouts and 503s back off
  exponentially (capped 4 s).
- **Rate limit** is a token bucket in Redis per workspace (a Lua script using Redis time, so all
  copies share one bucket and one clock), set under Pigeon's limit (4 burst, 3/s). A 429 sets a
  shared cool-off key for Retry-After; no copy sends until it expires.
- **Claim** is one conditional `findOneAndUpdate` (`assignee` is null or me). Release is holder-only,
  admins may force it.
- **Real time:** each change gets a per-workspace `seq` from a `$inc` counter, is stored in
  `events`, and published on Redis. A socket subscribes first, replays `seq > after` from
  MongoDB, then flushes the buffered live frames, never sending a seq twice or going back.
- **Login:** server-side OIDC code flow with PKCE S256, `state` bound to the browser by a
  short-lived cookie, `nonce` checked, ID token verified against the IdP's JWKS. Sessions live
  in Redis (8 h) behind an opaque httpOnly SameSite=Lax cookie. Roles come from the `workspaces` claim
  at login time.

- **Tenant isolation:** every stored `_id` and every query is scoped by `workspace`. The
  workspace on a webhook must be one we hold a Pigeon key for, otherwise it is ignored with 2xx.
  `/api/*` and `/ws` check the session's `workspaces` claim on every request (401 without a
  session, 403 for a non-member). The socket filters frames by workspace before sending.
- **Crash recovery and failover** come from the same two rules: nothing is acknowledged before it is
  in MongoDB, and send work is held by a lease, not by a process. A restarted copy, or any other
  copy, picks up expired leases; MongoDB and Redis hold all shared state, the server keeps none.

## What I cut
Encrypted notes, Elasticsearch search, billing. The product and the five check levels came first.

## Assumptions where the brief is silent
- A new inbound message reopens a closed conversation.
- Any member can reply to any conversation; claiming is advisory in the UI, not enforced on reply.
- Unknown workspace on `/__grader/reply` and `/__grader/claim` is 404.
- A Pigeon 4xx other than 429 is permanent: the reply is marked `failed`.
- Thread view interleaves our replies by the time the agent sent them.

## What I know is still wrong
- **Events can be lost on a crash** between storing a message and writing its event (no outbox
  for events). The message is safe, but a live client would not hear about it until a refresh.
- **seq order vs. publish order across copies (design limitation, not an observed failure):** two
  copies can publish seq 11 and 10 out of order; a live socket that already sent 11 drops 10.
  Replay from `after` would recover it, the live socket does not. A per-socket short reorder
  buffer would fix it. It is not fixed.
- Roles are frozen into the session at login; a role change needs a new login.
- No CSRF token: we rely on SameSite=Lax and JSON-only bodies.
- The send loop polls MongoDB every 500 ms when idle (plus a local kick on enqueue). Fine at this
  scale, wasteful at large scale; a change stream or Redis signal would be better.

## Assessment environment and final validation
- Development machine: Windows 11. The checker kills server copies with `process.kill(-pid)`
  (a process group), which Windows does not support, and the local WSL distro has no Node. So
  `check:full` was run in a Linux `node:22` container on a copy of the repository.
- First full run: **73.7 / 75**. In that run MongoDB, Redis and Pigeon were reached through a
  port forwarder inside the container. It lost `ack_speed` (p95 3,608 ms) and 0.33 of
  `socket_live` (5 of 6 frames within 5 s).
- Second full run, with direct connections to MongoDB, Redis and Pigeon through
  `host.docker.internal` and only the Mock IdP port 4020 forwarded: **75 / 75**
  (level 1 24/24, level 2 14/14, level 3 22/22, level 5 15/15; `ack_speed` p95 134 ms).
  `CHECK_REPORT.json` is that run's report, as the checker wrote it.
- No application code or test logic changed between the two runs.
- The WebSocket ordering risk above was not reproduced in the final run; it remains a known
  design limitation, not a fixed one.

## Browser smoke test (after the check runs)
- A manual run in Chromium as `u_ben` found that **opening a conversation blanked the app**: the
  `ThreadView` effect `useEffect(() => end.current?.scrollIntoView(...))` returned the value of
  `scrollIntoView`, which this Chromium returns as a Promise; React treated it as a cleanup
  function and threw `destroy is not a function`. Fixed by giving the effect a block body
  (`scaffold/web/src/App.tsx`).
- This fix is one of two code changes made after the 75/75 run; the other is the UI polish below.
  Both are frontend-only (`scaffold/web/src`); no server, harness, config or dependency file
  changed. The checker never loads the React app, so `CHECK_REPORT.json` was not re-generated.
- After the fix, in the UI: login through the IdP, inbox list, open thread, claim ("held by you"),
  reply (shown as queued then **delivered**, sent to Pigeon exactly once), close, reopen, and a
  new inbound message appearing without a refresh all worked. A message sent to `ws_globex` at
  the same time did not appear for the `ws_acme` user, and `ws_globex` API calls returned 403.

## UI polish (after the check runs)
- Visual pass on the React app, in `scaffold/web/src/app.css` and `App.tsx` only: light/dark design
  tokens (following the OS setting), list rows with avatars and status pills, a thread header with
  distinct primary/secondary/subtle buttons, message bubbles with the server-reported delivery
  status, a framed composer with a keyboard hint, and a top bar with workspace selector, user
  identity and a Live/Reconnecting label.
- Markup and styling only: every handler, hook, effect and API call is unchanged. No new
  dependencies, no external fonts.
- Contacts have no names (only phone numbers), so they get a neutral icon rather than invented
  initials; other agents are shown by their id.
- Re-tested in the browser in light and dark at 1280, 640 and 375 px: login, workspace switching,
  claim/release, reply with Shift+Enter and Enter (statuses matched Pigeon, including one genuine
  `failed`), close/reopen, live updates and workspace isolation; no console errors.
- Not done: on narrow screens the list and thread are still stacked (no list/thread switching),
  there is no loading skeleton, and phone numbers are shown unformatted.
