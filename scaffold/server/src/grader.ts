import crypto from 'node:crypto';
import { ah } from './util.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config } from './config.js';
import { cols } from './store.js';
import { getRedis } from './redis.js';
import { enqueueReply, UnknownWorkspace } from './outbound.js';
import { claim } from './conversations.js';

// Check endpoints. They call the same functions the UI's API calls.
export const graderRouter = express.Router();

function requireToken(req: Request, res: Response, next: NextFunction) {
  const got = Buffer.from(String(req.header('x-grader-token') || ''));
  const want = Buffer.from(config.graderToken);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(401).json({ error: 'bad grader token' });
  next();
}

graderRouter.use('/__grader', requireToken, express.json());

graderRouter.post('/__grader/reset', ah(async (_req, res) => {
  const c = await cols();
  await Promise.all([c.messages.deleteMany({}), c.outbound.deleteMany({}), c.conversations.deleteMany({}), c.events.deleteMany({}), c.counters.deleteMany({})]);
  // App keys in Redis (rate buckets, cool-offs). Sessions (sb:sess:*) stay.
  const redis = getRedis();
  for (const pattern of ['sb:bucket:*', 'sb:cooloff:*']) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== '0');
  }
  res.json({ ok: true });
}));

graderRouter.get('/__grader/snapshot', ah(async (_req, res) => {
  const c = await cols();
  const [convs, msgs, outs] = await Promise.all([
    c.conversations.find({}).toArray(),
    c.messages.find({}).sort({ occurredAt: 1, message_id: 1 }).toArray(),
    c.outbound.find({}).toArray(),
  ]);
  const workspaces: Record<string, { contacts: Record<string, { inbound: string[]; assignee: string | null }>; outbound: Record<string, string> }> = {};
  const ws = (id: string) => (workspaces[id] ||= { contacts: {}, outbound: {} });
  const contact = (w: string, c: string) => (ws(w).contacts[c] ||= { inbound: [], assignee: null });
  for (const cv of convs) contact(cv.workspace, cv.contact).assignee = cv.assignee;
  for (const m of msgs) contact(m.workspace, m.contact).inbound.push(m.message_id);
  for (const o of outs) ws(o.workspace).outbound[o.client_ref] = o.status;
  res.json({ workspaces });
}));

const s = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);

graderRouter.post('/__grader/reply', ah(async (req, res) => {
  const { workspace, contact, text, client_ref } = req.body || {};
  if (!s(workspace) || !s(contact) || typeof text !== 'string' || !s(client_ref)) return res.status(400).json({ error: 'workspace, contact, text, client_ref required' });
  try {
    await enqueueReply(workspace, contact, text, client_ref, null);
  } catch (e) {
    if (e instanceof UnknownWorkspace) return res.status(404).json({ error: 'unknown workspace' });
    throw e;
  }
  res.status(202).json({ ok: true });
}));

graderRouter.post('/__grader/claim', ah(async (req, res) => {
  const { workspace, contact, agent } = req.body || {};
  if (!s(workspace) || !s(contact) || !s(agent)) return res.status(400).json({ error: 'workspace, contact, agent required' });
  if (!(workspace in config.pigeon.apiKeys)) return res.status(404).json({ error: 'unknown workspace' });
  const r = await claim(workspace, contact, agent);
  res.status(r === 'ok' ? 200 : 409).json({ ok: r === 'ok' });
}));
