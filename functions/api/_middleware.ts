import type { Env } from '../../server/env';
import { ensureSchema } from '../../server/schema';

// Creates tables on first use. Unexpected errors return plain JSON, never stack traces.
export const onRequest: PagesFunction<Env> = async (ctx) => {
  try {
    await ensureSchema(ctx.env.DB);
    return await ctx.next();
  } catch {
    return new Response(JSON.stringify({ error: 'server_error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
};
