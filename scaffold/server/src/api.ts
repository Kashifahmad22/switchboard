import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { requireSession, roleIn } from './auth.js';
import { claim, listConversations, release, setStatus, thread } from './conversations.js';
import { enqueueReply } from './outbound.js';
import { ah } from './util.js';

// The API the React app uses. Every route needs a session; every route that
// touches a workspace needs membership of it (403 otherwise).
export const apiRouter = express.Router();
apiRouter.use('/api', express.json({ limit: '100kb' }), requireSession);

function member(req: Request, res: Response, next: NextFunction) {
  const ws = String(req.query.workspace || req.body?.workspace || '');
  if (!ws) return void res.status(400).json({ error: 'workspace required' });
  if (!roleIn(req.session!, ws)) return void res.status(403).json({ error: 'not a member of this workspace' });
  res.locals.workspace = ws;
  next();
}

const str = (v: unknown, max = 4000) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

apiRouter.get('/api/me', (req, res) => {
  const s = req.session!;
  res.json({ sub: s.sub, name: s.name, email: s.email, workspaces: s.workspaces });
});

apiRouter.get('/api/conversations', member, ah(async (req, res) => {
  res.json(await listConversations(res.locals.workspace, { limit: Number(req.query.limit) || undefined, before: str(req.query.before) || undefined, status: str(req.query.status) || undefined }));
}));

apiRouter.get('/api/thread', member, ah(async (req, res) => {
  const contact = str(req.query.contact, 64);
  if (!contact) return void res.status(400).json({ error: 'contact required' });
  const t = await thread(res.locals.workspace, contact);
  if (!t) return void res.status(404).json({ error: 'no such conversation' });
  res.json(t);
}));

apiRouter.post('/api/reply', member, ah(async (req, res) => {
  const contact = str(req.body.contact, 64);
  const text = str(req.body.text);
  // The browser makes the client_ref so a retried request is the same reply.
  const clientRef = str(req.body.client_ref, 100) || crypto.randomUUID();
  if (!contact || !text) return void res.status(400).json({ error: 'contact and text required' });
  await enqueueReply(res.locals.workspace, contact, text, clientRef, req.session!.sub);
  res.status(202).json({ client_ref: clientRef, status: 'queued' });
}));

apiRouter.post('/api/claim', member, ah(async (req, res) => {
  const contact = str(req.body.contact, 64);
  if (!contact) return void res.status(400).json({ error: 'contact required' });
  const r = await claim(res.locals.workspace, contact, req.session!.sub);
  res.status(r === 'ok' ? 200 : 409).json({ ok: r === 'ok' });
}));

apiRouter.post('/api/release', member, ah(async (req, res) => {
  const contact = str(req.body.contact, 64);
  if (!contact) return void res.status(400).json({ error: 'contact required' });
  const isAdmin = roleIn(req.session!, res.locals.workspace) === 'admin';
  const ok = await release(res.locals.workspace, contact, req.session!.sub, isAdmin);
  res.status(ok ? 200 : 409).json({ ok });
}));

apiRouter.post('/api/status', member, ah(async (req, res) => {
  const contact = str(req.body.contact, 64);
  const status = req.body.status;
  if (!contact || (status !== 'open' && status !== 'closed')) return void res.status(400).json({ error: 'contact and status (open|closed) required' });
  const found = await setStatus(res.locals.workspace, contact, status);
  res.status(found ? 200 : 404).json({ ok: found });
}));
