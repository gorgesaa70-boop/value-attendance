import { createServer } from 'node:http';
import { createDb } from './db.ts';
import { resolveDomainUrls, createDbs, poolMax, SPLIT_ENABLED, splitSetting } from './db-split.ts';
import { createRouterDb } from './db-router.ts';
import { buildRouter } from './app.ts';
import { createHandler } from './http/router.ts';
import { systemClock } from './lib/time.ts';

let resolved: ReturnType<typeof resolveDomainUrls>;
try { resolved = resolveDomainUrls(process.env); } catch (e: any) { console.error(String(e?.message ?? e)); process.exit(2); }
const port = Number(process.env.PORT ?? 8095);
const host = process.env.HOST ?? '127.0.0.1';
const corsOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:8096,http://127.0.0.1:8096').split(',').map((s) => s.trim()).filter(Boolean);

const log = (o: object) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));
log({ level: splitSetting(process.env) === 'invalid' ? 'warn' : 'info', msg: 'database mode', split: splitSetting(process.env), splitEnabled: SPLIT_ENABLED });
if (resolved.ignored.length) log({ level: 'warn', msg: 'single-database build: domain database variables are set but not used yet', ignored: resolved.ignored });
const dbs = createDbs(resolved.urls, (u) => createDb(u, poolMax(process.env, new Set(Object.values(resolved.urls)).size)));
const router = buildRouter({ db: createRouterDb(dbs, SPLIT_ENABLED), dbs, clock: systemClock });
createServer(createHandler(router, { corsOrigins, log })).listen(port, host, () => {
  log({ level: 'info', msg: `Value Attendance API on http://${host}:${port}`, routes: router.list().length });
});
