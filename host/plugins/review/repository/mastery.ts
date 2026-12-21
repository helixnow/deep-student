import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { appError, errorText } from '../src/errors.ts';
import type { MasteryEvent, MasteryLifecycleMeta, MasteryOutcome, MasterySource, MasteryState } from '../api.ts';
import { parseJsonArray } from './fsrs-json.ts';
import { cardTags } from './fsrs.ts';

export const WEAK_SCORE_THRESHOLD = 0.5;
export const MIN_TOTAL_FOR_WEAK = 3;
export const RECOVER_SCORE_THRESHOLD = 0.75;
const clamp = (n: number) => Math.min(1, Math.max(0, n));

/**
 * Lifecycle columns (`subject`, `error_tag`, `status`, `mastered_at`, `relapse_count`) on
 * `mastery_states` are owned exclusively by `resources/app/migrations/vfs/V20261125__mastery_states_lifecycle.sql`.
 * Never execute runtime DDL (`ALTER TABLE`) on migration-managed fingerprinted tables: mutating
 * `mastery_states` outside migrations causes schema fingerprint drift on the next restart.
 */
export function ensureMasteryExtendedColumns(_db: SqlExecutor): void {
  // Intentionally a no-op; schema is managed strictly via V20261125__mastery_states_lifecycle.sql.
}
export function targetSignal(outcome: MasteryOutcome): number {
  if (outcome === 'correct') return 1;
  if (outcome === 'wrong') return 0;
  return [0.5, 0, 0.3, 0.8, 1][outcome.rating] ?? 0.5;
}
export function outcomeDb(outcome: MasteryOutcome): string { return typeof outcome === 'string' ? outcome : 'rating'; }
export function insertEvent(
  db: SqlExecutor, id: string, created: string, windowStart: string,
  source: MasterySource, concept: string, item: string, outcome: MasteryOutcome,
): void {
  let prior = 0;
  if (targetSignal(outcome) >= 0.5) {
    try {
      prior = db.pluck<number>(`SELECT COUNT(*) FROM mastery_events
        WHERE concept_key = ?1 AND item_id = ?2 AND deleted_at IS NULL AND created_at >= ?3 AND weight > 0
        AND (outcome = 'correct' OR (outcome = 'rating' AND COALESCE(signal, 0.35) >= 0.5))`, [concept, item, windowStart]) ?? 0;
    } catch { prior = 0; } // Rust deliberately ignores the weight query's error.
  }
  const weight = Math.max(0.05, Math.pow(0.25, prior | 0));
  try {
    db.run(`INSERT INTO mastery_events (id, created_at, source, concept_key, item_id, outcome, weight, signal, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?2) ON CONFLICT(id) DO NOTHING`,
    [id, created, source, concept, item, outcomeDb(outcome), weight, clamp(targetSignal(outcome))]);
  } catch (e) { throw appError('Database', `insert mastery_events: ${errorText(e)}`); }
}
export function recomputeStateWithConn(
  db: SqlExecutor,
  conceptKey: string,
  meta?: { subject?: string | null; errorTag?: string | null },
): MasteryState {
  const rows = db.all<{ outcome: string; weight: number; created_at: string; signal: number | null }>(`SELECT outcome, weight, created_at, signal FROM mastery_events
    WHERE concept_key = ?1 AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`, [conceptKey]);
  const state: MasteryState = { conceptKey, score: 0.5, streak: 0, total: 0, wrongCount: 0, lastSignalAt: null };
  let status: 'active' | 'mastered' = 'active';
  let masteredAt: string | null = null;
  let relapseCount = 0;
  let everWeak = false;
  for (const row of rows) {
    const target = row.signal === null ? ({ correct: 1, wrong: 0, rating: 0.35 }[row.outcome] ?? 0.5) : clamp(row.signal);
    const alphaW = clamp(0.30 * clamp(row.weight));
    state.score = clamp(state.score + alphaW * (target - state.score));
    state.total++;
    state.lastSignalAt = row.created_at;
    if (target < 0.5) { state.wrongCount++; state.streak = 0; }
    else state.streak = Math.min(2147483647, state.streak + 1);

    if (state.total >= MIN_TOTAL_FOR_WEAK && state.score < WEAK_SCORE_THRESHOLD) {
      if (status === 'mastered') {
        relapseCount += 1;
        status = 'active';
      }
      everWeak = true;
    } else if (state.total >= MIN_TOTAL_FOR_WEAK && state.score >= RECOVER_SCORE_THRESHOLD) {
      if (everWeak || state.streak >= 3) {
        status = 'mastered';
        masteredAt = row.created_at;
      }
    }
  }
  const subject = meta?.subject?.trim() || null;
  const errorTag = meta?.errorTag?.trim() || null;
  try {
    db.run(`INSERT INTO mastery_states (concept_key, score, streak, total, wrong_count, last_signal_at, subject, error_tag, status, mastered_at, relapse_count)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) ON CONFLICT(concept_key) DO UPDATE SET
      score = excluded.score, streak = excluded.streak, total = excluded.total,
      wrong_count = excluded.wrong_count, last_signal_at = excluded.last_signal_at,
      subject = COALESCE(excluded.subject, mastery_states.subject),
      error_tag = COALESCE(excluded.error_tag, mastery_states.error_tag),
      status = excluded.status,
      mastered_at = CASE WHEN excluded.status = 'mastered' THEN COALESCE(excluded.mastered_at, mastery_states.mastered_at) ELSE NULL END,
      relapse_count = excluded.relapse_count`,
    [conceptKey, state.score, state.streak, state.total, state.wrongCount, state.lastSignalAt,
      subject, errorTag, status, masteredAt, relapseCount]);
  } catch (error) {
    // The short upsert is only for schemas predating the lifecycle columns.
    // Retrying a failed write on a migrated database can commit half a verdict.
    if (db.all<{ name: string }>('PRAGMA table_info(mastery_states)').some(row => row.name === 'subject')) {
      throw appError('Database', `upsert mastery_states: ${errorText(error)}`);
    }
    try {
      db.run(`INSERT INTO mastery_states (concept_key, score, streak, total, wrong_count, last_signal_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(concept_key) DO UPDATE SET
        score = excluded.score, streak = excluded.streak, total = excluded.total,
        wrong_count = excluded.wrong_count, last_signal_at = excluded.last_signal_at`,
      [conceptKey, state.score, state.streak, state.total, state.wrongCount, state.lastSignalAt]);
    } catch (e) { throw appError('Database', `upsert mastery_states: ${errorText(e)}`); }
  }
  return state;
}

