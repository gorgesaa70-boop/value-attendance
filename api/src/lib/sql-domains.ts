import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { TABLE_DOMAIN, type Domain } from '../db-domains.ts';
import { route } from '../db-router.ts';

/**
 * Static map of the API's SQL to the 4 databases (plan phase 1): every template literal in src/** that reads or writes
 * tables, and the domains of those tables. A statement whose tables live in two databases cannot run once the split is
 * enabled; phase 1 rewrites each one. test/db-domains.test.ts keeps the count from growing. Replica-aware (2026-11-30):
 * reading a replicated table does not make a statement cross-database (db-router.ts route()).
 */
export interface SqlUse { file: string; line: number; tables: string[]; domains: Domain[] }

const TABLE_REF = /\b(?:from|join|into|update|table|references|truncate)\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gi;

export function sqlUses(srcDir: string): SqlUse[] {
  const out: SqlUse[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts')) scan(p);
    }
  };
  const scan = (p: string) => {
    const text = readFileSync(p, 'utf8');
    const re = /`([^`]*)`/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const body = m[1];
      const tables = new Set<string>();
      let t: RegExpExecArray | null;
      TABLE_REF.lastIndex = 0;
      while ((t = TABLE_REF.exec(body))) { const name = t[1].toLowerCase(); if (TABLE_DOMAIN.has(name)) tables.add(name); }
      if (!tables.size) continue;
      // as the router sees it: a READ of a replicated table (identity, catalogue, sale records) runs in any database
      const domains = route(body).domains;
      if (!domains.length) continue;
      out.push({ file: relative(srcDir, p), line: text.slice(0, m.index).split('\n').length, tables: [...tables].sort(), domains });
    }
  };
  walk(srcDir);
  return out;
}

/** cross-database statements: identity = only core + one other domain (employees, files…); business = two non-core domains */
export function crossDomain(uses: SqlUse[]) {
  const cross = uses.filter((u) => u.domains.length > 1);
  const business = cross.filter((u) => u.domains.filter((d) => d !== 'core').length > 1);
  const perFile = (list: SqlUse[]) => {
    const m: Record<string, number> = {};
    for (const u of list) m[u.file] = (m[u.file] ?? 0) + 1;
    return Object.fromEntries(Object.entries(m).sort());
  };
  return { total: uses.length, cross: cross.length, business: business.length, crossPerFile: perFile(cross), businessPerFile: perFile(business) };
}
