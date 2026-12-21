// Flaghive API. Every handler is a plain function of (request, env, params)
// so it runs the same in Pages Functions and in the tests.
//
// The server never sees a key. It stores ciphertext, checks a bearer token
// against a hash, and orders changes with a per-workspace sequence number.
import { LIMITS, type Env } from './env';

const ID = /^[A-Za-z0-9_-]{22}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[0-9a-f]{64}$/;
const BLOB = /^[A-Za-z0-9_-]+$/;

type Json = Record<string, unknown>;

export function json(status: number, body: Json): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

const fail = (status: number, error: string, extra: Json = {}) => json(status, { error, ...extra });

const nowSec = () => Math.floor(Date.now() / 1000);

/** IPv6 clients usually own a whole /64, so they are limited as one. */
export function ipBucket(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return full.slice(0, 4).map((g) => (g || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/** HMAC of the client IP, so the rate-limit table never stores raw addresses. Fails closed without the salt. */
async function clientTag(request: Request, env: Env): Promise<string> {
  if (!env.RL_SALT) throw new Error('RL_SALT is not configured');
  const ip = ipBucket(request.headers.get('CF-Connecting-IP') ?? 'unknown');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.RL_SALT), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip)));
  return [...mac.subarray(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Fixed-window counter. Once a key is over its limit the UPDATE matches nothing, so floods stop writing. */
async function overLimit(env: Env, key: string, max: number, windowSeconds: number, now: number): Promise<boolean> {
  const start = Math.floor(now / windowSeconds) * windowSeconds;
  const row = await env.DB.prepare(
    'INSERT INTO rl (k, n, exp) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + 1 WHERE n <= ?3 RETURNING n',
  )
    .bind(`${key}:${start}`, start + windowSeconds, max)
    .first<{ n: number }>();
  return (row?.n ?? max + 1) > max;
}

async function peekLimit(env: Env, key: string, max: number, windowSeconds: number, now: number): Promise<boolean> {
  const start = Math.floor(now / windowSeconds) * windowSeconds;
  const row = await env.DB.prepare('SELECT n FROM rl WHERE k = ?1').bind(`${key}:${start}`).first<{ n: number }>();
  return (row?.n ?? 0) >= max;
}

/** Writes must come from our own pages. Browsers always send Origin on cross-site POST/PUT/DELETE. */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('Origin');
  if (origin === null) return true; // non-browser clients; still need the token for anything that matters
  return origin === new URL(request.url).origin;
}

async function readBody(request: Request): Promise<Json | null> {
  const len = request.headers.get('Content-Length');
  if (len !== null && (!/^\d{1,9}$/.test(len) || Number(len) > LIMITS.maxBody)) return null;
  const text = await request.text();
  if (text.length > LIMITS.maxBody) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

const isBlob = (v: unknown): v is string => typeof v === 'string' && v.length >= 40 && v.length <= LIMITS.maxBlob && BLOB.test(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v < 2 ** 40;

async function sha256Hex(text: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

interface WsRow {
  id: string;
  verifier: string;
  meta: string | null;
  meta_version: number;
  seq: number;
  touched: number;
  closed: number | null;
}

/**
 * Loads the workspace and checks the bearer token. Unknown workspace and wrong
 * token look the same (404), so the API can't be used to probe which ids exist.
 */
async function authorize(request: Request, env: Env, id: string, now: number): Promise<WsRow | Response> {
  if (!ID.test(id)) return fail(404, 'not_found');
  const tag = await clientTag(request, env);
  if (await peekLimit(env, `bad:${tag}`, LIMITS.badAuthPerIpHour, 3600, now)) return fail(429, 'rate_limited');
  const auth = request.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const row = await env.DB.prepare('SELECT id, verifier, meta, meta_version, seq, touched, closed FROM workspaces WHERE id = ?1')
    .bind(id)
    .first<WsRow>();
  const ok = row !== null && TOKEN.test(token) && equalHex(await sha256Hex(token), row.verifier);
  if (!ok) {
    await overLimit(env, `bad:${tag}`, LIMITS.badAuthPerIpHour, 3600, now);
    return fail(404, 'not_found');
  }
  if (row.closed !== null) return fail(410, 'closed');
  return row;
}

async function writeLimits(request: Request, env: Env, ws: string, now: number): Promise<Response | null> {
  const tag = await clientTag(request, env);
  if (await overLimit(env, `wip:${tag}`, LIMITS.writesPerIpMinute, 60, now)) return fail(429, 'rate_limited');
  if (await overLimit(env, `wws:${ws}`, LIMITS.writesPerWsMinute, 60, now)) return fail(429, 'rate_limited');
  return null;
}

/** Housekeeping: drop old rate-limit windows, idle and closed workspaces, and old delete markers. */
export async function sweep(env: Env, now: number): Promise<void> {
  const idle = now - LIMITS.idleSeconds;
  const closed = now - LIMITS.closedSeconds;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM rl WHERE exp < ?1').bind(now),
    env.DB.prepare('DELETE FROM notes WHERE ws IN (SELECT id FROM workspaces WHERE touched < ?1 OR (closed IS NOT NULL AND closed < ?2))').bind(idle, closed),
    env.DB.prepare('DELETE FROM workspaces WHERE touched < ?1 OR (closed IS NOT NULL AND closed < ?2)').bind(idle, closed),
    env.DB.prepare('DELETE FROM notes WHERE deleted = 1 AND updated < ?1').bind(now - LIMITS.tombstoneSeconds),
  ]);
}

// ---------------------------------------------------------------- handlers

/** POST /api/ws  { id, verifier, meta } */
export async function createWorkspace(request: Request, env: Env, now = nowSec()): Promise<Response> {
  if (!sameOrigin(request)) return fail(403, 'bad_origin');
  const body = await readBody(request);
  if (!body) return fail(400, 'bad_request');
  const { id, verifier, meta } = body;
  if (typeof id !== 'string' || !ID.test(id) || typeof verifier !== 'string' || !VERIFIER.test(verifier) || !isBlob(meta)) {
    return fail(400, 'bad_request');
  }
  const tag = await clientTag(request, env);
  const day = 86400;
  if (await peekLimit(env, 'create:all', LIMITS.createGlobalDay, day, now)) return fail(429, 'busy');
  if (await overLimit(env, `create:${tag}`, LIMITS.createPerIpDay, day, now)) return fail(429, 'rate_limited');
  // Reserve a slot in the global daily budget atomically before inserting.
  if (await overLimit(env, 'create:all', LIMITS.createGlobalDay, day, now)) return fail(429, 'busy');
  if (Math.random() < 0.1) await sweep(env, now);
  // The total cap is checked inside the INSERT itself, so racing creates can't overshoot it.
  const res = await env.DB.prepare(
    `INSERT INTO workspaces (id, verifier, meta, meta_version, seq, created, touched)
     SELECT ?1, ?2, ?3, 1, 1, ?4, ?4 WHERE (SELECT COUNT(*) FROM workspaces) < ?5
     ON CONFLICT(id) DO NOTHING`,
  )
    .bind(id, verifier, meta, now, LIMITS.maxWorkspaces)
    .run();
  if ((res.meta.changes ?? 0) === 0) {
    const exists = await env.DB.prepare('SELECT 1 AS x FROM workspaces WHERE id = ?1').bind(id).first();
    return exists ? fail(409, 'exists') : fail(507, 'full');
  }
  return json(201, { ok: true, seq: 1 });
}

/** GET /api/ws/:id/sync?since=N  -> changes after N */
export async function sync(request: Request, env: Env, id: string, now = nowSec()): Promise<Response> {
  const ws = await authorize(request, env, id, now);
  if (ws instanceof Response) return ws;
  const raw = new URL(request.url).searchParams.get('since') ?? '0';
  if (!/^\d{1,13}$/.test(raw)) return fail(400, 'bad_request');
  const since = Number(raw);
  // Reading counts as activity, but write at most once a day for it.
  if (ws.touched < now - 86400) {
    await env.DB.prepare('UPDATE workspaces SET touched = ?1 WHERE id = ?2').bind(now, id).run();
  }
  if (since >= ws.seq) return json(200, { seq: ws.seq, metaVersion: ws.meta_version, meta: ws.meta, notes: [], more: false });
  const rows = await env.DB.prepare(
    'SELECT id, version, seq, ct, deleted FROM notes WHERE ws = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3',
  )
    .bind(id, since, LIMITS.pageSize + 1)
    .all<{ id: string; version: number; seq: number; ct: string | null; deleted: number }>();
  const list = rows.results ?? [];
  const more = list.length > LIMITS.pageSize;
  const page = more ? list.slice(0, LIMITS.pageSize) : list;
  const last = page.length ? page[page.length - 1]!.seq : since;
  return json(200, {
    seq: more ? last : Math.max(ws.seq, last),
    metaVersion: ws.meta_version,
    meta: ws.meta,
    notes: page.map((n) => ({ id: n.id, version: n.version, ct: n.ct, deleted: n.deleted === 1 })),
    more,
  });
}

/** PUT /api/ws/:id/notes/:nid  { base, version, ct } or { base, version, deleted: true } */
export async function putNote(request: Request, env: Env, id: string, nid: string, now = nowSec()): Promise<Response> {
  if (!sameOrigin(request)) return fail(403, 'bad_origin');
  const ws = await authorize(request, env, id, now);
  if (ws instanceof Response) return ws;
  // Count the attempt before validating it, so junk requests can't dodge the limit.
  const limited = await writeLimits(request, env, id, now);
  if (limited) return limited;
  if (!ID.test(nid)) return fail(400, 'bad_request');
  const body = await readBody(request);
  if (!body) return fail(400, 'bad_request');
  const { base, version, ct, deleted } = body;
  const del = deleted === true;
  if (!isCount(base) || version !== base + 1 || (del ? ct !== undefined && ct !== null : !isBlob(ct)) || (del && base === 0)) {
    return fail(400, 'bad_request');
  }

  const bump = env.DB.prepare('UPDATE workspaces SET seq = seq + 1, touched = ?1 WHERE id = ?2 AND closed IS NULL').bind(now, id);
  const write =
    base === 0
      ? env.DB.prepare(
          `INSERT INTO notes (ws, id, version, seq, ct, deleted, updated)
           SELECT ?1, ?2, 1, w.seq, ?3, 0, ?4 FROM workspaces w
           WHERE w.id = ?1 AND w.closed IS NULL
             AND (SELECT COUNT(*) FROM notes WHERE ws = ?1 AND deleted = 0) < ?5
           ON CONFLICT(ws, id) DO NOTHING`,
        ).bind(id, nid, ct as string, now, LIMITS.maxNotes)
      : env.DB.prepare(
          `UPDATE notes SET version = ?3, ct = ?4, deleted = ?5, updated = ?6,
             seq = (SELECT seq FROM workspaces WHERE id = ?1)
           WHERE ws = ?1 AND id = ?2 AND version = ?7
             AND EXISTS (SELECT 1 FROM workspaces WHERE id = ?1 AND closed IS NULL)
             AND (deleted = 0 OR ?5 = 1 OR (SELECT COUNT(*) FROM notes WHERE ws = ?1 AND deleted = 0) < ?8)`,
        ).bind(id, nid, version, del ? null : (ct as string), del ? 1 : 0, now, base, LIMITS.maxNotes);
  const results = await env.DB.batch([bump, write]);
  const changed = (results[1] as { meta: { changes?: number } }).meta.changes ?? 0;
  if (changed > 0) {
    if (Math.random() < 0.005) await sweep(env, now);
    return json(200, { ok: true, version });
  }
  // Nothing written: tell the client why, and hand back the current copy on conflict.
  const current = await env.DB.prepare('SELECT version, ct, deleted FROM notes WHERE ws = ?1 AND id = ?2')
    .bind(id, nid)
    .first<{ version: number; ct: string | null; deleted: number }>();
  if (current && current.version !== base) {
    return fail(409, 'conflict', { current: { version: current.version, ct: current.ct, deleted: current.deleted === 1 } });
  }
  if (!current && base !== 0) return fail(404, 'no_note');
  return fail(413, 'too_many_notes');
}

/** PUT /api/ws/:id/meta  { base, version, ct }  (team name) */
export async function putMeta(request: Request, env: Env, id: string, now = nowSec()): Promise<Response> {
  if (!sameOrigin(request)) return fail(403, 'bad_origin');
  const ws = await authorize(request, env, id, now);
  if (ws instanceof Response) return ws;
  const limited = await writeLimits(request, env, id, now);
  if (limited) return limited;
  const body = await readBody(request);
  if (!body) return fail(400, 'bad_request');
  const { base, version, ct } = body;
  if (!isCount(base) || base < 1 || version !== base + 1 || !isBlob(ct)) return fail(400, 'bad_request');
  const res = await env.DB.prepare(
    'UPDATE workspaces SET meta = ?1, meta_version = ?2, seq = seq + 1, touched = ?3 WHERE id = ?4 AND meta_version = ?5 AND closed IS NULL',
  )
    .bind(ct, version, now, id, base)
    .run();
  if ((res.meta.changes ?? 0) === 0) {
    const cur = await env.DB.prepare('SELECT meta, meta_version FROM workspaces WHERE id = ?1').bind(id).first<{ meta: string; meta_version: number }>();
    return fail(409, 'conflict', { current: { version: cur?.meta_version ?? 0, ct: cur?.meta ?? null } });
  }
  return json(200, { ok: true, version });
}

/**
 * DELETE /api/ws/:id  closes the workspace: every note is deleted right away,
 * and anyone still holding the old link sees "closed" instead of the board.
 * Used when the team moves to a new key (for example after removing a member).
 */
export async function closeWorkspace(request: Request, env: Env, id: string, now = nowSec()): Promise<Response> {
  if (!sameOrigin(request)) return fail(403, 'bad_origin');
  const ws = await authorize(request, env, id, now);
  if (ws instanceof Response) return ws;
  const limited = await writeLimits(request, env, id, now);
  if (limited) return limited;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM notes WHERE ws = ?1').bind(id),
    env.DB.prepare('UPDATE workspaces SET closed = ?1, meta = NULL, seq = seq + 1 WHERE id = ?2').bind(now, id),
  ]);
  return json(200, { ok: true, closed: true });
}
