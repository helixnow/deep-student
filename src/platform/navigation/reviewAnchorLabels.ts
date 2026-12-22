import { serializeSemanticAnchor, type SemanticAnchor } from '@/ui-kernel/contracts/interop';

/** A display title is not a location. On a PDF, a rectangle is more precise than its fallback quote. */
export function reviewAnchorLocation(anchor: SemanticAnchor): string {
  const target = { ...anchor, label: undefined, aliasResourceId: undefined };
  if ((target.kind === 'pdf' && target.rect) || target.kind === 'media') {
    target.quote = undefined;
  }
  return serializeSemanticAnchor(target);
}

/** Keep solitary page badges compact. Distinguish repeated locators without exposing answers early. */
export function distinguishReviewLabels(
  entries: ReadonlyArray<{ label: string; hint?: string | null }>,
): string[] {
  const counts = new Map<string, number>();
  for (const { label } of entries) counts.set(label, (counts.get(label) ?? 0) + 1);
  const labels = entries.map(({ label, hint }) => {
    if (counts.get(label) === 1 || !hint?.trim()) return label;
    const chars = Array.from(hint.trim().replace(/\s+/g, ' '));
    const preview = chars.length > 18 ? chars.slice(0, 18).join('') + '…' : chars.join('');
    return label + ' · ' + preview;
  });
  counts.clear();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return labels.map((label) => {
    if (counts.get(label) === 1) return label;
    const ordinal = (seen.get(label) ?? 0) + 1;
    seen.set(label, ordinal);
    return label + ' · ' + ordinal;
  });
}
