import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from './config.js';
import { getRedis } from './redis.js';
import { ah } from './util.js';

// OpenID Connect, authorization code + PKCE (S256), done on the server. The
// browser only ever holds an opaque, httpOnly session cookie; the session
// itself lives in Redis so every server copy sees it.

export interface Membership { id: string; role: 'admin' | 'agent' }
export interface Session { sub: string; name: string; email: string; workspaces: Membership[] }

const SESSION_COOKIE = 'sb_session';
const LOGIN_COOKIE = 'sb_login';
const SESSION_TTL_S = 8 * 3600;
const secure = config.webOrigin.startsWith('https://');

interface Discovery { authorization_endpoint: string; token_endpoint: string; jwks_uri: string; issuer: string }
let discovery: Promise<Discovery> | undefined;
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

function discover(): Promise<Discovery> {
  if (!discovery) {
    discovery = fetch(config.oidc.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(5000) })
      .then((r) => {
        if (!r.ok) throw new Error('discovery ' + r.status);
        return r.json() as Promise<Discovery>;
      })
      .catch((e) => {
        discovery = undefined; // try again next time
        throw e;
      });
  }
  return discovery;
}

const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookie(name: string, value: string, maxAgeS: number) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? '; Secure' : ''}`;
}

export async function sessionFromCookieHeader(header: string | undefined): Promise<Session | null> {
  const id = parseCookies(header)[SESSION_COOKIE];
  if (!id || id.length > 100) return null;
  const raw = await getRedis().get('sb:sess:' + id);
  return raw ? (JSON.parse(raw) as Session) : null;
}

export function roleIn(s: Session, workspace: string): Membership['role'] | null {
  return s.workspaces.find((w) => w.id === workspace)?.role ?? null;
}

declare module 'express-serve-static-core' {
  interface Request { session?: Session }
}

export const requireSession = ah(async (req: Request, res: Response, next: NextFunction) => {
  const s = await sessionFromCookieHeader(req.headers.cookie);
  if (!s) return void res.status(401).json({ error: 'not signed in' });
  req.session = s;
  next();
});

// For routes with ?workspace= or :workspace: 403 unless a member.
export function requireMember(req: Request, res: Response, next: NextFunction) {
  const ws = String(req.query.workspace || req.params.workspace || '');
  if (!ws) return void res.status(400).json({ error: 'workspace required' });
  if (!req.session || !roleIn(req.session, ws)) return void res.status(403).json({ error: 'not a member of this workspace' });
  next();
}

export const authRouter = express.Router();

authRouter.get('/auth/login', ah(async (_req, res) => {
  const d = await discover();
  const state = rand();
  const nonce = rand();
  const verifier = rand(48);
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  await getRedis().set('sb:login:' + state, JSON.stringify({ verifier, nonce }), 'EX', 600);
  const u = new URL(d.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.oidc.clientId,
    redirect_uri: config.oidc.redirectUri,
    scope: 'openid profile email',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  // Bind the login to this browser so a stolen callback URL cannot be replayed elsewhere.
  res.setHeader('Set-Cookie', cookie(LOGIN_COOKIE, state, 600));
  res.redirect(302, u.toString());
}));

authRouter.get('/auth/callback', ah(async (req, res) => {
  const state = String(req.query.state || '');
  const code = String(req.query.code || '');
  if (!state || !code) return void res.status(400).send('missing code or state');
  if (parseCookies(req.headers.cookie)[LOGIN_COOKIE] !== state) return void res.status(400).send('login state does not match this browser');
  const raw = await getRedis().getdel('sb:login:' + state);
  if (!raw) return void res.status(400).send('login expired, start again');
  const { verifier, nonce } = JSON.parse(raw);

  const d = await discover();
  const tr = await fetch(d.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.oidc.redirectUri,
      client_id: config.oidc.clientId,
      client_secret: config.oidc.clientSecret,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!tr.ok) return void res.status(401).send('token exchange failed');
  const tok: any = await tr.json();
  jwks ||= createRemoteJWKSet(new URL(d.jwks_uri));
  const { payload } = await jwtVerify(String(tok.id_token), jwks, { issuer: d.issuer, audience: config.oidc.clientId });
  if (payload.nonce !== nonce) return void res.status(401).send('nonce mismatch');

  const workspaces: Membership[] = Array.isArray(payload.workspaces)
    ? (payload.workspaces as any[]).filter((w) => w && typeof w.id === 'string' && (w.role === 'admin' || w.role === 'agent')).map((w) => ({ id: w.id, role: w.role }))
    : [];
  const session: Session = { sub: String(payload.sub), name: String(payload.name || payload.sub), email: String(payload.email || ''), workspaces };
  const id = rand();
  await getRedis().set('sb:sess:' + id, JSON.stringify(session), 'EX', SESSION_TTL_S);
  res.setHeader('Set-Cookie', [cookie(SESSION_COOKIE, id, SESSION_TTL_S), cookie(LOGIN_COOKIE, '', 0)]);
  res.redirect(302, config.webOrigin + '/');
}));

authRouter.post('/auth/logout', ah(async (req, res) => {
  const id = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (id) await getRedis().del('sb:sess:' + id);
  res.setHeader('Set-Cookie', cookie(SESSION_COOKIE, '', 0));
  res.json({ ok: true });
}));
