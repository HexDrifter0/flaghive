import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeD1 } from './fakes';
import type { Env } from '../server/env';
import { LIMITS } from '../server/env';
import * as h from '../server/handlers';
import { ensureSchema, SCHEMA } from '../server/schema';
import { Board, ApiError, exportBackup, importBackup, merge, type Fetch } from '../src/client';
import { deriveKeys, newWorkspace, open, parseInvite, seal, toFragment, verifierFor } from '../src/crypto';
import { blankNote, type Note } from '../src/model';

const ORIGIN = 'https://flaghive.test';

function makeEnv(): Env {
  const DB = fakeD1();
  (DB as unknown as { exec(s: string): void }).exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return { DB, RL_SALT: 'test-salt' };
}

it('schema.sql matches the schema the server creates', async () => {
  const DB = fakeD1();
  await ensureSchema(DB);
  await ensureSchema(DB); // idempotent
  const sql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  for (const s of SCHEMA) expect(sql).toContain(s);
});

/** Routes requests to the handlers like Pages Functions would. */
function router(env: Env, ip = '203.0.113.7'): Fetch {
  return async (input, init = {}) => {
    const req = new Request(new URL(input, ORIGIN).href, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), 'CF-Connecting-IP': ip, Origin: ORIGIN },
    });
    const path = new URL(req.url).pathname;
    let m: RegExpExecArray | null;
    if (path === '/api/ws' && req.method === 'POST') return h.createWorkspace(req, env);
    if ((m = /^\/api\/ws\/([^/]+)\/sync$/.exec(path)) && req.method === 'GET') return h.sync(req, env, m[1]!);
    if ((m = /^\/api\/ws\/([^/]+)\/meta$/.exec(path)) && req.method === 'PUT') return h.putMeta(req, env, m[1]!);
    if ((m = /^\/api\/ws\/([^/]+)\/notes\/([^/]+)$/.exec(path)) && req.method === 'PUT') return h.putNote(req, env, m[1]!, m[2]!);
    if ((m = /^\/api\/ws\/([^/]+)$/.exec(path)) && req.method === 'DELETE') return h.closeWorkspace(req, env, m[1]!);
    return new Response('{}', { status: 404 });
  };
}

const note = (over: Partial<Note>): Note => ({ ...blankNote('alice'), ...over });

