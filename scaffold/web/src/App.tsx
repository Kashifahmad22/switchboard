import { useCallback, useEffect, useRef, useState } from 'react';
import { api, HttpError, type ConversationRow, type Me, type Thread } from './api';
import { useLiveFeed, type LiveFrame } from './useLiveFeed';
import './app.css';

export function App() {
  const [me, setMe] = useState<Me | null | 'anon'>(null);
  const [workspace, setWorkspace] = useState<string | null>(null);

  useEffect(() => {
    api
      .me()
      .then((m) => {
        setMe(m);
        setWorkspace(m.workspaces[0]?.id ?? null);
      })
      .catch(() => setMe('anon'));
  }, []);

  if (me === null) return <div className="center">Loading…</div>;
  if (me === 'anon')
    return (
      <div className="center">
        <h1>Switchboard</h1>
        <p>The shared inbox for your support team.</p>
        <a className="button primary" href="/auth/login">Sign in</a>
      </div>
    );

  const role = me.workspaces.find((w) => w.id === workspace)?.role;

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">
          <span className="logo" aria-hidden="true">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 5h10M3 8h7M3 11h4" /></svg>
          </span>
          <span className="label">Switchboard</span>
        </span>
        <span className="divider" aria-hidden="true" />
        <label className="ws-select">
          <span className="sr-only">Workspace</span>
          <select value={workspace ?? ''} onChange={(e) => setWorkspace(e.target.value)}>
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id} · {w.role}
              </option>
            ))}
          </select>
          <svg className="chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" /></svg>
        </label>
        <span className="spacer" />
        <span className="me-block">
          <span className="avatar me sm" aria-hidden="true">{initials(me.name)}</span>
          <span className="who">
            <span className="name">{me.name}</span>
            {role && <span className="role">{role}</span>}
          </span>
        </span>
        <button className="btn subtle sm" onClick={() => api.logout().then(() => location.reload())}>Sign out</button>
      </header>
      {workspace ? <Inbox key={workspace} workspace={workspace} me={me} /> : <div className="center">You are not a member of any workspace.</div>}
    </div>
  );
}

function Inbox({ workspace, me }: { workspace: string; me: Me }) {
  const [filter, setFilter] = useState<'open' | 'closed' | ''>('open');
  const [rows, setRows] = useState<ConversationRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [thread, setThread] = useState<Thread | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const loadList = useCallback(async () => {
    const r = await api.conversations(workspace, filter || undefined);
    setRows(r.conversations);
    setNext(r.next);
  }, [workspace, filter]);

  const loadMore = async () => {
    if (!next) return;
    const r = await api.conversations(workspace, filter || undefined, next);
    setRows((old) => [...old, ...r.conversations]);
    setNext(r.next);
  };

  const loadThread = useCallback(async (contact: string) => {
    try {
      const t = await api.thread(workspace, contact);
      if (selectedRef.current === contact) setThread(t);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) setThread(null);
    }
  }, [workspace]);

  useEffect(() => {
    loadList().catch((e) => setError(String(e.message)));
  }, [loadList]);

  useEffect(() => {
    setThread(null);
    if (selected) loadThread(selected);
  }, [selected, loadThread]);

  // Coalesce bursts of frames into one list refresh.
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onFrame = useCallback((f: LiveFrame) => {
    clearTimeout(pending.current);
    pending.current = setTimeout(() => loadList().catch(() => {}), 250);
    if (f.contact && f.contact === selectedRef.current) loadThread(f.contact);
  }, [loadList, loadThread]);
  const connected = useLiveFeed(workspace, onFrame);

  const role = me.workspaces.find((w) => w.id === workspace)?.role;
  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof HttpError && e.status === 409 ? 'Someone else holds this conversation.' : String((e as Error).message));
    }
    if (selected) loadThread(selected);
    loadList().catch(() => {});
  };

  return (
    <div className="inbox">
      <aside>
        <div className="list-head">
          <div className="title-row">
            <span className="list-title">Inbox</span>
            <span className={'live ' + (connected ? 'on' : 'off')} role="status">
              <span className="dot" aria-hidden="true" />
              {connected ? 'Live' : 'Reconnecting…'}
            </span>
          </div>
          <div className="segmented" role="group" aria-label="Filter conversations">
            {(['open', 'closed', ''] as const).map((f) => (
              <button key={f || 'all'} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {f === 'open' ? 'Open' : f === 'closed' ? 'Closed' : 'All'}
              </button>
            ))}
          </div>
        </div>
        <ul className="list">
          {rows.map((r) => (
            <li key={r.contact}>
              <button className={'row' + (r.status === 'closed' ? ' closed' : '')} aria-current={r.contact === selected} onClick={() => setSelected(r.contact)}>
                <ContactAvatar />
                <span className="body">
                  <span className="line1">
                    <span className="contact">{r.contact}</span>
                    <span className="time">{formatTime(r.lastActivityAt)}</span>
                  </span>
                  <span className="preview">{r.lastText || '—'}</span>
                  <span className="pills">
                    <AssigneePill assignee={r.assignee} me={me} />
                    {r.status === 'closed' && <span className="pill">Closed</span>}
                  </span>
                </span>
              </button>
            </li>
          ))}
          {rows.length === 0 && <li className="empty">No conversations.</li>}
        </ul>
        {next && <button className="more" onClick={loadMore}>Load more</button>}
      </aside>
      <main>
        {error && <div className="error" role="alert">{error}</div>}
        {!selected && <div className="center muted">Pick a conversation.</div>}
        {selected && thread && (
          <ThreadView
            thread={thread}
            me={me}
            isAdmin={role === 'admin'}
            onClaim={() => act(() => api.claim(workspace, thread.contact))}
            onRelease={() => act(() => api.release(workspace, thread.contact))}
            onStatus={(s) => act(() => api.setStatus(workspace, thread.contact, s))}
            onReply={(text) => act(() => api.reply(workspace, thread.contact, text, crypto.randomUUID()))}
          />
        )}
      </main>
    </div>
  );
}

