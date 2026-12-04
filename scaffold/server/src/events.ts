import { Redis } from 'ioredis';
import { config } from './config.js';
import { cols, key } from './store.js';
import { getRedis } from './redis.js';

// The real-time log. Every change gets a per-workspace seq from a counter in
// MongoDB, is stored (so a reconnecting client can replay it), and is then
// published on Redis so every server copy can push it to its own sockets.

export const CHANNEL = 'sb:events';
export type Frame = { seq: number; type: string; workspace: string; [k: string]: unknown };

export async function emit(workspace: string, type: string, fields: Record<string, unknown>): Promise<Frame> {
  const c = await cols();
  const counter = await c.counters.findOneAndUpdate({ _id: workspace }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  const seq = counter!.seq;
  const frame: Frame = { seq, type, workspace, ...fields };
  await c.events.insertOne({ _id: key(workspace, String(seq)), workspace, seq, frame, at: new Date() });
  await getRedis().publish(CHANNEL, JSON.stringify(frame));
  return frame;
}

export async function framesAfter(workspace: string, after: number): Promise<Frame[]> {
  const c = await cols();
  const docs = await c.events.find({ workspace, seq: { $gt: after } }).sort({ seq: 1 }).limit(5000).toArray();
  return docs.map((d) => d.frame as Frame);
}

// One subscriber connection per process; listeners are the local sockets.
const listeners = new Set<(f: Frame) => void>();
let sub: Redis | undefined;

export function onFrame(fn: (f: Frame) => void): () => void {
  if (!sub) {
    sub = new Redis(config.redisUrl);
    sub.subscribe(CHANNEL).catch((e) => console.error('subscribe failed', e));
    sub.on('message', (_ch, msg) => {
      let f: Frame;
      try {
        f = JSON.parse(msg);
      } catch {
        return;
      }
      for (const l of listeners) l(f);
    });
  }
  listeners.add(fn);
  return () => listeners.delete(fn);
}
