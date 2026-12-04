export interface Me { sub: string; name: string; email: string; workspaces: { id: string; role: 'admin' | 'agent' }[] }
export interface ConversationRow { contact: string; assignee: string | null; status: 'open' | 'closed'; lastActivityAt: string; lastText: string }
export interface Msg { direction: 'in' | 'out'; id: string; text: string; at: string; status?: string; author?: string | null }
export interface Thread { contact: string; assignee: string | null; status: 'open' | 'closed'; messages: Msg[] }

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status, data.error || res.statusText);
  return data as T;
}

const q = (o: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined) as [string, string][]).toString();

export const api = {
  me: () => call<Me>('GET', '/api/me'),
  conversations: (workspace: string, status?: string, before?: string) =>
    call<{ conversations: ConversationRow[]; next: string | null }>('GET', '/api/conversations?' + q({ workspace, status, before })),
  thread: (workspace: string, contact: string) => call<Thread>('GET', '/api/thread?' + q({ workspace, contact })),
  claim: (workspace: string, contact: string) => call('POST', '/api/claim', { workspace, contact }),
  release: (workspace: string, contact: string) => call('POST', '/api/release', { workspace, contact }),
  setStatus: (workspace: string, contact: string, status: 'open' | 'closed') => call('POST', '/api/status', { workspace, contact, status }),
  // The client_ref is made once per reply, so retrying the request cannot send twice.
  reply: async (workspace: string, contact: string, text: string, client_ref: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call('POST', '/api/reply', { workspace, contact, text, client_ref });
      } catch (e) {
        if (e instanceof HttpError || attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  },
  logout: () => call('POST', '/auth/logout'),
};
