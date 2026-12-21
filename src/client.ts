// Sync client: keeps a local, decrypted copy of the board and pushes edits
// with optimistic versions. Shared by the UI and the tests.
import { b64url, fromB64url, deriveKeys, open, randomBytes, seal, verifierFor, type Keys, type WorkspaceSecret } from './crypto';
import { cleanMeta, cleanNote, type Meta, type Note } from './model';

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface Entry {
  version: number;
  note: Note | null; // null = deleted, or failed to decrypt (see broken)
  broken?: boolean;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public body: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

const NOTE_FIELDS = ['title', 'category', 'points', 'status', 'assignee', 'flag', 'body'] as const;

/**
 * Three-way merge of one note. Fields only one side changed take that side.
 * If both changed the body, both texts are kept with a marker, so nobody's
 * work is lost. Other clashing fields keep the local value.
 */
export function merge(base: Note, local: Note, remote: Note): { note: Note; clashed: boolean } {
  const out: Note = { ...remote, editedBy: local.editedBy, editedAt: local.editedAt };
  let clashed = false;
  for (const f of NOTE_FIELDS) {
    const l = local[f];
    const r = remote[f];
    const b = base[f];
    if (l === r || l === b) continue; // remote value already in out
    if (r === b) {
      (out as unknown as Record<string, unknown>)[f] = l;
      continue;
    }
    clashed = true;
    if (f === 'body') out.body = `${r}\n\n--- conflict: ${local.editedBy || 'you'} also edited ---\n\n${l}`;
    else (out as unknown as Record<string, unknown>)[f] = l;
  }
  return { note: out, clashed };
}

export class Board {
  readonly notes = new Map<string, Entry>();
  seq = 0;
  meta: Meta = { team: '', ctf: '' };
  metaVersion = 0;
  closed = false;

  private constructor(
    readonly ws: WorkspaceSecret,
    private keys: Keys,
    private fetcher: Fetch,
    private base: string,
  ) {}

  static async open(ws: WorkspaceSecret, fetcher: Fetch, base = ''): Promise<Board> {
    return new Board(ws, await deriveKeys(ws), fetcher, base);
  }

  /** Creates the workspace on the server. Only a hash of the auth token and the encrypted name leave the browser. */
  static async create(ws: WorkspaceSecret, meta: Meta, fetcher: Fetch, base = ''): Promise<Board> {
    const board = await Board.open(ws, fetcher, base);
    const ct = await seal(board.keys, { ws: ws.id, kind: 'meta', id: 'meta', version: 1 }, meta);
    await board.call('POST', '/api/ws', { id: ws.id, verifier: await verifierFor(board.keys.token), meta: ct }, false);
    board.meta = meta;
    board.metaVersion = 1;
    return board;
  }

  private async call(method: string, path: string, body?: unknown, auth = true): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    if (auth) headers.Authorization = `Bearer ${this.keys.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.fetcher(this.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      /* not json */
    }
    if (!res.ok) {
      if (res.status === 410) this.closed = true;
      throw new ApiError(res.status, typeof data.error === 'string' ? data.error : 'http_' + res.status, data);
    }
    return data;
  }

  private slot(id: string, version: number) {
    return { ws: this.ws.id, kind: 'note' as const, id, version };
  }

  private async decryptNote(id: string, version: number, ct: string | null, deleted: boolean): Promise<Entry> {
    if (deleted || ct === null) return { version, note: null };
    try {
      return { version, note: cleanNote(await open(this.keys, this.slot(id, version), ct)) };
    } catch {
      return { version, note: null, broken: true };
    }
  }

  /** Pulls every change since the last sync. Returns the ids that changed. */
  async pull(): Promise<string[]> {
    const changed: string[] = [];
    for (let guard = 0; guard < 50; guard++) {
      const r = await this.call('GET', `/api/ws/${this.ws.id}/sync?since=${this.seq}`);
      const mv = Number(r.metaVersion);
      const seq = Number(r.seq);
      if (!Number.isSafeInteger(mv) || !Number.isSafeInteger(seq) || !Array.isArray(r.notes)) throw new ApiError(0, 'bad_response');
      // Versions only move forward. A server replaying older (validly encrypted) copies is ignored.
      if (mv > this.metaVersion && typeof r.meta === 'string') {
        try {
          this.meta = cleanMeta(await open(this.keys, { ws: this.ws.id, kind: 'meta', id: 'meta', version: mv }, r.meta));
          this.metaVersion = mv;
          changed.push('meta');
        } catch {
          throw new ApiError(0, 'wrong_key');
        }
      }
      for (const n of r.notes as Array<{ id: unknown; version: unknown; ct: unknown; deleted: unknown }>) {
        if (typeof n?.id !== 'string' || !Number.isSafeInteger(n.version)) continue;
        const version = n.version as number;
        if (version <= (this.notes.get(n.id)?.version ?? 0)) continue;
        this.notes.set(n.id, await this.decryptNote(n.id, version, typeof n.ct === 'string' ? n.ct : null, n.deleted === true));
        changed.push(n.id);
      }
      if (seq > this.seq) this.seq = seq;
      if (!r.more) break;
    }
    return changed;
  }

  newId(): string {
    return b64url(randomBytes(16));
  }

  /**
   * Saves a note. On a version conflict it merges with the teammate's copy and
   * retries. Returns the note as stored, and whether a clash had to be kept.
   */
  async save(id: string, note: Note, from?: { version: number; note: Note | null }): Promise<{ note: Note; clashed: boolean }> {
    // The base is the version this edit started from, not whatever we pulled since.
    // If a teammate's change arrived meanwhile, the server answers 409 and we merge.
    let base = from ? from.version : (this.notes.get(id)?.version ?? 0);
    let ancestor = from ? from.note : (this.notes.get(id)?.note ?? null);
    let toSave = note;
    let clashed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const version = base + 1;
      const ct = await seal(this.keys, this.slot(id, version), toSave);
      try {
        await this.call('PUT', `/api/ws/${this.ws.id}/notes/${id}`, { base, version, ct });
        this.notes.set(id, { version, note: toSave });
        return { note: toSave, clashed };
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'conflict') throw e;
        const cur = e.body.current as { version: number; ct: string | null; deleted: boolean } | undefined;
        if (!cur || !Number.isSafeInteger(cur.version) || cur.version <= base) throw new ApiError(0, 'bad_response');
        const remote = await this.decryptNote(id, cur.version, cur.ct, cur.deleted);
        if (cur.version > (this.notes.get(id)?.version ?? 0)) this.notes.set(id, remote);
        base = cur.version;
        if (remote.note) {
          const m = merge(ancestor ?? remote.note, toSave, remote.note);
          clashed ||= m.clashed;
          toSave = m.note;
          ancestor = remote.note;
        } else {
          // A teammate deleted it while we edited. Bring it back with our text.
          clashed = true;
        }
      }
    }
    throw new ApiError(409, 'conflict');
  }

  async remove(id: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const cur = this.notes.get(id);
      if (!cur || (!cur.note && !cur.broken)) return;
      try {
        await this.call('PUT', `/api/ws/${this.ws.id}/notes/${id}`, { base: cur.version, version: cur.version + 1, deleted: true });
        this.notes.set(id, { version: cur.version + 1, note: null });
        return;
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'conflict') throw e;
        await this.pull();
      }
    }
    throw new ApiError(409, 'conflict');
  }

  async saveMeta(meta: Meta): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = this.metaVersion + 1;
      const ct = await seal(this.keys, { ws: this.ws.id, kind: 'meta', id: 'meta', version }, meta);
      try {
        await this.call('PUT', `/api/ws/${this.ws.id}/meta`, { base: this.metaVersion, version, ct });
        this.meta = meta;
        this.metaVersion = version;
        return;
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'conflict') throw e;
        await this.pull();
      }
    }
    throw new ApiError(409, 'conflict');
  }

  /** Closes this workspace on the server (all ciphertext deleted). */
  async close(): Promise<void> {
    await this.call('DELETE', `/api/ws/${this.ws.id}`);
    this.closed = true;
  }

  /** Live notes, decrypted. */
  live(): Array<[string, Note]> {
    const out: Array<[string, Note]> = [];
    for (const [id, e] of this.notes) if (e.note) out.push([id, e.note]);
    return out;
  }
}

// ---------------------------------------------------------------- backups

/** Encrypted backup: a JSON file whose content is sealed with a key derived from a passphrase. */
export interface BackupFile {
  app: 'flaghive';
  v: 1;
  salt: string;
  iter: number;
  iv: string;
  ct: string;
}

async function passKey(pass: string, salt: Uint8Array, iter: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass) as BufferSource, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: iter },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export const BACKUP_ITER = 600_000;

export async function exportBackup(meta: Meta, notes: Note[], pass: string, iter = BACKUP_ITER): Promise<BackupFile> {
  if (pass.length < 10) throw new Error('weak_passphrase');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await passKey(pass, salt, iter);
  const body = new TextEncoder().encode(JSON.stringify({ meta, notes, at: Date.now() }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: new TextEncoder().encode('flaghive-backup/v1') as BufferSource }, key, body as BufferSource));
  return { app: 'flaghive', v: 1, salt: b64url(salt), iter, iv: b64url(iv), ct: b64url(ct) };
}

export async function importBackup(file: unknown, pass: string): Promise<{ meta: Meta; notes: Note[] }> {
  const f = file as BackupFile;
  const okStr = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;
  if (
    !f || f.app !== 'flaghive' || f.v !== 1 || !Number.isInteger(f.iter) || f.iter < 100_000 || f.iter > 5_000_000 ||
    !okStr(f.salt, 32) || !okStr(f.iv, 32) || !okStr(f.ct, 15_000_000)
  ) throw new Error('bad_backup');
  const key = await passKey(pass, fromB64url(f.salt), f.iter);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64url(f.iv) as BufferSource, additionalData: new TextEncoder().encode('flaghive-backup/v1') as BufferSource },
      key,
      fromB64url(f.ct) as BufferSource,
    );
  } catch {
    throw new Error('wrong_passphrase');
  }
  const data = JSON.parse(new TextDecoder().decode(plain)) as { meta: unknown; notes: unknown[] };
  return { meta: cleanMeta(data.meta), notes: Array.isArray(data.notes) ? data.notes.slice(0, 300).map(cleanNote) : [] };
}
