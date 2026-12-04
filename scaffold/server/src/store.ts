import type { Collection } from 'mongodb';
import { getDb } from './db.js';

// One document per stored thing. Every _id is "<workspace>|<natural key>", so
// a duplicate insert fails with E11000 and that is how we dedupe.

export interface InboundMessage {
  _id: string; // workspace|message_id
  workspace: string;
  contact: string;
  message_id: string;
  text: string;
  occurredAt: Date;
  receivedAt: Date;
}

export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';
export const STATUS_RANK: Record<OutboundStatus, number> = { queued: 0, sent: 1, delivered: 2, failed: 2 };

export interface OutboundMessage {
  _id: string; // workspace|client_ref
  workspace: string;
  contact: string;
  client_ref: string;
  text: string;
  author: string | null;
  status: OutboundStatus;
  rank: number;
  createdAt: Date;
  pigeonId: string | null;
  // send job: the message is a job until Pigeon has accepted it
  sendState: 'pending' | 'done';
  nextAttemptAt: Date;
  leaseUntil: Date;
  leaseOwner: string | null;
  attempts: number;
  lastError: string | null;
}

export interface Conversation {
  _id: string; // workspace|contact
  workspace: string;
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  lastActivityAt: Date;
  lastText: string;
}

export interface EventDoc {
  _id: string; // workspace|seq
  workspace: string;
  seq: number;
  frame: Record<string, unknown>;
  at: Date;
}

export interface Counter {
  _id: string; // workspace
  seq: number;
}

export interface Cols {
  messages: Collection<InboundMessage>;
  outbound: Collection<OutboundMessage>;
  conversations: Collection<Conversation>;
  events: Collection<EventDoc>;
  counters: Collection<Counter>;
}

let cached: Cols | undefined;

export async function cols(): Promise<Cols> {
  if (cached) return cached;
  const db = await getDb();
  cached = {
    messages: db.collection('messages'),
    outbound: db.collection('outbound'),
    conversations: db.collection('conversations'),
    events: db.collection('events'),
    counters: db.collection('counters'),
  };
  return cached;
}

export async function ensureIndexes() {
  const c = await cols();
  await Promise.all([
    c.messages.createIndex({ workspace: 1, contact: 1, occurredAt: 1, message_id: 1 }),
    c.outbound.createIndex({ workspace: 1, contact: 1, createdAt: 1 }),
    c.outbound.createIndex({ sendState: 1, nextAttemptAt: 1 }),
    c.conversations.createIndex({ workspace: 1, lastActivityAt: -1 }),
    c.events.createIndex({ workspace: 1, seq: 1 }),
  ]);
}

export const isDup = (e: unknown) => (e as { code?: number })?.code === 11000;
export const key = (workspace: string, id: string) => workspace + '|' + id;

// Make sure a conversation exists. Concurrent upserts can race on _id; the
// loser gets E11000, which means the document is there, which is all we want.
export async function ensureConversation(workspace: string, contact: string, at: Date) {
  const c = await cols();
  try {
    await c.conversations.updateOne(
      { _id: key(workspace, contact) },
      { $setOnInsert: { workspace, contact, assignee: null, status: 'open', lastText: '' }, $max: { lastActivityAt: at } },
      { upsert: true },
    );
  } catch (e) {
    if (!isDup(e)) throw e;
  }
}
