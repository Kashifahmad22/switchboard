# Switchboard

A shared team inbox. Customers write in through Pigeon; support agents sign in
through the IdP, see conversations arrive live, claim them, reply, and close them.
Several workspaces share one deployment and never see each other's data.

## Run it from a clean clone

Needs Node 22 and Docker.

```
npm run up                 # MongoDB, Redis, Pigeon, IdP, Paybox
npm run scaffold:install   # server and web dependencies
npm run scaffold:server    # API + webhooks + WebSocket on http://localhost:4000
npm run scaffold:web       # React app on http://localhost:5173
```

Open http://localhost:5173 and sign in (the mock IdP lists the test users).
`npm run inbound` makes a customer write in.

Configuration comes only from the environment (see `.env.example`); the server
listens on `PORT`. `switchboard.json` holds the install/start commands the check uses.

```
npm --prefix scaffold/server test        # unit tests
npm run check                            # level 1 (stop your dev server first)
npm run check:full                       # levels 1, 2, 3, 5 → CHECK_REPORT.json
```

On Windows the check cannot `kill -9` a process group (it uses `process.kill(-pid)`),
so run levels 2 and 3 from Linux, WSL, the devcontainer, or a `node:22` container.

## Layout

```
scaffold/server/src
  index.ts          wiring, /healthz (200 only once MongoDB and Redis answer)
  webhook.ts        POST /webhooks/pigeon: signature, freshness, dedupe, status ordering
  outbound.ts       durable reply queue + sender (leases, Idempotency-Key, shared rate limit)
  conversations.ts  claim/release, open/close, inbox list, thread
  events.ts         per-workspace seq log in MongoDB + Redis pub/sub fan-out
  ws.ts             GET /ws?workspace=&after= (session cookie, membership, replay then live)
  auth.ts           OIDC code + PKCE, Redis sessions, httpOnly cookie
  api.ts            /api/* used by the React app
  grader.ts         /__grader/* (same functions as the API)
  store.ts          collections and indexes
scaffold/web/src    React app (inbox, thread, composer, live feed)
```

See `DECISIONS.md` for what was built, cut, assumed, and what is still wrong.
