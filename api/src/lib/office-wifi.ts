/**
 * The office Wi-Fi (103): a phone connected to an access point (BSSID) registered for an office is in that office.
 * Wi-Fi reaches a few tens of metres, so it is better evidence indoors than a GPS fix bouncing off the walls; it is
 * used NEXT TO the location (never alone against a fake location: a mocked reading stays refused / an exit).
 */
import { one, type Q } from '../db.ts';

const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
/** Android's placeholder when the app may not read the Wi-Fi, and the all-zero / broadcast addresses: never a match */
const NONE = new Set(['02:00:00:00:00:00', '00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff']);

export function normBssid(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().replace(/-/g, ':');
  return MAC.test(s) && !NONE.has(s) ? s : null;
}

/** validates the list an admin saves: [{ bssid, ssid? }], at most 40, no duplicates */
export function validateWifi(v: unknown): { ok: true; list: { bssid: string; ssid: string | null }[] } | { ok: false; error: string } {
  if (!Array.isArray(v)) return { ok: false, error: 'wifi must be a list' };
  if (v.length > 40) return { ok: false, error: 'At most 40 Wi-Fi access points per office' };
  const out: { bssid: string; ssid: string | null }[] = [];
  for (const x of v) {
    const bssid = normBssid((x as any)?.bssid);
    if (!bssid) return { ok: false, error: `Invalid access point address (BSSID): ${String((x as any)?.bssid ?? '')}` };
    if (out.some((y) => y.bssid === bssid)) continue;
    const ssid = typeof (x as any)?.ssid === 'string' ? (x as any).ssid.replace(/^"|"$/g, '').trim().slice(0, 64) || null : null;
    out.push({ bssid, ssid });
  }
  return { ok: true, list: out };
}

/** the active office whose Wi-Fi this phone is connected to, or null (also null before 103 is installed) */
export async function officeByWifi(q: Q, bssid: unknown): Promise<{ id: string; name: string } | null> {
  const b = normBssid(bssid);
  if (!b) return null;
  try {
    return (await one(q, `SELECT id, name FROM work_locations
                          WHERE active AND wifi_networks @> jsonb_build_array(jsonb_build_object('bssid', $1::text)) LIMIT 1`, [b])) ?? null;
  } catch (e: any) {
    if (e?.code === '42703') return null; // 103 not installed yet
    throw e;
  }
}

/** a signal at least this loud (dBm) = the phone is inside, a wall or two from the router (the app uses the same) */
export const WIFI_STRONG_RSSI = -75;
/** a scan older than this (seconds) says nothing */
export const WIFI_MAX_AGE_S = 180;

/** the access points a phone reports hearing (`wifiSeen`): [{ bssid, rssi, ageSec }] — at most 20, bad entries dropped */
export function parseSeen(v: unknown): { bssid: string; rssi: number; ageS: number }[] {
  if (!Array.isArray(v)) return [];
  const out: { bssid: string; rssi: number; ageS: number }[] = [];
  for (const x of v.slice(0, 20)) {
    const bssid = normBssid((x as any)?.bssid);
    const rssi = (x as any)?.rssi, age = (x as any)?.ageSec ?? 0;
    if (!bssid || typeof rssi !== 'number' || !Number.isFinite(rssi) || rssi > 0 || rssi < -127) continue;
    if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) continue;
    out.push({ bssid, rssi, ageS: age });
  }
  return out;
}

/**
 * What the office Wi-Fi says (next to the GPS): «connected» to an office access point / «strong» = hears one loudly
 * (in the office) / «weak» = hears one faintly (near it) / null = hears none, or no office Wi-Fi is registered.
 */
export async function officeWifiPresence(q: Q, connected: unknown, seen: unknown): Promise<'connected' | 'strong' | 'weak' | null> {
  if (await officeByWifi(q, connected)) return 'connected';
  const fresh = parseSeen(seen).filter((s) => s.ageS <= WIFI_MAX_AGE_S);
  if (!fresh.length) return null;
  let known: string[];
  try {
    known = (await q.query(`SELECT DISTINCT w->>'bssid' AS bssid FROM work_locations l, jsonb_array_elements(COALESCE(l.wifi_networks, '[]'::jsonb)) w
                             WHERE l.active AND w->>'bssid' = ANY($1::text[])`, [fresh.map((s) => s.bssid)])).rows.map((r: any) => r.bssid);
  } catch (e: any) {
    if (e?.code === '42703') return null; // 103 not installed yet
    throw e;
  }
  const mine = fresh.filter((s) => known.includes(s.bssid));
  if (!mine.length) return null;
  return mine.some((s) => s.rssi >= WIFI_STRONG_RSSI) ? 'strong' : 'weak';
}

/**
 * The office Wi-Fi at a punch (2026-12-02): connected to an office access point, or hearing one loudly in a fresh scan
 * (the same rule as the shift follow-up) — the office it belongs to, and how it was known. null = neither.
 */
export async function officeByWifiEvidence(q: Q, connected: unknown, seen: unknown): Promise<{ id: string; name: string; via: 'connected' | 'scan' } | null> {
  const byConnection = await officeByWifi(q, connected);
  if (byConnection) return { ...byConnection, via: 'connected' };
  const loud = parseSeen(seen).filter((s) => s.ageS <= WIFI_MAX_AGE_S && s.rssi >= WIFI_STRONG_RSSI).sort((x, y) => y.rssi - x.rssi);
  for (const s of loud) {
    const o = await officeByWifi(q, s.bssid);
    if (o) return { ...o, via: 'scan' };
  }
  return null;
}