export function getMasteryMeta(db: SqlExecutor, conceptKey: string): MasteryLifecycleMeta | null {
  try {
    const row = db.get<{
      conceptKey: string; subject: string | null; errorTag: string | null;
      status: string | null; masteredAt: string | null; relapseCount: number | null;
    }>(`SELECT concept_key AS conceptKey, subject, error_tag AS errorTag, status, mastered_at AS masteredAt, relapse_count AS relapseCount
      FROM mastery_states WHERE concept_key = ?1`, [conceptKey]);
    if (!row) return null;
    return {
      conceptKey: row.conceptKey,
      subject: row.subject ?? null,
      errorTag: row.errorTag ?? null,
      status: row.status === 'mastered' ? 'mastered' : 'active',
      masteredAt: row.masteredAt ?? null,
      relapseCount: row.relapseCount ?? 0,
    };
  } catch {
    return null;
  }
}

export function listMasteredConcepts(db: SqlExecutor, limit: number): Array<MasteryState & MasteryLifecycleMeta> {
  try {
    return db.all<MasteryState & {
      subject: string | null; errorTag: string | null; status: string | null;
      masteredAt: string | null; relapseCount: number | null;
    }>(`SELECT ${COLUMNS}, subject, error_tag AS errorTag, status, mastered_at AS masteredAt, relapse_count AS relapseCount
      FROM mastery_states WHERE status = 'mastered' ORDER BY mastered_at DESC, score DESC LIMIT ?1`, [limit])
      .map(row => ({
        ...row,
        subject: row.subject ?? null,
        errorTag: row.errorTag ?? null,
        status: 'mastered' as const,
        masteredAt: row.masteredAt ?? null,
        relapseCount: row.relapseCount ?? 0,
      }));
  } catch {
    return [];
  }
}
const COLUMNS = 'concept_key AS conceptKey, score, streak, total, wrong_count AS wrongCount, last_signal_at AS lastSignalAt';
export function getState(db: SqlExecutor, concept: string): MasteryState | null { return db.get<MasteryState>(`SELECT ${COLUMNS} FROM mastery_states WHERE concept_key = ?1`, [concept]) ?? null; }
export function weakConcepts(db: SqlExecutor, limit: number): MasteryState[] {
  return db.all<MasteryState>(`SELECT ${COLUMNS} FROM mastery_states WHERE score < ?1 AND total >= ?2 ORDER BY score ASC, wrong_count DESC LIMIT ?3`, [WEAK_SCORE_THRESHOLD, MIN_TOTAL_FOR_WEAK, limit]);
}
export function allStates(db: SqlExecutor): MasteryState[] { return db.all<MasteryState>(`SELECT ${COLUMNS} FROM mastery_states ORDER BY concept_key`); }
export function allConcepts(db: SqlExecutor): string[] {
  return db.all<{ concept_key: string }>('SELECT concept_key FROM mastery_states UNION SELECT concept_key FROM mastery_events ORDER BY concept_key').map(r => r.concept_key);
}
export function hasRetractedEvents(db: SqlExecutor, concept: string): boolean {
  return Boolean(db.pluck('SELECT 1 FROM mastery_events WHERE concept_key = ?1 AND deleted_at IS NOT NULL LIMIT 1', [concept]));
}

