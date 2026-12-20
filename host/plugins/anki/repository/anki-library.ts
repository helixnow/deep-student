/**
 * 卡片库（library）页的列表、牌组计数、按版本更新与删除（`dstu-storage/src/database/mod.rs`
 * 库查询段，入口 `list_anki_library_cards` 等）。
 */
import { type DatabaseHandle, type SqlExecutor, type SqlParam } from '../../../platform/storage/api.ts';
import type { AnkiCard } from '../../../../contracts/ipc/generated/_shared.ts';
import type { FsrsTransactionOwner } from '../src/fsrs-owner.ts';
import type { AnkiLibraryCardDeleteOutcome } from '../api.ts';
import { nowRfc3339, rfc3339FromMillis } from '../src/time.ts';
import {
  expectedReviewVersionI64,
  decodeAnkiLibraryCardRow,
  decodeAnkiLibraryListRow,
  type AnkiLibraryCard,
  type AnkiLibraryCardRow,
  type AnkiLibraryDeckCount,
  type AnkiLibraryListFilter,
  type AnkiLibraryListRow,
  type AnkiLibraryStatusCounts,
} from '../src/library.ts';
import { getReviewStatesForLibrary } from './anki-review-state.ts';

/**
 * `delete_anki_card_for_library`（`database/mod.rs:5887-6005`）：
 * 内容版本 + 复习版本双 CAS；FSRS 清理走 L15 同一事务，卡片行由本 lane 删除。
 */
export function deleteAnkiCardForLibrary(
  db: DatabaseHandle,
  fsrs: FsrsTransactionOwner,
  cardId: string,
  expectedUpdatedAt: string,
  expectedReviewVersion: number | bigint | null,
  nowMs: number,
): AnkiLibraryCardDeleteOutcome {
  const trimmed = cardId.trim();
  if (trimmed === '' || expectedUpdatedAt.trim() === '') {
    throw new Error('cardId and expectedVersion are required');
  }
  const expectedReview = expectedReviewVersionI64(expectedReviewVersion);
  return db.transaction((tx) => {
    const current = getLibraryCardRecord(tx, trimmed, nowMs);
    if (current === undefined) return { type: 'notFound' } as const;
    const currentCard = decodeAnkiLibraryCardRow(current);
    const review = getReviewStatesForLibrary(tx, [trimmed])[0] ?? null;
    if (currentCard.updated_at !== expectedUpdatedAt) {
      return { type: 'contentConflict', current: currentCard, review } as const;
    }
    const reviewMatches = review === null
      ? expectedReview === null
      : expectedReview !== null && review.reviewVersion === expectedReview;
    if (!reviewMatches) {
      return { type: 'reviewConflict', current: currentCard, review } as const;
    }

    fsrs.cleanupCardDeletionInTx(tx, [trimmed]);
    const deleted = tx.run(
      `DELETE FROM anki_cards
       WHERE id = ?1
         AND updated_at = ?2
         AND deleted_at IS NULL
         AND NOT EXISTS (
             SELECT 1
             FROM fsrs_card_states fs
             WHERE fs.anki_card_id = anki_cards.id
               AND fs.deleted_at IS NULL
         )
         AND EXISTS (
             SELECT 1
             FROM document_tasks dt
             WHERE dt.id = anki_cards.task_id
               AND dt.deleted_at IS NULL
         )`,
      [trimmed, expectedUpdatedAt],
    ).changes;
    if (deleted === 1) {
      return {
        type: 'deleted',
        locator: {
          documentId: current.document_id,
          sourceSessionId: current.source_session_id,
        },
      } as const;
    }

    const after = getLibraryCardRecord(tx, trimmed, nowMs);
    if (after === undefined) return { type: 'notFound' } as const;
    const afterReview = getReviewStatesForLibrary(tx, [trimmed])[0] ?? null;
    const afterCard = decodeAnkiLibraryCardRow(after);
    return afterCard.updated_at !== expectedUpdatedAt
      ? { type: 'contentConflict', current: afterCard, review: afterReview } as const
      : { type: 'reviewConflict', current: afterCard, review: afterReview } as const;
  }, { behavior: 'immediate' });
}

