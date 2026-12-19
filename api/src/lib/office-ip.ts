import { Resolver } from 'node:dns/promises';

/**
 * 2026-12-19 (owner) — the office's Internet address as attendance evidence, for the iPhone web app (a browser can read
 * no Wi-Fi network and its location indoors is weak).
 *
 * Each office may carry a dynamic-DNS name (work_locations.ddns_host, migration 136): the office router tells the DDNS
 * provider its public address every time it changes, so the name always points at the office's current address. At a
 * punch the server resolves that name and compares it with the address the request came from (auth/ratelimit.ts
 * clientIp: only a header the platform itself writes, or the mirror's signed one — never a caller's header). Equal =
 * the phone is on the office's network.
 *
 * Safe by construction: any failure (no name, no trusted client address, a DNS error or time-out, a malformed answer)
 * is «no match» — the punch is then judged by the GPS / Wi-Fi exactly as before. A match never covers a fake, frozen or
 * impossible-jump location (attendance-location.ts decides which refusals it covers).
 *
 * Checked on the office's real network 2026-12-19: WE VDSL, the router's WAN address is the public address (no
 * carrier-grade NAT, so the address is the office's alone) and there is no IPv6.
 */

/** an answer is reused this long (the provider's own TTL is ~60 s); a mismatch always asks again before refusing */
export const DDNS_CACHE_MS = 60_000;

const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** the name as stored: lower case, no scheme / path / trailing dot; null = not a host name */
export function normalizeDdnsHost(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const h = v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  return HOST_RE.test(h) ? h : null;
}

/** one comparable form of an address: an IPv4-mapped IPv6 address becomes its IPv4, letters lower case */
export function normalizeIp(ip: string): string {
  const s = ip.trim().toLowerCase();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  return m ? m[1] : s;
}

type Lookup = (host: string) => Promise<string[]>;

async function dnsLookup(host: string): Promise<string[]> {
  const r = new Resolver({ timeout: 1500, tries: 2 });
  const [v4, v6] = await Promise.allSettled([r.resolve4(host), r.resolve6(host)]);
  return [...(v4.status === 'fulfilled' ? v4.value : []), ...(v6.status === 'fulfilled' ? v6.value : [])];
}

let lookup: Lookup = dnsLookup;
const cache = new Map<string, { at: number; ips: string[] }>();

/** tests: answer names without the network (null = back to DNS); clears the cache */
export function setDdnsLookup(fn: Lookup | null) { lookup = fn ?? dnsLookup; cache.clear(); }

async function resolve(host: string, nowMs: number, fresh: boolean): Promise<string[]> {
  const c = cache.get(host);
  if (!fresh && c && nowMs - c.at < DDNS_CACHE_MS) return c.ips;
  try {
    const ips = (await lookup(host)).map(normalizeIp);
    cache.set(host, { at: nowMs, ips });
    return ips;
  } catch {
    return [];
  }
}

export interface OfficeIpMatch { id: string; name: string; host: string }

/**
 * The office whose DDNS name points at this client address, or null. Never throws. A cached answer that does not match
 * is asked again once (the address may have just changed) before saying «no».
 */
export async function officeByIp(offices: { id: string; name: string; ddns_host?: string | null }[], clientIp: string | null | undefined,
  nowMs = Date.now()): Promise<OfficeIpMatch | null> {
  if (!clientIp) return null;
  const ip = normalizeIp(clientIp);
  const named = offices.map((o) => ({ o, host: normalizeDdnsHost(o.ddns_host) })).filter((x) => x.host);
  for (const fresh of [false, true]) {
    for (const { o, host } of named) {
      if ((await resolve(host!, nowMs, fresh)).includes(ip)) return { id: o.id, name: o.name, host: host! };
    }
  }
  return null;
}