function ThreadView(p: {
  thread: Thread;
  me: Me;
  isAdmin: boolean;
  onClaim: () => void;
  onRelease: () => void;
  onStatus: (s: 'open' | 'closed') => void;
  onReply: (text: string) => Promise<void>;
}) {
  const { thread, me } = p;
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  // Braces matter: an effect may only return a cleanup function, and some
  // browsers return a Promise from scrollIntoView.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [thread.messages.length]);
  const mine = thread.assignee === me.sub;

  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setSending(true);
    await p.onReply(t);
    setText('');
    setSending(false);
  };

  return (
    <div className="thread">
      <div className="thread-head">
        <ContactAvatar size="lg" />
        <div className="ident">
          <span className="title">{thread.contact}</span>
          <span className="sub">
            <AssigneePill assignee={thread.assignee} me={me} long />
            {thread.status === 'open' ? (
              <span className="pill success"><span className="dot" aria-hidden="true" />Open</span>
            ) : (
              <span className="pill"><span className="dot" aria-hidden="true" />Closed</span>
            )}
          </span>
        </div>
        <span className="spacer" />
        <div className="actions">
          {!thread.assignee && <button className="btn primary" onClick={p.onClaim}>Claim</button>}
          {thread.assignee && (mine || p.isAdmin) && <button className="btn subtle" onClick={p.onRelease}>Release</button>}
          {thread.status === 'open' ? <button className="btn" onClick={() => p.onStatus('closed')}>Close</button> : <button className="btn primary" onClick={() => p.onStatus('open')}>Reopen</button>}
        </div>
      </div>
      <div className="messages">
        <div className="messages-inner">
          {thread.messages.map((m) => (
            <div key={m.direction + m.id} className={'msg ' + m.direction}>
              <div className="bubble">{m.text}</div>
              <div className="meta">
                <time dateTime={m.at}>{formatTime(m.at)}</time>
                {m.direction === 'out' && m.status && <StatusPill status={m.status} />}
                {m.direction === 'out' && m.author && <span>{m.author === me.sub ? 'You' : m.author}</span>}
              </div>
            </div>
          ))}
          <div ref={end} />
        </div>
      </div>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <div className="composer-box">
          <textarea
            aria-label={'Reply to ' + thread.contact}
            value={text}
            placeholder={thread.assignee && !mine ? `${thread.assignee} holds this conversation` : 'Write a reply…'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button className="btn primary" disabled={sending || !text.trim()}>Send</button>
        </div>
        <div className="composer-hint">
          <kbd>Enter</kbd> to send · <kbd>Shift</kbd> + <kbd>Enter</kbd> for a new line
        </div>
      </form>
    </div>
  );
}

// ---- presentational helpers (no state, no side effects) ----

// Initials from a real name: first letter of the first and last word.
function initials(name: string) {
  const words = name.replace(/\(.*?\)/g, '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  const first = words[0][0];
  const last = words.length > 1 ? words[words.length - 1][0] : '';
  return (first + last).toUpperCase();
}

// Contacts are phone numbers with no name, so they get a neutral person glyph rather than invented initials.
function ContactAvatar({ size }: { size?: 'lg' }) {
  return (
    <span className={'avatar' + (size ? ' ' + size : '')} aria-hidden="true">
      <svg viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="5.5" r="2.75" /><path d="M2.75 13.5c.6-2.6 2.75-4 5.25-4s4.65 1.4 5.25 4z" /></svg>
    </span>
  );
}

function AssigneePill({ assignee, me, long }: { assignee: string | null; me: Me; long?: boolean }) {
  if (!assignee) return <span className="pill outline">Unassigned</span>;
  if (assignee === me.sub) return <span className="pill accent">{long ? 'Held by you' : 'You'}</span>;
  return <span className="pill" title={'Held by ' + assignee}>{long ? 'Held by ' + assignee : assignee}</span>;
}

const STATUS_STYLE: Record<string, { label: string; tone: string }> = {
  queued: { label: 'Queued', tone: 'warning' },
  sent: { label: 'Sent', tone: '' },
  delivered: { label: 'Delivered', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
};

// Shows exactly the status the server reported.
function StatusPill({ status }: { status: string }) {
  const s = STATUS_STYLE[status] ?? { label: status, tone: '' };
  return <span className={'pill ' + s.tone}>{s.label}</span>;
}

// Time for today, short date otherwise.
function formatTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
