/** APKG 历史按卡片分组，只为去重后实际写入的卡片生成复习状态。 */
import type { FsrsImportedReviewLog } from '../../review/api.ts';
import type { AnkiRevlogRow } from '../repository/apkg-import.ts';
import { ankiSchedToFsrs, convertAnkiRevlog, type EnqueueSeed } from './apkg-import-fsrs.ts';
import type { ParsedCard } from './apkg-import-types.ts';

interface CardHistory {
  index: number;
  logs: FsrsImportedReviewLog[];
}

/** 两个游标的顺序不同。索引仅在遇到首条历史时构建，取走的卡片不再入队。 */
function* historiesByCard(
  cards: readonly ParsedCard[], history: Iterable<AnkiRevlogRow>,
): IterableIterator<CardHistory> {
  if (cards.length === 0) return;
  let pending: Map<string, number> | undefined;
  let current: (CardHistory & { cid: string }) | undefined;
  for (const row of history) {
    if (!pending) {
      pending = new Map();
      for (const [index, card] of cards.entries()) pending.set(card.extraFields.AnkiCardId!, index);
    }
    // SQLite 按 (cid, id) 输出。折叠、重复和孤立卡片不会出现在 pending 中。
    if (!current || current.cid !== row.cid) {
      const index = pending.get(row.cid);
      if (index === undefined) continue;
      if (current) yield current;
      pending.delete(row.cid);
      current = { cid: row.cid, index, logs: [] };
    }
    const log = convertAnkiRevlog(row, current.logs.at(-1));
    if (log) current.logs.push(log);
  }
  if (current) yield current;
  for (const index of pending?.values() ?? cards.keys()) yield { index, logs: [] };
}

// 限制交给 review 的内存批次。单卡历史超过目标时独占一批，不重复创建状态。
// SQL 参数限制及多行写入仍由 review 自行处理。
const MAX_BATCH_CARDS = 500;
const TARGET_BATCH_LOGS = 2_000;

export function* importedReviewBatches(
  cards: readonly ParsedCard[],
  cardIds: readonly string[],
  history: Iterable<AnkiRevlogRow>,
  collectionCrtSecs: number | null,
  nowMs: number,
): IterableIterator<EnqueueSeed[]> {
  let batch: EnqueueSeed[] = [];
  let logCount = 0;
  for (const { index, logs } of historiesByCard(cards, history)) {
    if (batch.length && (batch.length >= MAX_BATCH_CARDS || logCount + logs.length > TARGET_BATCH_LOGS)) {
      yield batch;
      batch = [];
      logCount = 0;
    }
    const sched = cards[index]!.ankiSched;
    batch.push({
      cardId: cardIds[index]!,
      seed: sched === null ? null : ankiSchedToFsrs(sched, collectionCrtSecs, nowMs, logs),
      ...(logs.length ? { reviewLogs: logs } : {}),
    });
    logCount += logs.length;
  }
  if (batch.length) yield batch;
}
