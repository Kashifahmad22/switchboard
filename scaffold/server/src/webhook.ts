import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { config } from './config.js';
import { cols, ensureConversation, isDup, key, STATUS_RANK, type OutboundStatus } from './store.js';
import { emit } from './events.js';
import { ah } from './util.js';

const MAX_AGE_S = 300;

// Returns null when the signature is genuine and fresh, otherwise the reason.
export function verifySignature(header: string | undefined, raw: Buffer, secret: string, nowS = Date.now() / 1000): string | null {
  if (!header) return 'missing signature';
  let t: string | undefined;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') v1.push(v);
  }
  if (!t || !/^\d+$/.test(t) || v1.length === 0) return 'malformed signature';
  const expected = crypto.createHmac('sha256', secret).update(t + '.').update(raw).digest();
  const ok = v1.some((sig) => {
    if (!/^[0-9a-f]+$/i.test(sig) || sig.length !== expected.length * 2) return false;
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), expected);
  });
  if (!ok) return 'bad signature';
  if (Math.abs(nowS - Number(t)) > MAX_AGE_S) return 'stale timestamp';
  return null;
}

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export const webhookRouter = express.Router();

webhookRouter.post('/webhooks/pigeon', express.raw({ type: () => true, limit: '1mb' }), ah(async (req: Request, res: Response): Promise<unknown> => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const why = verifySignature(req.header('x-pigeon-signature'), raw, config.pigeon.webhookSecret);
  if (why) return res.status(401).json({ error: why });

  let ev: any;
  try {
    ev = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'body is not JSON' });
  }
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return res.status(400).json({ error: 'body is not an object' });

  const workspace = ev.workspace;
  // Unknown workspace or unknown type: acknowledge and ignore, or Pigeon retries forever.
  if (!str(workspace) || !(workspace in config.pigeon.apiKeys)) return res.status(200).json({ ignored: 'workspace' });

  try {
    if (ev.type === 'message.inbound') {
      const d = ev.data;
      if (!d || !str(d.message_id) || !str(d.from)) return res.status(400).json({ error: 'missing data.message_id or data.from' });
      const occurredAt = new Date(ev.occurred_at);
      if (Number.isNaN(occurredAt.getTime())) return res.status(400).json({ error: 'bad occurred_at' });
      await storeInbound(workspace, d.from, d.message_id, typeof d.text === 'string' ? d.text : '', occurredAt);
      return res.status(200).json({ ok: true });
    }
    if (ev.type === 'message.status') {
      const d = ev.data;
      if (!d || !str(d.status)) return res.status(400).json({ error: 'missing data.status' });
      if (str(d.client_ref) && d.status in STATUS_RANK) await applyStatus(workspace, d.client_ref, d.status as OutboundStatus, d.message_id);
      return res.status(200).json({ ok: true });
    }
    return res.status(200).json({ ignored: 'type' });
  } catch (e) {
    // Storage failed: do not acknowledge, Pigeon will retry. 503 rather than a bare 500.
    console.error('webhook store failed', e);
    return res.status(503).json({ error: 'try again' });
  }
}));

export async function storeInbound(workspace: string, contact: string, messageId: string, text: string, occurredAt: Date) {
  const c = await cols();
  try {
    await c.messages.insertOne({ _id: key(workspace, messageId), workspace, contact, message_id: messageId, text, occurredAt, receivedAt: new Date() });
  } catch (e) {
    if (!isDup(e)) throw e;
    // Already stored: a duplicate or a retry. Make sure the conversation exists
    // in case we died between the two writes last time.
    await ensureConversation(workspace, contact, occurredAt);
    return false;
  }
  await ensureConversation(workspace, contact, occurredAt);
  // A customer writing again reopens the conversation.
  await c.conversations.updateOne({ _id: key(workspace, contact) }, { $set: { status: 'open', lastText: text }, $max: { lastActivityAt: occurredAt } });
  await emit(workspace, 'message.inbound', { contact, message_id: messageId, text, occurred_at: occurredAt.toISOString() });
  return true;
}

// Statuses only move forward: queued < sent < delivered|failed. A late "sent"
// after "delivered" is ignored. A status for a message we never sent is ignored.
export async function applyStatus(workspace: string, clientRef: string, status: OutboundStatus, pigeonId?: string) {
  const c = await cols();
  const rank = STATUS_RANK[status];
  const r = await c.outbound.findOneAndUpdate(
    { _id: key(workspace, clientRef), rank: { $lt: rank } },
    { $set: { status, rank, ...(str(pigeonId) ? { pigeonId } : {}) } },
    { returnDocument: 'after' },
  );
  if (r) await emit(workspace, 'message.status', { contact: r.contact, client_ref: clientRef, status });
}