describe('two teammates on one board', () => {
  let env: Env;
  beforeEach(() => {
    env = makeEnv();
  });

  it('syncs notes between two clients through an invite link', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 'hexdrifters', ctf: 'Test CTF 2026' }, router(env));
    const id = alice.newId();
    await alice.save(id, note({ title: 'baby-rop', category: 'pwn', points: 300, flag: 'flag{r0p_r0p}', body: '# notes\n`checksec`' }));

    const invite = parseInvite(`${ORIGIN}/${toFragment(ws)}`)!;
    const bob = await Board.open(invite, router(env, '198.51.100.9'));
    await bob.pull();
    expect(bob.meta).toEqual({ team: 'hexdrifters', ctf: 'Test CTF 2026' });
    expect(bob.notes.get(id)?.note?.flag).toBe('flag{r0p_r0p}');

    await bob.save(id, { ...bob.notes.get(id)!.note!, status: 'solved', editedBy: 'bob' });
    await alice.pull();
    expect(alice.notes.get(id)?.note?.status).toBe('solved');
  });

  it('stores only ciphertext: no title, flag, body, team name or token in the database', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 'SECRET-TEAM-NAME', ctf: 'SECRET-CTF' }, router(env));
    await alice.save(alice.newId(), note({ title: 'SECRET-TITLE', flag: 'flag{SECRET-FLAG}', body: 'SECRET-BODY', assignee: 'SECRET-PERSON' }));
    const keys = await deriveKeys(ws);
    const dump = JSON.stringify([
      await env.DB.prepare('SELECT * FROM workspaces').all(),
      await env.DB.prepare('SELECT * FROM notes').all(),
      await env.DB.prepare('SELECT * FROM rl').all(),
    ]);
    for (const s of ['SECRET', 'flag{', ws.key, keys.token, '203.0.113.7']) expect(dump).not.toContain(s);
    expect(dump).toContain(await verifierFor(keys.token));
  });

  it('pads ciphertext, so a one-word note and a 800-character note look the same size', async () => {
    const ws = newWorkspace();
    const keys = await deriveKeys(ws);
    const slot = { ws: ws.id, kind: 'note' as const, id: 'x'.repeat(22), version: 1 };
    const a = await seal(keys, slot, note({ body: 'hi' }));
    const b = await seal(keys, slot, note({ body: 'x'.repeat(800) }));
    expect(a.length).toBe(b.length);
  });

  it('rejects a wrong key: same id, different key gets 404 and no data', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    await alice.save(alice.newId(), note({ title: 'x' }));
    const mallory = await Board.open({ id: ws.id, key: newWorkspace().key }, router(env, '192.0.2.1'));
    await expect(mallory.pull()).rejects.toMatchObject({ status: 404 });
  });

  it('locks out an IP after too many bad tokens', async () => {
    const ws = newWorkspace();
    await Board.create(ws, { team: 't', ctf: '' }, router(env));
    const fetcher = router(env, '192.0.2.50');
    for (let i = 0; i < LIMITS.badAuthPerIpHour; i++) {
      const m = await Board.open({ id: ws.id, key: newWorkspace().key }, fetcher);
      await expect(m.pull()).rejects.toMatchObject({ status: 404 });
    }
    const real = await Board.open(ws, fetcher);
    await expect(real.pull()).rejects.toMatchObject({ status: 429 });
    // other IPs are fine
    await expect((await Board.open(ws, router(env, '192.0.2.51'))).pull()).resolves.toBeDefined();
  });

  it('a server that swaps two notes, or replays an old version, is caught by decryption', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    const a = alice.newId();
    const b = alice.newId();
    await alice.save(a, note({ title: 'A' }));
    await alice.save(b, note({ title: 'B' }));
    await alice.save(a, note({ title: 'A2' }));
    // swap ciphertexts
    const rows = (await env.DB.prepare('SELECT id, ct FROM notes').all<{ id: string; ct: string }>()).results;
    const ctA = rows.find((r) => r.id === a)!.ct;
    const ctB = rows.find((r) => r.id === b)!.ct;
    await env.DB.prepare('UPDATE notes SET ct = ?1 WHERE id = ?2').bind(ctB, a).run();
    await env.DB.prepare('UPDATE notes SET ct = ?1 WHERE id = ?2').bind(ctA, b).run();
    const bob = await Board.open(ws, router(env));
    await bob.pull();
    expect(bob.notes.get(a)?.broken).toBe(true);
    expect(bob.notes.get(b)?.broken).toBe(true);

    // a v1 blob relabelled as v2 fails too
    const keys = await deriveKeys(ws);
    const v1 = await seal(keys, { ws: ws.id, kind: 'note', id: a, version: 1 }, note({ title: 'old' }));
    await expect(open(keys, { ws: ws.id, kind: 'note', id: a, version: 2 }, v1)).rejects.toThrow('decrypt_failed');
  });

  it('flipping one ciphertext byte breaks the note instead of showing altered text', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    const id = alice.newId();
    await alice.save(id, note({ title: 'intact' }));
    const row = await env.DB.prepare('SELECT ct FROM notes').first<{ ct: string }>();
    const ct = row!.ct;
    const i = 30;
    const flipped = ct.slice(0, i) + (ct[i] === 'A' ? 'B' : 'A') + ct.slice(i + 1);
    await env.DB.prepare('UPDATE notes SET ct = ?1').bind(flipped).run();
    const bob = await Board.open(ws, router(env));
    await bob.pull();
    expect(bob.notes.get(id)).toMatchObject({ broken: true, note: null });
  });

  it('merges concurrent edits to different fields, and keeps both bodies on a clash', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    const bob = await Board.open(ws, router(env));
    const id = alice.newId();
    await alice.save(id, note({ title: 'heap', body: 'start' }));
    await bob.pull();
    const base = bob.notes.get(id)!.note!;

    await alice.save(id, { ...base, status: 'working', body: 'alice: tcache poisoning' });
    const r = await bob.save(id, { ...base, points: 500, body: 'bob: off-by-one in free', editedBy: 'bob' });
    expect(r.clashed).toBe(true);
    await alice.pull();
    const final = alice.notes.get(id)!.note!;
    expect(final.status).toBe('working');
    expect(final.points).toBe(500);
    expect(final.body).toContain('alice: tcache poisoning');
    expect(final.body).toContain('bob: off-by-one in free');
    expect(alice.notes.get(id)!.version).toBe(3);
  });

  it('a stale edit saved after a pull still merges instead of overwriting (review fix)', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    const bob = await Board.open(ws, router(env));
    const id = alice.newId();
    await alice.save(id, note({ title: 'sqli', body: 'v1' }));
    await bob.pull();
    const start = { version: bob.notes.get(id)!.version, note: bob.notes.get(id)!.note };
    await alice.save(id, { ...start.note!, flag: 'flag{alice}' });
    await bob.pull(); // bob's board now has alice's version, but his editor started from v1
    await bob.save(id, { ...start.note!, body: 'bob notes', editedBy: 'bob' }, start);
    await alice.pull();
    expect(alice.notes.get(id)!.note).toMatchObject({ flag: 'flag{alice}', body: 'bob notes' });
  });

  it('ignores a server replaying an older version of a note or the team name (review fix)', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 'v1', ctf: '' }, router(env));
    const id = alice.newId();
    await alice.save(id, note({ title: 'old' }));
    const oldRow = await env.DB.prepare('SELECT version, ct FROM notes').first<{ version: number; ct: string }>();
    const oldMeta = await env.DB.prepare('SELECT meta, meta_version FROM workspaces').first<{ meta: string; meta_version: number }>();
    await alice.save(id, note({ title: 'new' }));
    await alice.saveMeta({ team: 'v2', ctf: '' });
    const bob = await Board.open(ws, router(env));
    await bob.pull();
    // Malicious server: puts back the old, validly encrypted rows with a fresh seq.
    await env.DB.prepare('UPDATE notes SET version = ?1, ct = ?2, seq = 999').bind(oldRow!.version, oldRow!.ct).run();
    await env.DB.prepare('UPDATE workspaces SET meta = ?1, meta_version = ?2, seq = 999').bind(oldMeta!.meta, oldMeta!.meta_version).run();
    await bob.pull();
    expect(bob.notes.get(id)!.note!.title).toBe('new');
    expect(bob.meta.team).toBe('v2');
  });

  it('merge() takes the side that changed', () => {
    const b = note({ title: 'x', points: 100 });
    expect(merge(b, { ...b, points: 200 }, { ...b, title: 'y' })).toEqual({ note: { ...b, points: 200, title: 'y' }, clashed: false });
  });

  it('deletes notes for everyone, and paged sync gets every change', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    const saved = { ...LIMITS };
    LIMITS.writesPerWsMinute = LIMITS.writesPerIpMinute = 10_000;
    const ids: string[] = [];
    for (let i = 0; i < LIMITS.pageSize + 20; i++) {
      const id = alice.newId();
      ids.push(id);
      await alice.save(id, note({ title: `c${i}` }));
    }
    await alice.remove(ids[0]!);
    const bob = await Board.open(ws, router(env, '198.51.100.20'));
    await bob.pull();
    expect(bob.live().length).toBe(LIMITS.pageSize + 19);
    expect(bob.notes.get(ids[0]!)?.note).toBeNull();
    Object.assign(LIMITS, saved);
  }, 120_000);

  it('renames the team for everyone and resolves rename races', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 'old', ctf: '' }, router(env));
    const bob = await Board.open(ws, router(env));
    await bob.pull();
    await alice.saveMeta({ team: 'new', ctf: 'X' });
    await bob.saveMeta({ team: 'bobs', ctf: 'X' }); // stale base: pulls, then wins
    await alice.pull();
    expect(alice.meta.team).toBe('bobs');
  });

  it('closing a workspace deletes all ciphertext and old links get "closed"', async () => {
    const ws = newWorkspace();
    const alice = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    await alice.save(alice.newId(), note({ title: 'x' }));
    const bob = await Board.open(ws, router(env));
    await alice.close();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM notes').first<{ n: number }>())!.n).toBe(0);
    await expect(bob.pull()).rejects.toMatchObject({ status: 410 });
    expect(bob.closed).toBe(true);
  });
});

