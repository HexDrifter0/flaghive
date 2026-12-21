# Architecture

## Purpose

Flaghive is a shared CTF notebook where all team content is end-to-end encrypted. The browser does all the crypto. The server is a dumb, rate-limited store of ciphertext that orders changes so clients can sync.

## Repo map

```
index.html                 single page shell (no inline script or style)
src/
  crypto.ts                keys, invite links, seal/open (AES-256-GCM + AAD + padding), base64url
  model.ts                 Note / Meta types and cleanNote/cleanMeta (validate decrypted data)
  client.ts                Board: sync loop, optimistic saves, 3-way merge, delete, rename, close;
                           encrypted backup export/import (PBKDF2)
  markdown.ts              tiny Markdown subset parsed to plain data (no HTML)
  main.ts                  UI: landing, board grid, note drawer, menu actions, polling
  style.css                all styling
server/
  env.ts                   bindings (DB, RL_SALT) and every limit in one place
  schema.ts                D1 tables, created on first request
  handlers.ts              API handlers, auth, rate limits, cleanup
functions/api/             Cloudflare Pages Functions routes (thin wrappers around handlers)
  _middleware.ts           ensures schema, turns crashes into a JSON 500
  ws/index.ts              POST   /api/ws                    create board
  ws/[id]/sync.ts          GET    /api/ws/:id/sync?since=N   changes after N
  ws/[id]/notes/[nid].ts   PUT    /api/ws/:id/notes/:nid     create/update/delete a note
  ws/[id]/meta.ts          PUT    /api/ws/:id/meta           rename board
  ws/[id]/index.ts         DELETE /api/ws/:id                close board (wipe notes)
public/_headers            CSP and security headers
schema.sql                 readable copy of the schema (a test keeps it in sync)
scripts/dev-server.mjs     local dev: Vite + real handlers on in-memory SQLite
test/                      Vitest: crypto, API, sync, tamper and blindness tests
```

## Data flow

1. **Create.** The browser makes a random 16-byte board id and 32-byte key. HKDF turns the key into an AES key and an API token. It sends `{id, SHA-256(token), seal(team name)}`. The link `/#id.key` is shown to the user; the fragment never goes over the network.
2. **Open.** A teammate opens the link. The browser derives the same AES key and token from the fragment, then calls `/sync?since=0` with `Authorization: Bearer <token>`.
3. **Sync.** Every write bumps a per-board `seq`, and the note row stores the `seq` of its last change. Clients poll `/sync?since=<last seq>` (every 3 s while visible, 20 s in background, backing off on errors) and get only changed rows, 100 per page.
4. **Save.** A save sends `{base, version = base + 1, ct}`. The server writes only if the stored version equals `base` (compare-and-set in one D1 batch with the `seq` bump). On mismatch it returns 409 with the current ciphertext; the client decrypts it, merges field by field against the last copy it saw, and retries.
5. **Delete** leaves a tombstone row (no ciphertext) for 30 days so offline clients learn about it.
6. **Rotate key.** The client creates a new board, re-encrypts every live note into it, then closes the old one. Closing deletes all its notes; anyone using the old link gets 410 and a "board closed" screen.

## Security boundaries

| Boundary | What crosses it | Protection |
|---|---|---|
| URL fragment → network | nothing | browsers don't send `#...` |
| Browser → server | board id, SHA-256 of token (once), bearer token, ciphertext, version numbers | HTTPS, AES-GCM with AAD, padding |
| Server → browser | ciphertext, version numbers | AAD binds each blob to board, note and version; tampering = decrypt failure, shown as "unreadable" |
| Decrypted note → DOM | user text | `cleanNote` caps and type-checks; Markdown rendered with `textContent`; only http(s) links |
| Page → anything else | nothing | CSP `default-src 'none'`, `connect-src 'self'`, no third-party assets |

Server-side controls: 404 for both unknown board and wrong token, per-IP bad-token lockout (30/hour), per-IP and per-board write limits, per-IP and global daily create limits, caps on body size, ciphertext size, notes per board and total boards, same-origin check on writes, IPs stored only as HMAC with a secret salt (fails closed if the salt is missing), cleanup of idle boards (90 days), closed boards (30 days) and old rate-limit rows.

## Run, test, deploy

```sh
npm ci
npm run dev      # http://127.0.0.1:5199, in-memory DB
npm test         # Vitest
npm run check    # typecheck (app, worker, tests) + tests + build
```

Deploy: Cloudflare Pages builds `npm run build` into `dist`; the `functions/` folder becomes the API. Bindings: D1 as `DB`, secret `RL_SALT`. CI (GitHub Actions) runs typecheck, tests, build, `npm audit`, CodeQL and gitleaks.

## Risks and limits

- **Link = access.** No per-member keys; removal means rotating. Per-member key wrapping is the natural next step.
- **Served-code trust.** A malicious deploy could ship JS that leaks keys. Mitigation today: open source and a strict CSP. Possible later: a signed release / browser extension check.
- **Metadata.** Note count, size buckets, timing and request IPs are visible to the server and Cloudflare.
- **Polling, not push.** Durable Objects/WebSockets would cost money on Cloudflare; a few seconds of delay is the trade.
- **Merge is per field.** Simultaneous edits to the same note body keep both texts with a marker rather than merging lines.
- **Free-tier ceilings.** D1 daily read/write limits; the global create cap and board cap keep usage inside them.
