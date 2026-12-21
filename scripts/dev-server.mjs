// Local dev: Vite + the real handlers on an in-memory SQLite D1. Not deployed.
import { createServer } from 'vite';
import { readFileSync } from 'node:fs';

let api;
const vite = await createServer({ server: { port: 5199, host: '127.0.0.1' }, appType: 'spa', plugins: [{ name: 'api', configureServer(s) { s.middlewares.use((req, res, next) => api(req, res, next)); } }] });
const h = await vite.ssrLoadModule('/server/handlers.ts');
const { fakeD1 } = await vite.ssrLoadModule('/test/fakes.ts');
const DB = fakeD1();
DB.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
globalThis.__DB = DB;
const env = { DB, RL_SALT: 'dev' };
api = async (req, res, next) => {
  if (!req.url.startsWith('/api/')) return next();
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const url = 'http://' + req.headers.host + req.url;
  const headers = { ...req.headers, 'cf-connecting-ip': req.headers['x-ip'] || '127.0.0.1' };
  const r = new Request(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
  const p = new URL(url).pathname; let m; let out;
  if (p === '/api/ws' && r.method === 'POST') out = await h.createWorkspace(r, env);
  else if ((m = /^\/api\/ws\/([^/]+)\/sync$/.exec(p))) out = await h.sync(r, env, m[1]);
  else if ((m = /^\/api\/ws\/([^/]+)\/meta$/.exec(p))) out = await h.putMeta(r, env, m[1]);
  else if ((m = /^\/api\/ws\/([^/]+)\/notes\/([^/]+)$/.exec(p))) out = await h.putNote(r, env, m[1], m[2]);
  else if ((m = /^\/api\/ws\/([^/]+)$/.exec(p)) && r.method === 'DELETE') out = await h.closeWorkspace(r, env, m[1]);
  else if (p === '/api/_dump') out = Response.json([(await DB.prepare('SELECT * FROM workspaces').all()).results, (await DB.prepare('SELECT * FROM notes').all()).results]);
  else out = new Response('{}', { status: 404 });
  res.statusCode = out.status;
  out.headers.forEach((v, k) => res.setHeader(k, v));
  res.end(Buffer.from(await out.arrayBuffer()));
};
await vite.listen();
console.log('ready');
