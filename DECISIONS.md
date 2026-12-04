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
- **seq order vs. publish order across copies:** two copies can publish seq 11 and 10 out of
  order; a live socket that already sent 11 drops 10. Replay from `after` would recover it, the
  live socket does not. A per-socket short reorder buffer would fix it.
- Roles are frozen into the session at login; a role change needs a new login.
- No CSRF token: we rely on SameSite=Lax and JSON-only bodies.
- The send loop polls MongoDB every 500 ms when idle (plus a local kick on enqueue). Fine at this
  scale, wasteful at large scale; a change stream or Redis signal would be better.
