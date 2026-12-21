// Bindings and secrets configured in the Cloudflare Pages project.
export interface Env {
  DB: D1Database;
  /** Secret salt for hashing client IPs in the rate-limit table. */
  RL_SALT?: string;
}

export const LIMITS = {
  /** Largest ciphertext accepted (base64url chars). Matches the 32 KiB top padding bucket. */
  maxBlob: 44_000,
  /** Live (not deleted) notes per workspace. */
  maxNotes: 300,
  /** Notes returned per sync page. */
  pageSize: 100,
  /** New workspaces per IP per day. */
  createPerIpDay: 10,
  /** New workspaces per day, all users. Keeps D1 inside the free tier. */
  createGlobalDay: 300,
  /** Total workspaces kept. */
  maxWorkspaces: 3000,
  /** Writes per workspace per minute (a busy team of 8 stays well under). */
  writesPerWsMinute: 120,
  /** Writes per IP per minute, across workspaces. */
  writesPerIpMinute: 150,
  /** Failed auth attempts per IP per hour. */
  badAuthPerIpHour: 30,
  /** Workspaces untouched this long are deleted (seconds). */
  idleSeconds: 90 * 86400,
  /** Closed workspaces keep a "closed" marker this long, then vanish. */
  closedSeconds: 30 * 86400,
  /** Deleted-note markers are kept this long so offline teammates learn about them. */
  tombstoneSeconds: 30 * 86400,
  /** Request body cap (bytes). */
  maxBody: 64 * 1024,
};
