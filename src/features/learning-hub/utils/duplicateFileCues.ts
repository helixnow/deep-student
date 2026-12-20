import type { DstuNode } from '@/dstu/types';

/** Use the same version cue in the folder and the pending chat attachment. */
export function duplicateFileCues(items: readonly DstuNode[]): Map<string, string> {
  const byName = new Map<string, DstuNode[]>();
  for (const item of items) {
    if (item.type !== 'textbook' && item.type !== 'file') continue;
    const group = byName.get(item.name);
    if (group) group.push(item);
    else byName.set(item.name, [item]);
  }
  const labels = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const distinctSizes = new Set(group.map(item => item.size)).size === group.length;
    group.forEach((item, index) => {
      const cue = distinctSizes && item.size != null
        ? `${item.size.toLocaleString()} B`
        : `#${index + 1}`;
      labels.set(item.id, cue);
    });
  }
  return labels;
}
