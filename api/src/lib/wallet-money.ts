import { invalid } from '../http/errors.ts';

/**
 * Money of the Internal Wallet (المحفظة الداخلية), in piastres (1 EGP = 100): every sum and split is done on whole
 * numbers, so 600 / 4, 100 / 3 or 0.10 + 0.20 never drift. The database keeps numeric(12,2).
 */
export const MAX_EGP = 1_000_000;

/** an amount in EGP (a JSON number, > 0, at most 2 decimals, ≤ MAX_EGP) → piastres */
export function piastres(v: unknown, field: string, opts: { allowZero?: boolean } = {}): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw invalid(`${field} must be a number`, { field });
  const p = Math.round(v * 100);
  if (Math.abs(v * 100 - p) > 1e-6) throw invalid('المبلغ بحد أقصى قرشين بعد العلامة', { field, reason: 'wallet_precision' });
  if (p < (opts.allowZero ? 0 : 1)) throw invalid('المبلغ لازم يكون أكبر من صفر', { field });
  if (p > MAX_EGP * 100) throw invalid('المبلغ أكبر من المسموح', { field });
  return p;
}

/** a numeric(12,2) value read from the database (already a JS number) → piastres */
export const toP = (v: unknown): number => Math.round(Number(v ?? 0) * 100);
/** piastres → EGP number (for JSON and numeric parameters) */
export const egp = (p: number): number => p / 100;
/** piastres → numeric text for SQL (exact, never a float string like 0.30000000000000004) */
export const sqlMoney = (p: number): string => `${p < 0 ? '-' : ''}${Math.floor(Math.abs(p) / 100)}.${String(Math.abs(p) % 100).padStart(2, '0')}`;
/** «250 ج.م» / «1,250.50 ج.م» */
export const label = (p: number): string =>
  `${(p / 100).toLocaleString('en-US', { minimumFractionDigits: p % 100 ? 2 : 0, maximumFractionDigits: 2 })} ج.م`;

/**
 * Equal split of [totalP] between [n] people: everyone gets floor(total / n); the piastres left over (fewer than n) go
 * one each to the first people of the list. The parts always add up to the total exactly.
 */
export function equalSplit(totalP: number, n: number): number[] {
  if (!Number.isInteger(totalP) || totalP < 1) throw invalid('totalAmount must be positive', { field: 'totalAmount' });
  if (!Number.isInteger(n) || n < 1) throw invalid('Choose the participants', { field: 'participants' });
  const base = Math.floor(totalP / n);
  const extra = totalP - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}