export type AnkiLibraryCardVersionUpdateRow =
  | { type: 'updated'; current: AnkiLibraryCardRow }
  | { type: 'conflict'; current: AnkiLibraryCardRow }
  | { type: 'notFound' };

/**
 * `update_anki_card_if_version_for_library`（`database/mod.rs:5392-5466`）：
 * 送审快照的 `updated_at` 作为 CAS 版本；成功后 `local_version + 1`。
 * 卡片与父任务必须同时存活，否则视为不存在。
 */
export function updateAnkiCardIfVersionForLibrary(
  db: DatabaseHandle,
  card: AnkiCard,
  expectedUpdatedAt: string,
  nowMs: number,
): AnkiLibraryCardVersionUpdateRow {
  if (card.id.trim() === '' || expectedUpdatedAt.trim() === '') {
    throw new Error('cardId and expectedVersion are required');
  }
  return db.transaction((tx) => {
    const current = getLibraryCardRecord(tx, card.id, nowMs);
    if (current === undefined) return { type: 'notFound' } as const;
    if (current.updated_at !== expectedUpdatedAt) {
      return { type: 'conflict', current } as const;
    }

    let updatedAt = nowRfc3339();
    if (updatedAt === expectedUpdatedAt) {
      updatedAt = rfc3339FromMillis(nowMs + 1) ?? updatedAt;
    }
    const updated = tx.run(
      `UPDATE anki_cards SET
         front = ?1, back = ?2, text = ?3, tags_json = ?4, images_json = ?5,
         is_error_card = ?6, error_content = ?7, updated_at = ?8,
         extra_fields_json = ?9, template_id = ?10,
         local_version = COALESCE(local_version, 0) + 1
       WHERE id = ?11
         AND updated_at = ?12
         AND deleted_at IS NULL
         AND EXISTS (
             SELECT 1
             FROM document_tasks dt
             WHERE dt.id = anki_cards.task_id
               AND dt.deleted_at IS NULL
         )`,
      [
        card.front,
        card.back,
        card.text,
        JSON.stringify(card.tags),
        JSON.stringify(card.images),
        card.is_error_card ? 1 : 0,
        card.error_content,
        updatedAt,
        JSON.stringify(card.extra_fields),
        card.template_id,
        card.id,
        expectedUpdatedAt,
      ],
    );
    if (updated.changes !== 1) {
      const after = getLibraryCardRecord(tx, card.id, nowMs);
      return after === undefined
        ? ({ type: 'notFound' } as const)
        : ({ type: 'conflict', current: after } as const);
    }
    const after = getLibraryCardRecord(tx, card.id, nowMs);
    if (after === undefined) {
      throw new Error('library card missing after content update');
    }
    return { type: 'updated', current: after } as const;
  });
}

// ------------------------------------------------------------ 卡片库读取

/** 按 ID 回看出处与卡库分页共用任务来源，兼容没有有效生成选项的旧任务。 */
const TASK_SOURCE_REF = `CASE WHEN json_valid(dt.anki_generation_options_json)
  THEN json_extract(dt.anki_generation_options_json, '$.source_ref') END`;

/**
 * `load_anki_library_card_record`（`database/mod.rs:331-362`）：
 * 卡片 + 任务定位 + 可选的 FSRS 状态快照（同库 LEFT JOIN）。
 */
export function getLibraryCardRecord(
  db: SqlExecutor,
  cardId: string,
  nowMs: number,
): AnkiLibraryCardRow | undefined {
  return db.get<AnkiLibraryCardRow>(
    `SELECT
       ac.id AS id, ac.task_id AS task_id, ac.front AS front, ac.back AS back,
       ac.text AS text, ac.tags_json AS tags_json, ac.images_json AS images_json,
       ac.is_error_card AS is_error_card, ac.error_content AS error_content,
       ac.created_at AS created_at, ac.updated_at AS updated_at,
       COALESCE(ac.extra_fields_json, '{}') AS extra_fields_json,
       ac.template_id AS template_id, ac.source_type AS source_type, ac.source_id AS source_id,
       fs.id AS state_id, fs.state AS state, fs.due_ms AS due_ms,
       COALESCE(fs.suspended, 0) AS suspended,
       CASE WHEN fs.id IS NULL THEN 0 ELSE 1 END AS enqueued,
       CASE
         WHEN fs.id IS NOT NULL
          AND COALESCE(fs.suspended, 0) = 0
          AND fs.due_ms <= ?2
         THEN 1 ELSE 0
       END AS is_due,
       dt.document_id AS document_id, dt.source_session_id AS source_session_id,
       ${TASK_SOURCE_REF} AS source_ref_json
     FROM anki_cards ac
     INNER JOIN document_tasks dt ON dt.id = ac.task_id
     LEFT JOIN fsrs_card_states fs
       ON fs.anki_card_id = ac.id AND fs.deleted_at IS NULL
     WHERE ac.id = ?1
       AND ac.deleted_at IS NULL
       AND dt.deleted_at IS NULL`,
    [cardId, nowMs],
  );
}

