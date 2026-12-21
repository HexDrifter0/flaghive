-- Flaghive D1 schema (created automatically on first request; see server/schema.ts).
-- The server stores ciphertext plus the minimum needed to sync:
--   workspaces: random id, SHA-256 of the API token, encrypted team name, counters, timestamps
--   notes:      ids, version, sequence number, ciphertext (NULL when deleted), timestamp
--   rl:         rate-limit counters keyed by an HMAC of the client IP

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  meta TEXT,
  meta_version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  touched INTEGER NOT NULL,
  closed INTEGER
);

CREATE TABLE IF NOT EXISTS notes (
  ws TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  ct TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL,
  PRIMARY KEY (ws, id)
);

CREATE INDEX IF NOT EXISTS notes_ws_seq ON notes (ws, seq);

CREATE TABLE IF NOT EXISTS rl (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  exp INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS rl_exp ON rl (exp);
