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

  return (
    <div className="shell">
      <header>
        <strong>Switchboard</strong>
        <select value={workspace ?? ''} onChange={(e) => setWorkspace(e.target.value)}>
          {me.workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.id} ({w.role})
            </option>
          ))}
        </select>
        <span className="spacer" />
        <span className="muted">{me.name}</span>
        <button onClick={() => api.logout().then(() => location.reload())}>Sign out</button>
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
        <div className="toolbar">
          {(['open', 'closed', ''] as const).map((f) => (
            <button key={f || 'all'} className={filter === f ? 'active' : ''} onClick={() => setFilter(f)}>
              {f || 'all'}
            </button>
          ))}
          <span className={'dot ' + (connected ? 'on' : 'off')} title={connected ? 'live' : 'reconnecting'} />
        </div>
        <ul className="list">
          {rows.map((r) => (
            <li key={r.contact} className={r.contact === selected ? 'selected' : ''} onClick={() => setSelected(r.contact)}>
              <div className="row1">
                <span>{r.contact}</span>
                <small className="muted">{new Date(r.lastActivityAt).toLocaleTimeString()}</small>
              </div>
              <div className="row2 muted">{r.lastText || '—'}</div>
              <div className="row3">
                {r.assignee ? <span className="tag">{r.assignee === me.sub ? 'you' : r.assignee}</span> : <span className="tag free">unassigned</span>}
                {r.status === 'closed' && <span className="tag">closed</span>}
              </div>
            </li>
          ))}
          {rows.length === 0 && <li className="muted empty">No conversations.</li>}
        </ul>
        {next && <button className="more" onClick={loadMore}>Load more</button>}
      </aside>
      <main>
        {error && <div className="error">{error}</div>}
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
        <strong>{thread.contact}</strong>
        <span className="muted">
          {thread.assignee ? `held by ${mine ? 'you' : thread.assignee}` : 'unassigned'} · {thread.status}
        </span>
        <span className="spacer" />
        {!thread.assignee && <button onClick={p.onClaim}>Claim</button>}
        {thread.assignee && (mine || p.isAdmin) && <button onClick={p.onRelease}>Release</button>}
        {thread.status === 'open' ? <button onClick={() => p.onStatus('closed')}>Close</button> : <button onClick={() => p.onStatus('open')}>Reopen</button>}
      </div>
      <div className="messages">
        {thread.messages.map((m) => (
          <div key={m.direction + m.id} className={'bubble ' + m.direction}>
            <div>{m.text}</div>
            <small className="muted">
              {new Date(m.at).toLocaleTimeString()}
              {m.direction === 'out' && <> · <span className={'status ' + m.status}>{m.status}</span>{m.author ? ' · ' + (m.author === me.sub ? 'you' : m.author) : ''}</>}
            </small>
          </div>
        ))}
        <div ref={end} />
      </div>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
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
        <button className="primary" disabled={sending || !text.trim()}>Send</button>
      </form>
    </div>
  );
}