// ------------------------------------------------------------ 卡片库列表

/** 任务级默认牌组（`database/mod.rs:8041-8043`）。 */
const TASK_DECK_EXPR = `COALESCE(TRIM(CASE WHEN json_valid(dt.anki_generation_options_json) \
THEN json_extract(dt.anki_generation_options_json, '$.deck_name') END), '')`;

/** 卡片所属牌组：优先取单卡 `extra_fields_json._deck`（支持多牌组 APKG 导入与单卡移动牌组），再回退任务级 `deck_name`。 */
const LIBRARY_DECK_EXPR = `COALESCE(NULLIF(TRIM(CASE WHEN json_valid(ac.extra_fields_json) \
THEN json_extract(ac.extra_fields_json, '$._deck') END), ''), \
${TASK_DECK_EXPR})`;

export function addLibrarySearch(clauses: string[], params: SqlParam[], value: string): void {
  const pattern = `%${value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
  clauses.push(`(ac.front LIKE ? ESCAPE '\\' OR ac.back LIKE ? ESCAPE '\\'
    OR ac.text LIKE ? ESCAPE '\\' OR ac.tags_json LIKE ? ESCAPE '\\'
    OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(ac.extra_fields_json)
      THEN ac.extra_fields_json END) AS field
      WHERE field.type = 'text' AND field.value LIKE ? ESCAPE '\\'))`);
  params.push(pattern, pattern, pattern, pattern, pattern);
}

function trimmedOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

const ACTIVE_STATE = 'fs.id IS NOT NULL AND COALESCE(fs.suspended, 0) = 0';
const STATUS_COUNTS = `
      COUNT(*) AS "all",
      COUNT(*) FILTER (WHERE ${ACTIVE_STATE} AND fs.state != 0 AND fs.due_ms <= ?) AS due,
      COUNT(*) FILTER (WHERE ${ACTIVE_STATE} AND fs.state = 0) AS "new",
      COUNT(*) FILTER (WHERE ${ACTIVE_STATE} AND fs.state IN (1, 3)) AS learning,
      COUNT(*) FILTER (WHERE ${ACTIVE_STATE} AND fs.state = 2) AS review,
      COUNT(*) FILTER (WHERE fs.id IS NOT NULL AND fs.suspended = 1) AS suspended,
      COUNT(*) FILTER (WHERE fs.id IS NULL) AS notEnqueued`;

/**
 * `list_anki_library_cards_filtered`（`database/mod.rs:7753-7990`）：
 * 模板 / 搜索 / 牌组 / 调度状态筛选、排序、分页与各状态计数。
 */
export function listAnkiLibraryCardsFiltered(
  db: SqlExecutor,
  templateId: string | null,
  search: string | null,
  filter: AnkiLibraryListFilter,
  page: number,
  pageSize: number,
  nowMs: number,
  includeDecks = false,
): { items: AnkiLibraryCard[]; total: number; statusCounts: AnkiLibraryStatusCounts; decks?: AnkiLibraryDeckCount[] } {
  const clauses: string[] = ['ac.deleted_at IS NULL', 'dt.deleted_at IS NULL'];
  const params: SqlParam[] = [];

  const templateValue = trimmedOrNull(templateId);
  if (templateValue !== null) {
    clauses.push('ac.template_id = ?');
    params.push(templateValue);
  }

  const searchValue = trimmedOrNull(search);
  if (searchValue !== null) {
    addLibrarySearch(clauses, params, searchValue);
  }

  if (filter.importDocumentId != null) {
    clauses.push("ac.source_type = 'apkg_import' AND ac.source_id = ?");
    params.push(filter.importDocumentId);
  }

  // The outer query already joins each card to its own task. A correlated IN subquery
  // here would evaluate every task's deck for every card in the library.
  const deckValue = filter.deck?.trim();
  if (deckValue !== undefined) {
    if (deckValue === '') {
      clauses.push(`${LIBRARY_DECK_EXPR} = ''`);
    } else {
      const prefix = `${deckValue}::`;
      clauses.push(`(${LIBRARY_DECK_EXPR} = ? OR substr(${LIBRARY_DECK_EXPR}, 1, ?) = ?)`);
      params.push(deckValue, [...prefix].length, prefix);
    }
  }

  const filters = clauses.join(' AND ');
  const countParams = [nowMs, ...params];
  const status = trimmedOrNull(filter.status);
  if (status === 'due') {
    clauses.push(`${ACTIVE_STATE} AND fs.state != 0 AND fs.due_ms <= ?`);
    params.push(nowMs);
  } else if (status === 'new') {
    clauses.push(`${ACTIVE_STATE} AND fs.state = 0`);
  } else if (status === 'learning') {
    clauses.push(`${ACTIVE_STATE} AND fs.state IN (1, 3)`);
  } else if (status === 'review') {
    clauses.push(`${ACTIVE_STATE} AND fs.state = 2`);
  } else if (status === 'suspended') {
    clauses.push('fs.id IS NOT NULL AND COALESCE(fs.suspended, 0) = 1');
  } else if (status === 'notEnqueued') {
    clauses.push('fs.id IS NULL');
  } else if (status === 'studyable') {
    clauses.push('COALESCE(fs.suspended, 0) = 0');
  }

  const whereClause = `WHERE ${clauses.join(' AND ')}`;
  const descending = filter.sortDesc ?? false;
  const dir = descending ? 'DESC' : 'ASC';
  const sort = trimmedOrNull(filter.sort);
  let orderBy: string;
  if (sort === 'due') {
    orderBy = `(fs.due_ms IS NULL) ASC, fs.due_ms ${dir}, ac.created_at DESC, ac.id DESC`;
  } else if (sort === 'created') {
    orderBy = `ac.created_at ${dir}, ac.id ${dir}`;
  } else if (sort === 'front') {
    orderBy = `ac.front COLLATE NOCASE ${dir}, ac.id ${dir}`;
  } else {
    orderBy = 'ac.created_at DESC, ac.id DESC';
  }

  const safePage = page < 1 ? 1 : page;
  const safePageSize = Math.min(200, Math.max(1, pageSize));
  const offset = (safePage - 1) * safePageSize;

  // A single import can give thousands of cards the same timestamp. When scheduling
  // cannot affect the page, resolve ties on narrow rows and fetch only that page's states.
  const pageClause = `${whereClause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
  const selection = status === null && sort !== 'due'
    ? `WHERE ac.rowid IN (
        SELECT ac.rowid FROM anki_cards ac INNER JOIN document_tasks dt ON dt.id = ac.task_id
        ${pageClause}
      ) ORDER BY ${orderBy}`
    : pageClause;
  const dataSql = `SELECT
      ac.id AS id, ac.task_id AS task_id, ac.front AS front, ac.back AS back, ac.text AS text,
      COALESCE(ac.tags_json, '[]') AS tags_json, COALESCE(ac.images_json, '[]') AS images_json,
      ac.is_error_card AS is_error_card, ac.error_content AS error_content,
      ac.created_at AS created_at, ac.updated_at AS updated_at,
      COALESCE(ac.extra_fields_json, '{}') AS extra_fields_json,
      ac.template_id AS template_id, ac.source_type AS source_type, ac.source_id AS source_id,
      fs.id AS state_id, fs.state AS state, fs.due_ms AS due_ms, COALESCE(fs.suspended, 0) AS suspended,
      CASE WHEN fs.id IS NULL THEN 0 ELSE 1 END AS enqueued,
      CASE
        WHEN fs.id IS NOT NULL
         AND COALESCE(fs.suspended, 0) = 0
         AND fs.due_ms <= ?
        THEN 1 ELSE 0
      END AS is_due,
      dt.source_session_id AS source_session_id,
      ${TASK_SOURCE_REF} AS source_ref_json
    FROM anki_cards ac
    INNER JOIN document_tasks dt ON dt.id = ac.task_id
    LEFT JOIN fsrs_card_states fs
      ON fs.anki_card_id = ac.id AND fs.deleted_at IS NULL
    ${selection}`;
  const rows = db.all<AnkiLibraryListRow>(dataSql, [nowMs, ...params, safePageSize, offset]);
  // Status tabs count all matching cards before the selected status is applied. Deck
  // groups already contain that information unless a filter selects individual cards.
  const canGroup = includeDecks && templateValue === null && searchValue === null && filter.importDocumentId == null;
  const grouped = canGroup ? summarizeLibraryDecks(db, nowMs, deckValue) : undefined;
  const statusCounts = grouped?.statusCounts ?? db.one<AnkiLibraryStatusCounts>(`
    SELECT ${STATUS_COUNTS}
    FROM anki_cards ac
    INNER JOIN document_tasks dt ON dt.id = ac.task_id
    LEFT JOIN fsrs_card_states fs
      ON fs.anki_card_id = ac.id AND fs.deleted_at IS NULL
    WHERE ${filters}`, countParams);

  const total = status === 'studyable'
    ? statusCounts.all - statusCounts.suspended
    : status !== null && Object.hasOwn(statusCounts, status)
      ? statusCounts[status as keyof AnkiLibraryStatusCounts]
      : statusCounts.all;
  return {
    items: rows.map(decodeAnkiLibraryListRow), total, statusCounts,
    ...(includeDecks ? { decks: grouped?.decks ?? listAnkiLibraryDeckCounts(db, nowMs) } : {}),
  };
}