/** The synced ledger predates the subject field. Prefer the original attempt's
 * tags (also for verdict revisions), then the question for older ledgers. */
export function qbankSubjects(db: SqlExecutor, subjectFromTags: (tags: string[]) => string | null,
  missingOnly = false): Map<string, string> {
  const subjects = new Map<string, string>();
  const questions = db.all<{ name: string }>('PRAGMA table_info(questions)').map(row => row.name);
  const answers = db.all<{ name: string }>('PRAGMA table_info(answer_submissions)').map(row => row.name);
  const hasTags = questions.includes('tags');
  const hasSnapshots = answers.includes('question_snapshot_json');
  if (!hasTags && !hasSnapshots) return subjects;
  // A withdrawn attempt cannot supply subject metadata. Keep its independent
  // learning event and fall back to an available question, as for a purge.
  const liveQuestion = questions.includes('deleted_at') ? ' AND q.deleted_at IS NULL' : '';
  const liveAnswer = answers.includes('deleted_at') ? ' AND a.deleted_at IS NULL' : '';
  const snapshotTags = "CASE WHEN json_valid(a.question_snapshot_json) THEN json_extract(a.question_snapshot_json, '$.tags') END";
  const rows = db.all<{ id: string; item_id: string; concept_key: string; tags: string | null; snapshot_tags: string | null }>(`
    SELECT e.id, e.item_id, e.concept_key, ${hasTags ? 'q.tags' : 'NULL'} AS tags,
      ${hasSnapshots ? snapshotTags : 'NULL'} AS snapshot_tags
    FROM mastery_events e
    ${hasTags ? 'LEFT JOIN questions q ON q.id = e.item_id' + liveQuestion : ''}
    ${hasSnapshots ? `LEFT JOIN answer_submissions a ON a.id = substr(e.id, length('me_qbank_') + 1)
        AND a.question_id = e.item_id AND e.id = 'me_qbank_' || a.id${liveAnswer}` : ''}
    WHERE e.source = 'qbank' AND e.deleted_at IS NULL
    ${missingOnly ? "AND e.concept_key IN (SELECT concept_key FROM mastery_states WHERE NULLIF(trim(subject), '') IS NULL)" : ''}
    ORDER BY e.created_at DESC, e.id DESC`);
  for (const row of rows) {
    if (subjects.has(row.concept_key)) continue;
    let tags = row.snapshot_tags;
    if (!tags && hasSnapshots) {
      const original = /^me_qbank_(.+)_r\d+$/u.exec(row.id)?.[1];
      if (original) tags = db.pluck<string>(
        `SELECT ${snapshotTags} FROM answer_submissions a WHERE a.id = ?1 AND a.question_id = ?2${liveAnswer}`,
        [original, row.item_id]) ?? null;
    }
    const subject = subjectFromTags(parseJsonArray(typeof tags === 'string' ? tags : row.tags));
    if (subject) subjects.set(row.concept_key, subject);
  }
  return subjects;
}

