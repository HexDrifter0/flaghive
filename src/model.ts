// What lives inside each encrypted note. The server never sees any of it.
export const CATEGORIES = ['web', 'pwn', 'rev', 'crypto', 'forensics', 'misc', 'osint', 'hw'] as const;
export type Category = (typeof CATEGORIES)[number];
export const STATUSES = ['todo', 'working', 'stuck', 'solved'] as const;
export type Status = (typeof STATUSES)[number];

export interface Note {
  title: string;
  category: Category;
  points: number;
  status: Status;
  assignee: string;
  flag: string;
  body: string; // markdown
  editedBy: string;
  editedAt: number; // ms
}

export function blankNote(by: string): Note {
  return { title: '', category: 'web', points: 0, status: 'todo', assignee: '', flag: '', body: '', editedBy: by, editedAt: Date.now() };
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Decrypted data is still untrusted (a teammate's client could be modified): coerce every field. */
export function cleanNote(v: unknown): Note {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const category = (CATEGORIES as readonly string[]).includes(o.category as string) ? (o.category as Category) : 'misc';
  const status = (STATUSES as readonly string[]).includes(o.status as string) ? (o.status as Status) : 'todo';
  const points = typeof o.points === 'number' && Number.isFinite(o.points) ? Math.max(0, Math.min(100000, Math.round(o.points))) : 0;
  const editedAt = typeof o.editedAt === 'number' && Number.isFinite(o.editedAt) ? o.editedAt : 0;
  return {
    title: str(o.title, 120),
    category,
    points,
    status,
    assignee: str(o.assignee, 40),
    flag: str(o.flag, 300),
    body: str(o.body, 30000),
    editedBy: str(o.editedBy, 40),
    editedAt,
  };
}

export interface Meta {
  team: string;
  ctf: string;
}

export function cleanMeta(v: unknown): Meta {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return { team: str(o.team, 60), ctf: str(o.ctf, 80) };
}
