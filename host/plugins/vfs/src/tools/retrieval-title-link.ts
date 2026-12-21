/** Pure, bounded selection. IDs, authorization, current versions and costs are checked by the caller. */
export interface TitleDocument { readonly title: string; readonly text: string }

function normalized(value: string): string {
  return ' ' + (value.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).join(' ') + ' ';
}

/**
 * Select a candidate for slot three. Never use an annotation, an inferred
 * question type, a partial title or an unseen source suffix. A duplicate
 * winning title or an equal-strength tie is an abstention.
 */
export function chooseTitleLink(
  query: string, docs: readonly TitleDocument[], rank: readonly number[], cap?: number,
): number | null {
  if (rank.length < 3 || (cap !== undefined && (!Number.isSafeInteger(cap) || cap <= 0))) return null;
  const top = rank.slice(0, 3);
  if (new Set(top).size !== 3 || top.some(i => !Number.isInteger(i) || docs[i] === undefined)) return null;
  const titles = docs.map(d => normalized(d.title));
  const question = normalized(query);
  for (const i of top.slice(0, 2)) {
    const doc = docs[i]!;
    const visible = doc.title + '\n' + doc.text;
    const source = normalized(cap === undefined ? visible : Array.from(visible).slice(0, cap).join(''));
    let best = 3, winner: number | null = null;
    for (const [j, title] of titles.entries()) {
      if (j === top[0] || j === top[1] || question.includes(title) || !source.includes(title)) continue;
      const length = Array.from(title.trim()).length;
      if (length < 4 || length < best) continue;
      winner = length === best ? null : j;
      best = length;
    }
    if (best >= 4) {
      if (winner === null || titles.indexOf(titles[winner]!) !== titles.lastIndexOf(titles[winner]!)) return null;
      return winner;
    }
  }
  return null;
}
