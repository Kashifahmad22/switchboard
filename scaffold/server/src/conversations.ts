import { cols, ensureConversation, key } from './store.js';
import { emit } from './events.js';

// Claim is one atomic conditional update: it only matches when nobody holds
// the conversation or this agent already does. Six agents racing → one match.
export async function claim(workspace: string, contact: string, agent: string): Promise<'ok' | 'taken'> {
  const c = await cols();
  await ensureConversation(workspace, contact, new Date());
  const before = await c.conversations.findOneAndUpdate(
    { _id: key(workspace, contact), $or: [{ assignee: null }, { assignee: agent }] },
    { $set: { assignee: agent } },
    { returnDocument: 'before' },
  );
  if (!before) return 'taken';
  if (before.assignee !== agent) await emit(workspace, 'conversation.assigned', { contact, assignee: agent });
  return 'ok';
}

// Release only works for the holder (or an admin, decided by the caller).
export async function release(workspace: string, contact: string, agent: string, force: boolean): Promise<boolean> {
  const c = await cols();
  const filter = force ? { _id: key(workspace, contact) } : { _id: key(workspace, contact), assignee: agent };
  const r = await c.conversations.findOneAndUpdate({ ...filter, assignee: { $ne: null } }, { $set: { assignee: null } });
  if (r) await emit(workspace, 'conversation.assigned', { contact, assignee: null });
  return !!r;
}

export async function setStatus(workspace: string, contact: string, status: 'open' | 'closed') {
  const c = await cols();
  const r = await c.conversations.findOneAndUpdate({ _id: key(workspace, contact), status: { $ne: status } }, { $set: { status } });
  if (r) await emit(workspace, 'conversation.status', { contact, status });
  return !!(await c.conversations.findOne({ _id: key(workspace, contact) }));
}

// Inbox: newest activity first, cursor pagination on (lastActivityAt, _id).
export async function listConversations(workspace: string, opts: { limit?: number; before?: string; status?: string }) {
  const c = await cols();
  const limit = Math.min(Math.max(opts.limit || 30, 1), 100);
  const filter: Record<string, unknown> = { workspace };
  if (opts.status === 'open' || opts.status === 'closed') filter.status = opts.status;
  if (opts.before) {
    const [ts, id] = opts.before.split('~');
    const at = new Date(Number(ts));
    if (!Number.isNaN(at.getTime()) && id) filter.$or = [{ lastActivityAt: { $lt: at } }, { lastActivityAt: at, _id: { $lt: id } }];
  }
  const docs = await c.conversations.find(filter).sort({ lastActivityAt: -1, _id: -1 }).limit(limit + 1).toArray();
  const page = docs.slice(0, limit);
  const last = page[page.length - 1];
  return {
    conversations: page.map((d) => ({ contact: d.contact, assignee: d.assignee, status: d.status, lastActivityAt: d.lastActivityAt, lastText: d.lastText })),
    next: docs.length > limit && last ? last.lastActivityAt.getTime() + '~' + last._id : null,
  };
}

// Thread: inbound by occurred_at, our replies by when the agent sent them.
export async function thread(workspace: string, contact: string) {
  const c = await cols();
  const conv = await c.conversations.findOne({ _id: key(workspace, contact) });
  if (!conv) return null;
  const [ins, outs] = await Promise.all([
    c.messages.find({ workspace, contact }).sort({ occurredAt: 1, message_id: 1 }).limit(1000).toArray(),
    c.outbound.find({ workspace, contact }).sort({ createdAt: 1 }).limit(1000).toArray(),
  ]);
  const messages = [
    ...ins.map((m) => ({ direction: 'in' as const, id: m.message_id, text: m.text, at: m.occurredAt })),
    ...outs.map((m) => ({ direction: 'out' as const, id: m.client_ref, text: m.text, at: m.createdAt, status: m.status, author: m.author })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());
  return { contact, assignee: conv.assignee, status: conv.status, messages };
}
