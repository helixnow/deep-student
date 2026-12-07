/**
 * Canonical resource identity helpers shared across Workbench, Learning Hub, and Mobile.
 * Resource hosts use the leaf DSTU id as canonical identity while tolerating `/id` or full DSTU paths.
 */
export function normalizeResourceInstanceKey(
  value: string | null | undefined,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const segments = trimmed.split('/').filter(Boolean);
  return segments[segments.length - 1]?.trim() || null;
}

export function sameResourceInstance(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const normalizedLeft = normalizeResourceInstanceKey(left);
  return normalizedLeft !== null && normalizedLeft === normalizeResourceInstanceKey(right);
}
