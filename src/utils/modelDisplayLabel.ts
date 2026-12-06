/**
 * Sibling-aware model display label resolver.
 *
 * When a user configures multiple profiles under the same vendor sharing the
 * same underlying `model` slug (e.g. a custom "DeepSeek High" profile alongside
 * the default "deepseek-chat" profile), returns the profile's custom name (or
 * disambiguates with `reasoningEffort`) instead of collapsing every sibling to
 * the raw model identifier. Single-profile models keep the concise `model` slug.
 */

export interface ModelDisplayLike {
  id?: string;
  name?: string;
  model?: string;
  vendorId?: string;
  vendorName?: string;
  baseUrl?: string;
  reasoningEffort?: string;
}

function normalizeScope(item: ModelDisplayLike): string {
  return (item.vendorId ?? item.vendorName ?? item.baseUrl ?? '').trim().toLowerCase();
}

function normalizeModelSlug(item: ModelDisplayLike): string {
  return (item.model ?? '').trim().toLowerCase();
}

function extractCustomLabel(item: ModelDisplayLike): string {
  const rawName = (item.name ?? '').trim();
  const rawModel = (item.model ?? '').trim();
  if (!rawName) return rawModel;

  const vendorPrefix = item.vendorName?.trim();
  if (vendorPrefix && rawName.toLowerCase().startsWith(`${vendorPrefix.toLowerCase()} - `)) {
    const stripped = rawName.slice(vendorPrefix.length + 3).trim();
    if (stripped) return stripped;
  }
  return rawName;
}

export function resolveDistinctModelDisplayLabel(
  item: ModelDisplayLike | undefined,
  siblings?: readonly ModelDisplayLike[] | null,
): string | undefined {
  if (!item) return undefined;
  const rawModel = (item.model ?? '').trim();
  const customLabel = extractCustomLabel(item);
  const effort = (item.reasoningEffort ?? '').trim();

  if (!siblings || siblings.length < 2 || !rawModel) {
    return rawModel || customLabel || undefined;
  }

  const myScope = normalizeScope(item);
  const mySlug = normalizeModelSlug(item);
  const sameModelSiblings = siblings.filter(
    (other) => normalizeScope(other) === myScope && normalizeModelSlug(other) === mySlug,
  );

  if (sameModelSiblings.length <= 1) {
    return rawModel || customLabel || undefined;
  }

  if (customLabel && customLabel.toLowerCase() !== rawModel.toLowerCase()) {
    const sameLabelSiblings = sameModelSiblings.filter(
      (other) => extractCustomLabel(other).toLowerCase() === customLabel.toLowerCase(),
    );
    if (sameLabelSiblings.length > 1 && effort) {
      return `${customLabel} (${effort})`;
    }
    return customLabel;
  }

  if (effort) {
    return `${rawModel} (${effort})`;
  }
  return rawModel || customLabel || undefined;
}
