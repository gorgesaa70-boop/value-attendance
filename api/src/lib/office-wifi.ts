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
