import crypto from 'node:crypto';
import { config } from './config.js';
import { cols, ensureConversation, isDup, key, STATUS_RANK, type OutboundMessage } from './store.js';
import { emit } from './events.js';
import { getRedis } from './redis.js';

// Replies are a durable queue in MongoDB. A reply is stored first (that is when
// we answer 202), then any server copy may send it: it takes a lease on the
// document, calls Pigeon with Idempotency-Key = client_ref, and records the
// result. If the copy dies mid-send the lease runs out and another copy sends
// again with the same key, which Pigeon dedupes. So: never lost, never twice.

const INSTANCE = process.env.HOSTNAME + ':' + process.pid + ':' + crypto.randomBytes(3).toString('hex');
const LEASE_MS = 10_000;
const SEND_TIMEOUT_MS = 5_000;
const MAX_INFLIGHT = 8;
// Pigeon allows 8 at once refilling 4/s per workspace. Stay under it, shared
// across every copy through Redis, so we never trip a Retry-After window.
const BUCKET_CAP = 4;
const BUCKET_RATE = 3; // per second

export class UnknownWorkspace extends Error {}

export async function enqueueReply(workspace: string, contact: string, text: string, clientRef: string, author: string | null) {
  if (!(workspace in config.pigeon.apiKeys)) throw new UnknownWorkspace(workspace);
  const c = await cols();
  const now = new Date();
  let created = false;
  try {
    await c.outbound.insertOne({
      _id: key(workspace, clientRef),
      workspace,
      contact,
      client_ref: clientRef,
      text,
      author,
      status: 'queued',
      rank: STATUS_RANK.queued,
      createdAt: now,
      pigeonId: null,
      sendState: 'pending',
      nextAttemptAt: now,
      leaseUntil: new Date(0),
      leaseOwner: null,
      attempts: 0,
      lastError: null,
    });
    created = true;
  } catch (e) {
    if (!isDup(e)) throw e; // same client_ref again: it is the same reply
  }
  await ensureConversation(workspace, contact, now);
  if (created) {
    await c.conversations.updateOne({ _id: key(workspace, contact) }, { $set: { lastText: text }, $max: { lastActivityAt: now } });
    await emit(workspace, 'message.outbound', { contact, client_ref: clientRef, text, status: 'queued', author });
    kick();
  }
  return { created };
}

// ---- shared rate limit (token bucket + Retry-After cool-off) in Redis ----
const TAKE = `
local cool = redis.call('PTTL', KEYS[2])
if cool > 0 then return cool end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1]) or cap
local ts = tonumber(b[2]) or now
tokens = math.min(cap, tokens + (now - ts) * rate / 1000)
local wait = 0
if tokens >= 1 then tokens = tokens - 1 else wait = math.ceil((1 - tokens) * 1000 / rate) end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], 60000)
return wait`;

async function takeToken(workspace: string): Promise<number> {
  return Number(await getRedis().eval(TAKE, 2, 'sb:bucket:' + workspace, 'sb:cooloff:' + workspace, BUCKET_CAP, BUCKET_RATE));
}

async function coolOff(workspace: string, ms: number) {
  await getRedis().set('sb:cooloff:' + workspace, '1', 'PX', Math.max(100, ms));
}

// ---- the worker ----
let inflight = 0;
let running = false;
let wake: (() => void) | null = null;

export function kick() {
  if (wake) wake();
}

async function claimOne(): Promise<OutboundMessage | null> {
  const c = await cols();
  const now = new Date();
  return c.outbound.findOneAndUpdate(
    { sendState: 'pending', nextAttemptAt: { $lte: now }, leaseUntil: { $lte: now } },
    { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS), leaseOwner: INSTANCE } },
    { sort: { nextAttemptAt: 1 }, returnDocument: 'after' },
  );
}

async function release(job: OutboundMessage, delayMs: number, error: string | null, countAttempt: boolean) {
  const c = await cols();
  await c.outbound.updateOne(
    { _id: job._id, leaseOwner: INSTANCE },
    { $set: { nextAttemptAt: new Date(Date.now() + delayMs), leaseUntil: new Date(0), leaseOwner: null, lastError: error }, ...(countAttempt ? { $inc: { attempts: 1 } } : {}) },
  );
  kickLater(delayMs);
}

function kickLater(ms: number) {
  setTimeout(kick, ms + 5).unref();
}

async function finish(job: OutboundMessage, pigeonId: string | null) {
  const c = await cols();
  await c.outbound.updateOne({ _id: job._id }, { $set: { sendState: 'done', pigeonId, leaseUntil: new Date(0), leaseOwner: null, lastError: null }, $inc: { attempts: 1 } });
}

async function failPermanently(job: OutboundMessage, error: string) {
  const c = await cols();
  await c.outbound.updateOne({ _id: job._id }, { $set: { sendState: 'done', lastError: error, leaseUntil: new Date(0), leaseOwner: null } });
  const r = await c.outbound.findOneAndUpdate({ _id: job._id, rank: { $lt: STATUS_RANK.failed } }, { $set: { status: 'failed', rank: STATUS_RANK.failed } });
  if (r) await emit(job.workspace, 'message.status', { contact: job.contact, client_ref: job.client_ref, status: 'failed' });
}

const backoff = (attempts: number) => Math.min(4000, 500 * 2 ** attempts) + Math.floor(Math.random() * 300);

async function sendJob(job: OutboundMessage) {
  const wait = await takeToken(job.workspace);
  if (wait > 0) return release(job, wait, null, false);

  let res: globalThis.Response;
  try {
    res = await fetch(config.pigeon.url + '/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + config.pigeon.apiKeys[job.workspace],
        'idempotency-key': job.client_ref,
      },
      body: JSON.stringify({ to: job.contact, text: job.text, client_ref: job.client_ref }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (e) {
    // Timeout or connection error: it may or may not have been accepted. Retry
    // with the same Idempotency-Key; Pigeon returns the original answer.
    return release(job, backoff(job.attempts), 'network: ' + (e as Error).name, true);
  }
  const body: any = await res.json().catch(() => ({}));
  if (res.ok) return finish(job, typeof body.id === 'string' ? body.id : null);
  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after'));
    const ms = (Number.isFinite(ra) && ra > 0 ? ra : 2) * 1000 + 250;
    await coolOff(job.workspace, ms);
    return release(job, ms, '429', false);
  }
  if (res.status >= 500) return release(job, backoff(job.attempts), String(res.status), true);
  // 4xx other than 429: Pigeon will never accept it.
  return failPermanently(job, String(res.status) + ' ' + JSON.stringify(body).slice(0, 200));
}

export function startWorker() {
  if (running) return;
  running = true;
  (async () => {
    while (running) {
      let got = false;
      try {
        while (inflight < MAX_INFLIGHT) {
          const job = await claimOne();
          if (!job) break;
          got = true;
          inflight++;
          sendJob(job)
            .catch((e) => console.error('send failed', e))
            .finally(() => {
              inflight--;
              kick();
            });
        }
      } catch (e) {
        console.error('worker claim failed', e);
      }
      if (!got || inflight >= MAX_INFLIGHT) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, 500);
          wake = () => {
            clearTimeout(t);
            r();
          };
        });
        wake = null;
      }
    }
  })();
}

export function stopWorker() {
  running = false;
  kick();
}
