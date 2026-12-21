// D1 schema, created on first use. schema.sql mirrors this for reading (a test keeps them equal).
const ready = new WeakSet<D1Database>();

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  meta TEXT,
  meta_version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  touched INTEGER NOT NULL,
  closed INTEGER
)`,
  `CREATE TABLE IF NOT EXISTS notes (
  ws TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  ct TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL,
  PRIMARY KEY (ws, id)
)`,
  `CREATE INDEX IF NOT EXISTS notes_ws_seq ON notes (ws, seq)`,
  `CREATE TABLE IF NOT EXISTS rl (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  exp INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS rl_exp ON rl (exp)`,
];

export async function ensureSchema(db: D1Database): Promise<void> {
  if (ready.has(db)) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  ready.add(db);
}
