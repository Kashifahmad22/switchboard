import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { roleIn, sessionFromCookieHeader } from './auth.js';
import { framesAfter, onFrame, type Frame } from './events.js';
import { cols } from './store.js';

// GET /ws?workspace=<id>[&after=<seq>]. The session cookie decides who you are.
// On connect we subscribe first, then replay from MongoDB, then flush what
// arrived meanwhile, so nothing falls in the gap. A socket never sends the
// same seq twice and never goes backwards.

function refuse(socket: Duplex, code: number, text: string) {
  socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function attachWebSockets(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url || '/', 'http://x');
    if (url.pathname !== '/ws') return refuse(socket, 404, 'Not Found');
    let session;
    try {
      session = await sessionFromCookieHeader(req.headers.cookie);
    } catch {
      return refuse(socket, 503, 'Service Unavailable');
    }
    if (!session) return refuse(socket, 401, 'Unauthorized');
    const workspace = url.searchParams.get('workspace') || '';
    if (!roleIn(session, workspace)) return refuse(socket, 403, 'Forbidden');
    const afterRaw = url.searchParams.get('after');
    const after = afterRaw !== null && /^\d+$/.test(afterRaw) ? Number(afterRaw) : null;
    wss.handleUpgrade(req, socket, head, (ws) => serve(ws, workspace, after));
  });

  // Drop dead connections so they do not pile up.
  setInterval(() => {
    for (const ws of wss.clients as Set<WebSocket & { alive?: boolean }>) {
      if (ws.alive === false) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }, 30_000).unref();
}

async function serve(ws: WebSocket & { alive?: boolean }, workspace: string, after: number | null) {
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  let last = after ?? -1;
  let replaying = true;
  const buffered: Frame[] = [];
  const send = (f: Frame) => {
    if (f.seq <= last || ws.readyState !== ws.OPEN) return;
    last = f.seq;
    ws.send(JSON.stringify(f));
  };
  const off = onFrame((f) => {
    if (f.workspace !== workspace) return;
    if (replaying) buffered.push(f);
    else send(f);
  });
  ws.on('close', off);
  ws.on('error', off);

  try {
    const c = await cols();
    const counter = await c.counters.findOne({ _id: workspace });
    if (after !== null) for (const f of await framesAfter(workspace, after)) send(f);
    else last = -1;
    // A frame without seq: tells a fresh client where the log stands now.
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'hello', workspace, latest: Math.max(last, counter?.seq ?? 0) }));
  } catch (e) {
    console.error('replay failed', e);
    ws.close(1011, 'replay failed');
    return;
  }
  replaying = false;
  buffered.sort((a, b) => a.seq - b.seq).forEach(send);
}
