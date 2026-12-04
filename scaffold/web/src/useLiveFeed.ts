import { useEffect, useRef, useState } from 'react';

export interface LiveFrame { seq: number; type: string; contact?: string; [k: string]: unknown }

// Opens /ws for a workspace and reconnects with ?after=<last seq seen>, so a
// dropped connection misses nothing. Calls onFrame for every change frame.
export function useLiveFeed(workspace: string | null, onFrame: (f: LiveFrame) => void) {
  const [connected, setConnected] = useState(false);
  const handler = useRef(onFrame);
  handler.current = onFrame;

  useEffect(() => {
    if (!workspace) return;
    let lastSeq: number | null = null;
    let ws: WebSocket | null = null;
    let stopped = false;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const open = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const after = lastSeq === null ? '' : '&after=' + lastSeq;
      ws = new WebSocket(`${proto}://${location.host}/ws?workspace=${encodeURIComponent(workspace)}${after}`);
      ws.onopen = () => {
        retry = 0;
        setConnected(true);
      };
      ws.onmessage = (m) => {
        let f: any;
        try {
          f = JSON.parse(m.data);
        } catch {
          return;
        }
        if (f.type === 'hello') {
          if (lastSeq === null) lastSeq = f.latest;
          return;
        }
        if (typeof f.seq !== 'number' || (lastSeq !== null && f.seq <= lastSeq)) return;
        lastSeq = f.seq;
        handler.current(f);
      };
      ws.onclose = () => {
        setConnected(false);
        if (stopped) return;
        timer = setTimeout(open, Math.min(10_000, 500 * 2 ** retry++));
      };
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(timer);
      ws?.close();
    };
  }, [workspace]);

  return connected;
}