describe('API hardening', () => {
  let env: Env;
  beforeEach(() => {
    env = makeEnv();
  });
  const req = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    new Request(ORIGIN + path, { ...init, headers: { 'CF-Connecting-IP': '203.0.113.99', Origin: ORIGIN, ...init.headers } });

  it('refuses writes from another origin', async () => {
    const r = await h.createWorkspace(req('/api/ws', { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } }), env);
    expect(r.status).toBe(403);
  });

  it('validates the create body', async () => {
    const ws = newWorkspace();
    const bad = [
      {},
      { id: 'short', verifier: 'a'.repeat(64), meta: 'A'.repeat(100) },
      { id: ws.id, verifier: 'xyz', meta: 'A'.repeat(100) },
      { id: ws.id, verifier: 'a'.repeat(64), meta: '<script>' },
      { id: ws.id, verifier: 'a'.repeat(64), meta: 'A'.repeat(LIMITS.maxBlob + 1) },
    ];
    for (const b of bad) expect((await h.createWorkspace(req('/api/ws', { method: 'POST', body: JSON.stringify(b) }), env)).status).toBe(400);
    expect((await h.createWorkspace(req('/api/ws', { method: 'POST', body: 'x'.repeat(LIMITS.maxBody + 1) }), env)).status).toBe(400);
  });

  it('cannot overwrite an existing workspace (or its verifier)', async () => {
    const ws = newWorkspace();
    const body = JSON.stringify({ id: ws.id, verifier: 'a'.repeat(64), meta: 'A'.repeat(100) });
    expect((await h.createWorkspace(req('/api/ws', { method: 'POST', body }), env)).status).toBe(201);
    const body2 = JSON.stringify({ id: ws.id, verifier: 'b'.repeat(64), meta: 'A'.repeat(100) });
    expect((await h.createWorkspace(req('/api/ws', { method: 'POST', body: body2 }), env)).status).toBe(409);
    const row = await env.DB.prepare('SELECT verifier FROM workspaces').first<{ verifier: string }>();
    expect(row!.verifier).toBe('a'.repeat(64));
  });

  it('limits workspace creation per IP', async () => {
    for (let i = 0; i < LIMITS.createPerIpDay; i++) {
      const ws = newWorkspace();
      const r = await h.createWorkspace(req('/api/ws', { method: 'POST', body: JSON.stringify({ id: ws.id, verifier: 'a'.repeat(64), meta: 'A'.repeat(100) }) }), env);
      expect(r.status).toBe(201);
    }
    const ws = newWorkspace();
    const r = await h.createWorkspace(req('/api/ws', { method: 'POST', body: JSON.stringify({ id: ws.id, verifier: 'a'.repeat(64), meta: 'A'.repeat(100) }) }), env);
    expect(r.status).toBe(429);
  });

  it('fails closed without the rate-limit salt', async () => {
    const ws = newWorkspace();
    const body = JSON.stringify({ id: ws.id, verifier: 'a'.repeat(64), meta: 'A'.repeat(100) });
    await expect(h.createWorkspace(req('/api/ws', { method: 'POST', body }), { DB: env.DB })).rejects.toThrow('RL_SALT');
  });

  it('rejects bad note writes: version skips, bad ids, delete without ct rules', async () => {
    const ws = newWorkspace();
    const board = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    const token = (await deriveKeys(ws)).token;
    const put = (nid: string, body: unknown) =>
      h.putNote(req(`/api/ws/${ws.id}/notes/${nid}`, { method: 'PUT', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}` } }), env, ws.id, nid);
    const nid = board.newId();
    expect((await put(nid, { base: 0, version: 5, ct: 'A'.repeat(100) })).status).toBe(400);
    expect((await put('../../x', { base: 0, version: 1, ct: 'A'.repeat(100) })).status).toBe(400);
    expect((await put(nid, { base: 0, version: 1, deleted: true })).status).toBe(400);
    expect((await put(nid, { base: -1, version: 0, ct: 'A'.repeat(100) })).status).toBe(400);
    expect((await put(nid, { base: 3, version: 4, ct: 'A'.repeat(100) })).status).toBe(404);
  });

  it('invalid writes still count against the write limit (review fix)', async () => {
    const ws = newWorkspace();
    await Board.create(ws, { team: 't', ctf: '' }, router(env));
    const token = (await deriveKeys(ws)).token;
    let last = 0;
    for (let i = 0; i <= LIMITS.writesPerWsMinute; i++) {
      const r = await h.putNote(req(`/api/ws/${ws.id}/notes/bad`, { method: 'PUT', body: '{}', headers: { Authorization: `Bearer ${token}` } }), env, ws.id, 'bad');
      last = r.status;
    }
    expect(last).toBe(429);
  });

  it('total board cap holds (checked inside the insert)', async () => {
    const saved = LIMITS.maxWorkspaces;
    LIMITS.maxWorkspaces = 2;
    const mk = async (ip: string) => {
      const ws = newWorkspace();
      return (await h.createWorkspace(req('/api/ws', { method: 'POST', body: JSON.stringify({ id: ws.id, verifier: 'a'.repeat(64), meta: 'A'.repeat(100) }), headers: { 'CF-Connecting-IP': ip } }), env)).status;
    };
    expect(await Promise.all([mk('10.0.0.1'), mk('10.0.0.2'), mk('10.0.0.3'), mk('10.0.0.4')])).toEqual(expect.arrayContaining([201, 201, 507, 507]));
    LIMITS.maxWorkspaces = saved;
  });

  it('caps notes per workspace', async () => {
    const ws = newWorkspace();
    const board = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    // Fill straight in the DB to keep the test quick.
    for (let i = 0; i < LIMITS.maxNotes; i++) {
      await env.DB.prepare('INSERT INTO notes (ws, id, version, seq, ct, deleted, updated) VALUES (?1, ?2, 1, 1, ?3, 0, 0)')
        .bind(ws.id, `n${String(i).padStart(21, '0')}`, 'A'.repeat(50))
        .run();
    }
    await expect(board.save(board.newId(), note({ title: 'one too many' }))).rejects.toMatchObject({ status: 413 });
  });

  it('sweep removes idle and closed workspaces and old rate-limit rows', async () => {
    const ws = newWorkspace();
    const board = await Board.create(ws, { team: 't', ctf: '' }, router(env));
    await board.save(board.newId(), note({}));
    const later = Math.floor(Date.now() / 1000) + LIMITS.idleSeconds + 10;
    await h.sweep(env, later);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM workspaces').first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM notes').first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM rl').first<{ n: number }>())!.n).toBe(0);
  });
});

describe('encrypted backup', () => {
  it('round-trips with the passphrase and refuses the wrong one', async () => {
    const notes = [note({ title: 'a', flag: 'flag{x}' })];
    const file = await exportBackup({ team: 't', ctf: 'c' }, notes, 'correct horse battery', 100_000);
    expect(JSON.stringify(file)).not.toContain('flag{x}');
    const back = await importBackup(JSON.parse(JSON.stringify(file)), 'correct horse battery');
    expect(back.notes[0]!.flag).toBe('flag{x}');
    await expect(importBackup(file, 'wrong passphrase!')).rejects.toThrow('wrong_passphrase');
    await expect(exportBackup({ team: '', ctf: '' }, [], 'short')).rejects.toThrow('weak_passphrase');
    await expect(importBackup({ ...file, iter: NaN }, 'correct horse battery')).rejects.toThrow('bad_backup');
    await expect(importBackup({ ...file, iter: 100_000.5 }, 'correct horse battery')).rejects.toThrow('bad_backup');
    await expect(importBackup({ ...file, salt: 5 }, 'correct horse battery')).rejects.toThrow('bad_backup');
  });

  it('ApiError is exported for the UI', () => {
    expect(new ApiError(1, 'x').code).toBe('x');
  });
});
