# Flaghive

**A CTF team board where the server is blind.**

Flaghive is a shared notebook for CTF teams, in the spirit of CTFNote, with one difference: every challenge, note, payload and flag is encrypted in the browser before it leaves. The server stores ciphertext and a few counters. It can't read your board, and neither can anyone who dumps its database.

Live: https://flaghive.pages.dev

![Flaghive board](docs/board.png)

## What it does

- **Team board.** One card per challenge: category, points, status (todo / working / stuck / solved), who is on it.
- **Notes.** Markdown with code blocks and one-click copy, rendered safely (no HTML from notes ever reaches the page).
- **Flags.** Masked by default, show and copy buttons.
- **Live sync.** Teammates' changes show up within a few seconds.
- **No lost work.** Two people editing the same challenge get a three-way merge. If both rewrote the notes, both versions are kept.
- **Invite link = access.** No accounts. Send the link, they're in.
- **Rotate key.** Removing someone? One click re-encrypts everything into a new board and wipes the old one. Old links stop working.
- **Encrypted backup.** Download the board as a file sealed with a passphrase (PBKDF2, 600k rounds, AES-GCM). Restore it into any board.
- Phone-friendly, respects reduced motion, no trackers, no third-party requests.

## How the crypto works

```
invite link:  https://flaghive.pages.dev/#<workspace id>.<256-bit key>
                                         └──── never sent to the server ────┘
key ──HKDF-SHA256(salt = workspace id)──┬─► AES-256-GCM key  (encrypts notes and team name)
                                        └─► API token        (server stores only SHA-256 of it)
```

- Each note is sealed with AES-256-GCM, a fresh 96-bit IV, and **associated data** `workspace | kind | note id | version`. The server can't swap two notes, move a note between boards, or replay an old version as a new one: decryption fails and the card shows as unreadable.
- Plaintext is **padded** to 1, 2, 4, 8, 16 or 32 KB before encryption, so ciphertext size says little about content.
- The API token proves you hold the key without revealing it. Wrong token and unknown board return the same 404, and wrong guesses are rate-limited per IP.
- Decrypted notes are still treated as untrusted (a teammate's client could be modified): every field is type-checked and length-capped, and Markdown is turned into DOM nodes with `textContent`. Only `http(s)` links survive.
- Strict CSP: `default-src 'none'`, scripts and styles from self only, no inline code.

## Threat model, said plainly

| Who | Can they read your notes? |
|---|---|
| Someone with the database (Cloudflare, a breach, us) | No. Ciphertext, hashes and counters only. |
| A network attacker | No. HTTPS plus the key never leaves the browser. |
| A stranger guessing ids | No. 128-bit id + 256-bit key, wrong guesses rate-limited. |
| Anyone with the invite link | **Yes.** The link is the key. Share it like a password. |
| A removed teammate | Yes, until you rotate the key. Then no. |
| Whoever controls the JavaScript this site serves | Yes, in principle. That's true of every web-based E2E app. The code is here so you can check it, or self-host. |

The server still learns some **metadata**: how many notes a board has, rough sizes (bucketed), when people sync and edit, and IP addresses at request time (rate-limit rows store an HMAC of the IP, not the IP). It does not learn titles, categories, points, statuses, names, notes or flags.

Boards unused for 90 days are deleted.

## Stack

TypeScript, Vite, no framework. Cloudflare Pages + Pages Functions + D1 (free tier). Web Crypto only, no crypto libraries.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the module map and data flow.

## Run it

```sh
npm ci
npm run dev        # Vite + the real API on in-memory SQLite, http://127.0.0.1:5199
npm run check      # typecheck + tests + build
```

## Tests

`npm test` (Vitest, real SQL on `node:sqlite`):

- Crypto: key derivation, fresh IVs, wrong key, size cap, padding, link parsing
- Server blindness: after real use, the database contains no title, flag, note, team name, key, token or IP
- Tampering: swapped notes, replayed old versions and flipped bytes all fail to decrypt
- Sync: two clients through an invite link, paged sync past 100 notes, deletes, team rename races
- Conflicts: concurrent edits to different fields merge; clashing note bodies keep both
- API: origin check, body validation, no overwrite of an existing board, per-IP create limit, bad-token lockout, note cap, fail-closed without the rate-limit secret, cleanup of idle boards
- Encrypted backup round trip and wrong passphrase

CI runs typecheck, tests, build, `npm audit`, CodeQL and gitleaks.

## Deploy your own (free)

1. Fork, then create a Cloudflare Pages project from the repo. Build `npm run build`, output `dist`.
2. Create a D1 database, bind it as `DB` (or put its id in `wrangler.toml`). Tables are created on first request.
3. Add a secret `RL_SALT` with a long random string.

## License

MIT · by HexDrifter