/** `list_anki_library_deck_counts`（`database/mod.rs:7998-8036`）。 */
export function listAnkiLibraryDeckCounts(db: SqlExecutor, nowMs: number): AnkiLibraryDeckCount[] {
  return summarizeLibraryDecks(db, nowMs).decks;
}

function summarizeLibraryDecks(db: SqlExecutor, nowMs: number, deck?: string) {
  const sql = `WITH task_decks AS MATERIALIZED (
      SELECT dt.id AS task_id, ${TASK_DECK_EXPR} AS task_deck
      FROM document_tasks dt
      WHERE dt.deleted_at IS NULL
    )
    SELECT
      COALESCE(NULLIF(TRIM(CASE WHEN json_valid(ac.extra_fields_json) THEN json_extract(ac.extra_fields_json, '$._deck') END), ''), td.task_deck) AS deck,
      ${STATUS_COUNTS}
    FROM anki_cards ac
    INNER JOIN task_decks td ON td.task_id = ac.task_id
    LEFT JOIN fsrs_card_states fs
      ON fs.anki_card_id = ac.id AND fs.deleted_at IS NULL
    WHERE ac.deleted_at IS NULL
    GROUP BY deck
    ORDER BY deck`;
  const rows = db.all<AnkiLibraryStatusCounts & { deck: string }>(sql, [nowMs]);
  const statusCounts: AnkiLibraryStatusCounts = {
    all: 0, due: 0, new: 0, learning: 0, review: 0, suspended: 0, notEnqueued: 0,
  };
  const decks = rows.map(row => {
    // Keep the sidebar global even when a parent deck (including its children) is selected.
    if (deck === undefined || row.deck === deck || (deck !== '' && row.deck.startsWith(deck + '::'))) {
      statusCounts.all += row.all;
      statusCounts.due += row.due;
      statusCounts.new += row.new;
      statusCounts.learning += row.learning;
      statusCounts.review += row.review;
      statusCounts.suspended += row.suspended;
      statusCounts.notEnqueued += row.notEnqueued;
    }
    return { name: row.deck, all: row.all, due: row.due, new: row.new, notEnqueued: row.notEnqueued };
  });
  return { decks, statusCounts };
}
