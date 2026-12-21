// Flaghive crypto. Runs in the browser (Web Crypto) and in tests (Node).
//
// One random 256-bit workspace key lives only in the invite link's #fragment.
// From it we derive, with HKDF-SHA-256:
//   - an AES-256-GCM key that encrypts every note and the team name, and
//   - an auth token the server checks (it stores only SHA-256 of the token).
// The token lets the server tell teammates from strangers without ever
// holding anything that can decrypt.

export const VERSION = 1;
const enc = new TextEncoder();
const dec = new TextDecoder();

export const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
export const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('bad_base64');
  const pad = text.length % 4 === 2 ? '==' : text.length % 4 === 3 ? '=' : text.length % 4 === 0 ? '' : null;
  if (pad === null) throw new Error('bad_base64');
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export interface WorkspaceSecret {
  id: string; // 16 random bytes, public (it is in the API path)
  key: string; // 32 random bytes, secret (only in the #fragment)
}

export function newWorkspace(): WorkspaceSecret {
  return { id: b64url(randomBytes(16)), key: b64url(randomBytes(32)) };
}

/** "#<id>.<key>" */
export function toFragment(ws: WorkspaceSecret): string {
  return `#${ws.id}.${ws.key}`;
}

export function parseFragment(hash: string): WorkspaceSecret | null {
  const m = /^#?([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(hash.trim());
  if (!m) return null;
  return { id: m[1]!, key: m[2]! };
}

/** Accepts a full invite URL or just the fragment. */
export function parseInvite(text: string): WorkspaceSecret | null {
  const t = text.trim();
  const i = t.indexOf('#');
  return parseFragment(i >= 0 ? t.slice(i) : t);
}

export interface Keys {
  aes: CryptoKey;
  token: string; // bearer token for the API
}

export async function deriveKeys(ws: WorkspaceSecret): Promise<Keys> {
  const raw = fromB64url(ws.key);
  if (raw.length !== 32) throw new Error('bad_key');
  const ikm = await crypto.subtle.importKey('raw', raw as BufferSource, 'HKDF', false, ['deriveKey', 'deriveBits']);
  // The workspace id is the salt, so the same key bytes can never be reused
  // across two workspaces with the same derived keys.
  const salt = enc.encode(`flaghive/v${VERSION}/${ws.id}`);
  const aes = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('notes-aes-gcm') },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('api-auth') }, ikm, 256);
  return { aes, token: b64url(new Uint8Array(bits)) };
}

/** What the server stores and compares: hex SHA-256 of the bearer token. */
export async function verifierFor(token: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(token)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Ciphertexts are padded to these sizes so the server can't tell a short note from a long one. */
export const BUCKETS = [1024, 2048, 4096, 8192, 16384, 32768];
export const MAX_PLAINTEXT = BUCKETS[BUCKETS.length - 1]! - 4;

/** Binds a ciphertext to where it belongs, so the server can't swap or relabel blobs. */
export interface Slot {
  ws: string;
  kind: 'note' | 'meta';
  id: string; // note id, or "meta"
  version: number;
}

function aad(slot: Slot): Uint8Array {
  return enc.encode(`flaghive/v${VERSION}|${slot.ws}|${slot.kind}|${slot.id}|${slot.version}`);
}

export async function seal(keys: Keys, slot: Slot, value: unknown): Promise<string> {
  const body = enc.encode(JSON.stringify(value));
  if (body.length > MAX_PLAINTEXT) throw new Error('too_large');
  const size = BUCKETS.find((b) => b >= body.length + 4)!;
  const padded = new Uint8Array(size);
  new DataView(padded.buffer).setUint32(0, body.length);
  padded.set(body, 4);
  const iv = randomBytes(12);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(slot) as BufferSource }, keys.aes, padded as BufferSource),
  );
  const out = new Uint8Array(1 + 12 + ct.length);
  out[0] = VERSION;
  out.set(iv, 1);
  out.set(ct, 13);
  return b64url(out);
}

export async function open<T = unknown>(keys: Keys, slot: Slot, blob: string): Promise<T> {
  const bytes = fromB64url(blob);
  if (bytes.length < 1 + 12 + 16 + 4 || bytes[0] !== VERSION) throw new Error('bad_blob');
  let padded: Uint8Array;
  try {
    padded = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bytes.subarray(1, 13) as BufferSource, additionalData: aad(slot) as BufferSource },
        keys.aes,
        bytes.subarray(13) as BufferSource,
      ),
    );
  } catch {
    throw new Error('decrypt_failed');
  }
  const len = new DataView(padded.buffer, padded.byteOffset).getUint32(0);
  if (len > padded.length - 4) throw new Error('bad_blob');
  return JSON.parse(dec.decode(padded.subarray(4, 4 + len))) as T;
}
