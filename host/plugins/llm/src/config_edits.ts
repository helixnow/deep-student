import { ConfigError } from './config_errors.ts';

export class CatalogEditConflict extends ConfigError {}

export function editConflict(): ConfigError {
  return new CatalogEditConflict('conflict', '配置已在其他窗口更改，请刷新后重试');
}

// Both snapshots have already passed through the same serde defaults. Containers
// (headers, backup keys, extraBody) are edited as a unit, never by array index.
function equal(left: unknown, right: unknown): boolean {
  return left === right || (typeof left === 'object' && typeof right === 'object'
    && JSON.stringify(left) === JSON.stringify(right));
}

export function mergeFields<T extends object>(base: T, submitted: T, current: T): T {
  const merged = { ...current };
  let changed = false;
  for (const key of Object.keys({ ...base, ...submitted }) as (keyof T)[]) {
    if (equal(submitted[key], base[key]) || equal(submitted[key], current[key])) continue;
    if (!equal(base[key], current[key])) throw editConflict();
    merged[key] = submitted[key];
    changed = true;
  }
  return changed ? merged : current;
}

/** Only absence from the caller's own list of previously seen IDs means deletion. */
export function mergeRows<T extends { id: string }>(
  base: readonly T[], submitted: readonly T[], current: readonly T[],
): T[] {
  const before = new Map(base.map(row => [row.id, row]));
  const next = new Map(submitted.map(row => [row.id, row]));
  const latest = new Map(current.map(row => [row.id, row]));
  if (before.size !== base.length || next.size !== submitted.length || latest.size !== current.length) {
    throw editConflict();
  }
  for (const [id, original] of before) {
    if (next.has(id)) continue;
    const existing = latest.get(id);
    if (!existing) continue;
    // A delete affects every field. The user has not seen a concurrent edit
    // to this row (and deleting a vendor also removes all of its profiles).
    const keys = Object.keys({ ...original, ...existing }) as (keyof T)[];
    if (keys.some(key => !equal(original[key], existing[key]))) throw editConflict();
    latest.delete(id);
  }
  for (const row of submitted) {
    const original = before.get(row.id);
    const existing = latest.get(row.id);
    if (original === undefined) {
      if (existing && !equal(existing, row)) throw editConflict();
      latest.set(row.id, existing ?? row);
    } else if (existing === undefined) {
      // An unrelated edit from a stale list must not bring a deleted item back.
      if (!equal(original, row)) throw editConflict();
    } else {
      latest.set(row.id, mergeFields(original, row, existing));
    }
  }
  return [...latest.values()];
}
