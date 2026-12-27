import type { ModelProfile } from '@/types';

/** Each provider can have one favorite per model, even across distinct presets. */
export function planModelFavorites(
  profiles: readonly ModelProfile[],
  selected: ReadonlySet<string>,
  vendorId: string,
) {
  const winners = new Map<string, ModelProfile>();
  let candidates = 0;
  let hasSelectedFavorite = false;
  for (const profile of profiles) {
    if (profile.vendorId !== vendorId) continue;
    if (selected.has(profile.id)) {
      if (profile.isFavorite) hasSelectedFavorite = true;
      else candidates++;
    } else if (!profile.isFavorite) continue;

    // Preserve any existing favorite, including an unselected one. For new
    // favorites mirror the store's priority: built-in first, then list order.
    const key = profile.model.trim().toLowerCase();
    const winner = winners.get(key);
    if (!winner || profile.isFavorite || (!winner.isFavorite && !winner.isBuiltin && profile.isBuiltin)) {
      winners.set(key, profile);
    }
  }
  const add = new Set<string>();
  for (const winner of winners.values()) if (!winner.isFavorite) add.add(winner.id);
  return { add, skipped: candidates - add.size, shouldUnfavorite: hasSelectedFavorite && !add.size };
}
