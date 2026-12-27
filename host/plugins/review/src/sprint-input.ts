/** Sprint inputs from persisted JSON, plugin services and client requests. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function nullableTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function nullableFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function nonNegativeInteger(value: unknown, fallback = 0): number {
  return Math.max(0, Math.trunc(nullableFiniteNumber(value) ?? fallback));
}
