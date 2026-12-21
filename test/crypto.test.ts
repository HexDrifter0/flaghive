import { describe, expect, it } from 'vitest';
import { b64url, deriveKeys, fromB64url, newWorkspace, open, parseFragment, parseInvite, seal, toFragment, MAX_PLAINTEXT } from '../src/crypto';
import { cleanNote } from '../src/model';
import { inline, parse, safeHref } from '../src/markdown';

describe('crypto', () => {
  it('base64url round-trips and rejects junk', () => {
    const b = new Uint8Array([0, 1, 250, 255, 62, 63]);
    expect(fromB64url(b64url(b))).toEqual(b);
    expect(() => fromB64url('a+b/')).toThrow();
    expect(() => fromB64url('abcde')).toThrow();
  });

  it('invite fragments parse only in the exact format', () => {
    const ws = newWorkspace();
    expect(parseFragment(toFragment(ws))).toEqual(ws);
    expect(parseInvite(`https://flaghive.pages.dev/${toFragment(ws)}`)).toEqual(ws);
    expect(parseFragment('#abc.def')).toBeNull();
    expect(parseFragment(`#${ws.id}.${ws.key}x`)).toBeNull();
  });

  it('derives the same keys for the same secret, different for another id', async () => {
    const ws = newWorkspace();
    const a = await deriveKeys(ws);
    const b = await deriveKeys({ ...ws });
    expect(a.token).toBe(b.token);
    const c = await deriveKeys({ id: newWorkspace().id, key: ws.key });
    expect(c.token).not.toBe(a.token);
    const slot = { ws: ws.id, kind: 'note' as const, id: 'n', version: 1 };
    await expect(open(c, slot, await seal(a, slot, { x: 1 }))).rejects.toThrow('decrypt_failed');
  });

  it('every seal uses a fresh IV', async () => {
    const ws = newWorkspace();
    const k = await deriveKeys(ws);
    const slot = { ws: ws.id, kind: 'meta' as const, id: 'meta', version: 1 };
    expect(await seal(k, slot, 'same')).not.toBe(await seal(k, slot, 'same'));
  });

  it('refuses notes over the size cap', async () => {
    const ws = newWorkspace();
    const k = await deriveKeys(ws);
    await expect(seal(k, { ws: ws.id, kind: 'note', id: 'n', version: 1 }, 'x'.repeat(MAX_PLAINTEXT))).rejects.toThrow('too_large');
  });
});

describe('untrusted note content', () => {
  it('cleanNote coerces hostile fields', () => {
    const n = cleanNote({ title: 'x'.repeat(500), category: '<img>', status: 'pwned', points: 1e99, flag: 5, body: null });
    expect(n.title.length).toBe(120);
    expect(n.category).toBe('misc');
    expect(n.status).toBe('todo');
    expect(n.points).toBe(100000);
    expect(n.flag).toBe('');
  });

  it('markdown keeps only http(s) links', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('data:text/html,x')).toBeNull();
    const evil = inline('[x](javascript:alert(1))');
    expect(evil.every((p) => p.t === 'text')).toBe(true);
    expect(evil.map((p) => p.v).join('')).toBe('[x](javascript:alert(1))');
    expect(inline('see https://ctftime.org')).toEqual([
      { t: 'text', v: 'see ' },
      { t: 'link', v: 'https://ctftime.org', href: 'https://ctftime.org/' },
    ]);
  });

  it('markdown parses blocks', () => {
    const b = parse('# Recon\n- nmap\n- gobuster\n\n```py\nprint(1)\n```\n> hint\ntext **bold** `x`');
    expect(b.map((x) => x.t)).toEqual(['h', 'ul', 'code', 'quote', 'p']);
    expect(b[2]).toEqual({ t: 'code', lang: 'py', v: 'print(1)' });
  });
});