/** FSRS cards are in the mistakes database, which may arrive after VFS.
 * Fill gaps only once both databases have committed. A later card edit must
 * not overwrite a subject already recorded with the original review. */
export function restoreMissingSubjects(db: SqlExecutor, openCards: () => SqlExecutor,
  subjectFromTags: (tags: string[]) => string | null, includeQbank: boolean): Set<string> {
  const filled = new Set<string>();
  if (!db.all<{ name: string }>('PRAGMA table_info(mastery_states)').some(row => row.name === 'subject')) return filled;
  if (!db.pluck("SELECT 1 FROM mastery_states WHERE total > 0 AND NULLIF(trim(subject), '') IS NULL LIMIT 1")) return filled;
  const fill = (concept: string, subject: string) => {
    if (db.run("UPDATE mastery_states SET subject = ?2 WHERE concept_key = ?1 AND NULLIF(trim(subject), '') IS NULL",
      [concept, subject]).changes) filled.add(concept);
  };
  if (includeQbank) {
    for (const [concept, subject] of qbankSubjects(db, subjectFromTags, true)) fill(concept, subject);
  }
  const missing = db.all<{ concept_key: string; item_id: string }>(`
    SELECT e.concept_key, e.item_id FROM mastery_events e
    JOIN mastery_states s ON s.concept_key = e.concept_key
    WHERE e.source = 'fsrs' AND e.deleted_at IS NULL AND NULLIF(trim(s.subject), '') IS NULL
    GROUP BY e.concept_key, e.item_id ORDER BY MAX(e.created_at) DESC, e.item_id DESC`);
  if (!missing.length) return filled;
  const cards = openCards();
  const columns = cards.all<{ name: string }>('PRAGMA table_info(anki_cards)').map(row => row.name);
  if (!columns.includes('tags_json') || !columns.includes('deleted_at')) return filled;
  for (const row of missing) {
    if (filled.has(row.concept_key)) continue;
    const subject = subjectFromTags(cardTags(cards, row.item_id));
    if (subject) fill(row.concept_key, subject);
  }
  return filled;
}
export function overview(db: SqlExecutor): { conceptCount: number; weakCount: number; avgScore: number } {
  return db.one(`SELECT COUNT(*) AS conceptCount,
    COALESCE(SUM(CASE WHEN score < ?1 AND total >= ?2 THEN 1 ELSE 0 END), 0) AS weakCount,
    COALESCE(AVG(score), 0.0) AS avgScore FROM mastery_states`, [WEAK_SCORE_THRESHOLD, MIN_TOTAL_FOR_WEAK]);
}
export function recentWrongSummary(db: SqlExecutor, concept: string, limit: number): string {
  const rows = db.all<{ item_id: string; created_at: string }>(`SELECT item_id, created_at FROM mastery_events
    WHERE concept_key = ?1 AND outcome = 'wrong' AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?2`, [concept, limit]);
  return `concept=${concept}; recent wrongs: ${rows.length ? rows.map(r => `${r.item_id}@${r.created_at}`).join(', ') : '(none)'}`;
}
export function listEvents(db: SqlExecutor, concept: string, limit: number): MasteryEvent[] {
  return db.all<MasteryEvent & { signal: number | null }>(`SELECT id, created_at AS createdAt, source, concept_key AS conceptKey,
    item_id AS itemId, outcome, weight, signal FROM mastery_events WHERE concept_key = ?1 AND deleted_at IS NULL
    ORDER BY created_at DESC LIMIT ?2`, [concept, limit]).map(({ signal, ...row }) => ({ ...row,
    source: ['qbank', 'fsrs', 'insight'].includes(row.source) ? row.source : 'qbank', ...(signal === null ? {} : { signal }) }));
}
export function eventConcept(db: SqlExecutor, id: string): string | null { return db.pluck<string>('SELECT concept_key FROM mastery_events WHERE id = ?1', [id]) ?? null; }
export function activeEventConcept(db: SqlExecutor, id: string): string | null { return db.pluck<string>('SELECT concept_key FROM mastery_events WHERE id = ?1 AND deleted_at IS NULL', [id]) ?? null; }
export function tombstone(db: SqlExecutor, id: string, now: string): void {
  db.run(`UPDATE mastery_events SET deleted_at = COALESCE(deleted_at, ?2), updated_at = ?2,
    local_version = COALESCE(local_version, 0) + CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END WHERE id = ?1 AND deleted_at IS NULL`, [id, now]);
}
export interface ChainEvent { revision: number; id: string; concept_key: string; outcome: string; deleted_at: string | null }
export function correctionChain(db: SqlExecutor, baseId: string): ChainEvent[] {
  const prefix = `${baseId}_r`;
  return db.all<Omit<ChainEvent, 'revision'>>('SELECT id, concept_key, outcome, deleted_at FROM mastery_events WHERE id = ?1 OR substr(id, 1, length(?2)) = ?2', [baseId, prefix])
    .flatMap(row => {
      const suffix = row.id.slice(prefix.length);
      const revision = row.id === baseId ? 0 : /^\+?[0-9]+$/.test(suffix) && Number(suffix) >= 1 && Number(suffix) <= 4294967295 ? Number(suffix) : null;
      return revision === null ? [] : [{ ...row, revision }];
    });
}
export function insertCorrection(db: SqlExecutor, id: string, now: string, concept: string, question: string, outcome: MasteryOutcome): void {
  try {
    db.run(`INSERT INTO mastery_events (id, created_at, source, concept_key, item_id, outcome, weight, signal, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1.0, ?7, ?2) ON CONFLICT(id) DO NOTHING`, [id, now, 'qbank', concept, question, outcomeDb(outcome), clamp(targetSignal(outcome))]);
  } catch (e) { throw appError('Database', `insert mastery correction event: ${errorText(e)}`); }
}
/** Rust `dstu-research/src/insight/recall.rs:426-448` `record_recall_verdict_to_mastery`. */
export function insertInsightRecallVerdict(
  db: SqlExecutor, insightId: string, sessionId: string, success: boolean, now: string,
): void {
  const outcome = success ? 'correct' : 'wrong';
  try {
    db.run(`INSERT OR IGNORE INTO mastery_events
      (id, created_at, source, concept_key, item_id, outcome, weight, signal, updated_at)
      VALUES (?1, ?2, 'insight', ?3, ?3, ?4, 1.0, ?5, ?2)`,
    [`me_insight_${insightId}_${sessionId}_${outcome}`, now, `insight:${insightId}`, outcome, success ? 1.0 : 0.0]);
  } catch (e) { throw appError('Database', `写入 mastery 证据失败: ${errorText(e)}`); }
}
