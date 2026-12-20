import './local-runtime-fixture.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineChange } from '../src/change-payload.ts';
import { applyDownloadedChangesWithConflictGuard } from '../repository/apply-guard.ts';
import { ensureConflictTable } from '../repository/conflict-resolver.ts';
import { ensureIdAliasTable } from '../repository/apply-id-aliases.ts';
import { enrichChangesWithData, recordIdsForPendingChange } from '../repository/record-data.ts';
import { openTestDatabase, type TestDatabase } from './test-db.ts';

const early = '2026-12-19T22:00:00.100Z';
const late = '2026-12-19T22:00:00.250Z';
const here = 'as_1234567890', there = 'as_0987654321';
let db: TestDatabase;

function submission(id: string, request = 'retry', content = '1 + 1') {
  const time = id === here ? early : late;
  return { id, question_id: 'q', user_answer: '2', is_correct: 1, grading_method: 'manual', submitted_at: time,
    client_request_id: request, deleted_at: null, updated_at: null, local_version: 0, question_snapshot_json: JSON.stringify({
      id: 'q', content, question_updated_at: time,
    }), material_snapshot_json: null };
}

function changes(id: string, request = 'retry', content = '1 + 1'): EngineChange[] {
  const answer = submission(id, request, content);
  const time = answer.submitted_at;
  const event = 'me_qbank_' + id;
  const shared = { database_name: 'vfs', operation: 'Insert', changed_at: time, suppress_change_log: true,
    source_device_id: id, source_seq: 1 } as const;
  return [
    { ...shared, table_name: 'questions', record_id: 'q',
      data: { id: 'q', exam_id: 'exam', content, user_answer: '2', is_correct: 1, attempt_count: 1, correct_count: 1,
        status: 'in_progress', last_attempt_at: time, updated_at: time, deleted_at: null } },
    { ...shared, table_name: 'answer_submissions', record_id: id, data: answer },
    { ...shared, table_name: 'mastery_events', record_id: event, data: {
      id: event, source: 'qbank', item_id: 'q', concept_key: 'arithmetic', outcome: 'correct',
      created_at: time, updated_at: time, deleted_at: null,
    } },
  ];
}

function download(rows: EngineChange[]) {
  const result = applyDownloadedChangesWithConflictGuard(db, rows, { deviceId: 'local' }, {
    policy: 'KeepLatest', cloudDeviceId: 'remote', localDeviceId: 'local', deferConflictingOverwrite: true,
  });
  expect(result.apply.failures).toEqual([]);
  return result;
}

function pending(id = here) {
  download(changes(id));
  db.run("INSERT INTO __change_log(table_name,record_id,operation) VALUES ('questions','q','UPDATE'),('answer_submissions',?1,'INSERT'),('mastery_events',?2,'INSERT')",
    [id, 'me_qbank_' + id]);
}

beforeEach(() => {
  db = openTestDatabase();
  ensureConflictTable(db);
  ensureIdAliasTable(db);
  db.exec(`
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, operation TEXT,
      changed_at TEXT DEFAULT (datetime('now')), sync_version INTEGER DEFAULT 0);
    CREATE TABLE questions(id TEXT PRIMARY KEY, exam_id TEXT, content TEXT, user_answer TEXT, is_correct INTEGER,
      attempt_count INTEGER, correct_count INTEGER, status TEXT, last_attempt_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE answer_submissions(id TEXT PRIMARY KEY, question_id TEXT REFERENCES questions(id),
      user_answer TEXT, is_correct INTEGER, grading_method TEXT, submitted_at TEXT, client_request_id TEXT,
      deleted_at TEXT, updated_at TEXT, local_version INTEGER, question_snapshot_json TEXT, material_snapshot_json TEXT, UNIQUE(question_id,client_request_id));
    CREATE TABLE mastery_events(id TEXT PRIMARY KEY, source TEXT, item_id TEXT, concept_key TEXT,
      outcome TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
  `);
});
afterEach(() => db.raw.close());

describe('a retried answer and its mastery signal', () => {
  it.each([[here, there], [there, here]])('is counted once when %s answers first locally', (local, remote) => {
    pending(local);
    expect(download(changes(remote)).conflict.conflicts_saved).toBe(0);
    expect(db.all('SELECT id,submitted_at FROM answer_submissions')).toEqual([{ id: local, submitted_at: early }]);
    expect(db.all('SELECT id,created_at FROM mastery_events')).toEqual([{ id: 'me_qbank_' + local, created_at: early }]);
    expect(db.pluck('SELECT last_attempt_at FROM questions')).toBe(early);
    const base = changes(remote)[2]!;
    const revision = base.record_id + '_r1';
    download([{ ...base, operation: 'Update', data: { ...base.data as object, deleted_at: late, updated_at: late } },
      { ...base, record_id: revision, data: { ...base.data as object, id: revision, outcome: 'wrong' } }]);
    expect(db.all('SELECT id,outcome FROM mastery_events WHERE deleted_at IS NULL')).toEqual([
      { id: 'me_qbank_' + local + '_r1', outcome: 'wrong' },
    ]);
  });

  it.each([[here, there], [there, here]])('receives both retries on a new device starting at %s', (first, next) => {
    const rows = [...changes(first), ...changes(next)];
    expect(download(rows).conflict.conflicts_saved).toBe(0);
    expect(db.pluck('SELECT count(*) FROM answer_submissions')).toBe(1);
    expect(db.pluck('SELECT count(*) FROM mastery_events')).toBe(1);
    expect(db.pluck('SELECT last_attempt_at FROM questions')).toBe(early);
  });

  it('uses the first uploaded verdict even when an INSERT and UPDATE carry that same correction', () => {
    pending();
    const [question, answer] = changes(there) as [EngineChange, EngineChange];
    const updated = { ...answer, data: { ...submission(there), is_correct: 0, local_version: 1, updated_at: late } };
    const result = download([
      { ...question, operation: 'Update', data: { ...question.data as object, correct_count: 0, is_correct: 0, status: 'review' } },
      updated, { ...updated, operation: 'Update' },
    ]);
    expect(result.conflict.conflicts_saved).toBe(0);
    expect(db.get('SELECT is_correct,correct_count,status FROM questions')).toEqual({ is_correct: 0, correct_count: 0, status: 'review' });
    expect(db.pluck('SELECT is_correct FROM answer_submissions')).toBe(0);
  });

  it.each([true, false])('keeps a corrected grade on a fresh device (correction first = %s)', first => {
    const [question, original] = changes(here) as [EngineChange, EngineChange];
    const updated: EngineChange = { ...original, record_id: there, operation: 'Update',
      data: { ...submission(there), is_correct: 0, updated_at: late, local_version: 1 } };
    const result = download([question, ...(first ? [updated, original] : [original, updated])]);
    expect(result.conflict.conflicts_saved).toBe(0);
    expect(db.all('SELECT is_correct,local_version FROM answer_submissions')).toEqual([{ is_correct: 0, local_version: 1 }]);
  });

  it('preserves independent identical answers for an explicit progress decision', () => {
    pending();
    download(changes(there, 'second-request'));
    expect(db.pluck('SELECT count(*) FROM answer_submissions')).toBe(2);
    expect(db.pluck('SELECT count(*) FROM mastery_events')).toBe(2);
    expect(db.pluck("SELECT count(*) FROM __sync_conflicts WHERE table_name='questions'")).toBe(2);
  });

  it('does not ignore edits to frozen question content under the same request id', () => {
    pending();
    download(changes(there, 'retry', '2 + 0'));
    expect(db.pluck("SELECT count(*) FROM __sync_conflicts WHERE table_name='answer_submissions'")).toBe(2);
    expect(db.pluck('SELECT content FROM questions')).toBe('1 + 1');
  });

  it('sends a reset to known submission aliases and leaves unrelated live records alone', () => {
    pending();
    download(changes(there));
    expect(recordIdsForPendingChange(db, 'answer_submissions', here, 'Delete')).toEqual([here]);
    db.run('DELETE FROM answer_submissions WHERE id=?1', [here]);
    db.run("INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES ('answer_submissions','kept',?1)", [here]);
    db.run("INSERT INTO answer_submissions(id,question_id,client_request_id) VALUES ('kept','q','other')");
    const reset = enrichChangesWithData(db, [{ id: 50, sync_version: 0, changed_at: late,
      table_name: 'answer_submissions', record_id: here, operation: 'Delete' }]);
    expect(reset.map(row => [row.record_id, row.operation, row.change_log_id])).toEqual([[here, 'Delete', 50], [there, 'Delete', 50]]);
  });
});

describe('a reused request number after a physical progress reset', () => {
  const reset = (id: string): EngineChange => ({
    database_name: 'vfs', table_name: 'answer_submissions', record_id: id, operation: 'Delete',
    data: null, changed_at: '2026-12-19T22:00:00.200Z', hard_delete: true,
    source_device_id: 'resetter', source_seq: 1, suppress_change_log: true,
  });
  const retake = () => changes(there).map(row => ({ ...row, source_device_id: here, source_seq: 2 }));
  const check = () => {
    expect(db.all('SELECT id, submitted_at FROM answer_submissions')).toEqual([{ id: there, submitted_at: late }]);
    expect(db.all('SELECT id FROM mastery_events ORDER BY id')).toEqual(
      [here, there].sort().map(id => ({ id: 'me_qbank_' + id })),
    );
    expect(db.pluck("SELECT count(*) FROM __sync_id_aliases WHERE table_name='answer_submissions' AND remote_id=?1", [there])).toBe(0);
    expect(db.all('SELECT table_name, record_id, side, resolved_at FROM __sync_conflicts')).toEqual([]);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts')).toBe(0);
  };

  it.each(['first', 'last', 'between'])('keeps a new submission on a fresh peer with the reset %s', position => {
    const original = changes(here);
    const retry = retake();
    const batch = position === 'first' ? [reset(here), ...retry, ...original]
      : position === 'last' ? [...original, ...retry, reset(here)] : [...original, reset(here), ...retry];
    download(batch);
    check();
    download(batch);
    check();
    download([reset(here)]);
    check();
  });

  it('frees a previous answer on a peer that missed the reset and the retake', () => {
    download(changes(here));
    download([...retake(), reset(here)]);
    check();
  });

  it.each(['same history', 'changed question', 'unrelated reset', 'manual plan', 'different plan writer', 'later reset'])(
    'replays a restored attempt with another device’s reset and its initial plan (%s)', scenario => {
      db.exec(`CREATE TABLE review_plans(id TEXT PRIMARY KEY, question_id TEXT UNIQUE REFERENCES questions(id),
        exam_id TEXT, status TEXT, created_at TEXT, updated_at TEXT, total_reviews INTEGER, total_correct INTEGER,
        last_review_date TEXT, fsrs_last_review_at INTEGER, fsrs_due_at INTEGER, fsrs_plan_revision TEXT, deleted_at TEXT)`);
      const old = changes(here), current = retake();
      const removed = reset(here);
      const clearedAt = scenario === 'later reset' ? '2026-12-19T22:00:00.300Z' : removed.changed_at;
      const clear: EngineChange = {
        ...removed, operation: 'Update', table_name: 'questions', record_id: 'q', hard_delete: false,
        source_device_id: scenario === 'unrelated reset' ? 'another' : removed.source_device_id,
        changed_at: clearedAt,
        data: { ...old[0]!.data as object, content: scenario === 'changed question' ? 'edited independently' : '1 + 1',
          attempt_count: 0, correct_count: 0, last_attempt_at: null, user_answer: null, is_correct: null,
          status: 'new', updated_at: clearedAt },
      };
      const plan = { id: 'p', question_id: 'q', exam_id: 'exam', status: 'new', created_at: early, updated_at: early,
        total_reviews: 0, total_correct: 0, last_review_date: null, fsrs_last_review_at: null, fsrs_due_at: null,
        fsrs_plan_revision: null, deleted_at: null };
      const initial: EngineChange = {
        ...old[0]!, table_name: 'review_plans', record_id: 'p',
        source_device_id: scenario === 'different plan writer' ? 'other' : here,
        data: scenario === 'manual plan' ? { ...plan, status: 'suspended' } : plan,
      };
      const advanced: EngineChange = {
        ...current[0]!, table_name: 'review_plans', operation: 'Update', record_id: 'p',
        data: { ...plan, status: 'learning', updated_at: late, total_reviews: 1, total_correct: 1,
          last_review_date: '2026-12-19', fsrs_last_review_at: Date.parse(late),
          fsrs_due_at: Date.parse(late) + 600_000, fsrs_plan_revision: late },
      };
      // A full restore contains the latest business rows and no sync cursors.
      download([...current, advanced]);
      download([...old, initial, ...current, advanced, clear, removed]);
      const conflicts = db.all<{ table_name: string }>('SELECT DISTINCT table_name FROM __sync_conflicts WHERE resolved_at IS NULL');
      if (scenario === 'same history') expect(conflicts).toEqual([]);
      else if (scenario === 'manual plan' || scenario === 'different plan writer') {
        expect(conflicts).toContainEqual({ table_name: 'review_plans' });
      } else if (scenario === 'later reset') {
        expect(db.pluck('SELECT attempt_count FROM questions')).toBe(0);
      } else expect(conflicts).toContainEqual({ table_name: 'questions' });
      expect(db.pluck('SELECT id FROM answer_submissions')).toBe(there);
      expect(db.pluck('SELECT status FROM review_plans')).toBe('learning');
    });

  it.each(['other writer', 'different request', 'different question body', 'missing sequence'])(
    'preserves the historical conflict when the replacement is unproven (%s)', kind => {
      const original = changes(here, 'retry', kind === 'different question body' ? 'another prompt' : '1 + 1');
      const newer = retake();
      if (kind === 'other writer') newer.forEach(row => { row.source_device_id = 'other'; });
      if (kind === 'missing sequence') original.forEach(row => { row.source_seq = null; });
      if (kind === 'different request') newer[1]!.data = submission(there, 'other');
      download(newer);
      download([...original, ...newer, reset(here)]);
      expect(db.pluck("SELECT count(*) FROM __sync_conflicts WHERE table_name='questions' AND side='cloud'")).toBe(1);
      expect(db.pluck('SELECT id FROM answer_submissions')).toBe(there);
    });

  it('keeps old retry aliases tied to the removed answer when the same request is used again', () => {
    const alias = 'as_3456789012';
    download(changes(here));
    download(changes(alias));
    expect(db.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE remote_id=?1", [alias])).toBe(here);
    download([reset(alias), ...retake(), reset(here)]);
    check();
    download([reset(alias)]);
    check();
  });

  it.each(['new peer', 'offline peer', 'legacy unnumbered deletes', 'same publication'])(
    'preserves every mastery event after two resets of the same request (%s)', scenario => {
      const middle = 'as_7890123456';
      const first = { ...reset(here), change_log_id: 4 };
      const second = { ...reset(middle), changed_at: '2026-12-19T22:00:00.230Z', source_seq: 2, change_log_id: 9 };
      if (scenario === 'legacy unnumbered deletes') {
        first.change_log_id = 0;
        second.change_log_id = 0;
      }
      if (scenario === 'same publication') second.source_seq = 1;
      const old = changes(here);
      const next = changes(middle).map(row => ({ ...row, source_seq: 2, changed_at: '2026-12-19T22:00:00.210Z' }));
      next[1]!.data = { ...submission(middle), submitted_at: '2026-12-19T22:00:00.210Z' };
      if (scenario === 'offline peer') download(old);
      download([second, ...next, ...retake(), first, ...(scenario === 'offline peer' ? [] : old)]);
      expect(db.pluck('SELECT id FROM answer_submissions')).toBe(there);
      expect(db.all('SELECT id FROM mastery_events ORDER BY id')).toEqual(
        [here, middle, there].sort().map(id => ({ id: 'me_qbank_' + id })),
      );
      expect(db.pluck("SELECT count(*) FROM __sync_id_aliases WHERE table_name='answer_submissions'")).toBe(0);
    });

  it('recognizes two aliases explicitly removed by the same reset operation on a new peer', () => {
    const alias = 'as_7890123456';
    const duplicate = changes(alias);
    duplicate[1]!.data = { ...submission(alias), submitted_at: early };
    download([...changes(here), ...duplicate, { ...reset(here), change_log_id: 19 },
      { ...reset(alias), change_log_id: 19 }, ...retake()]);
    expect(db.pluck('SELECT id FROM answer_submissions')).toBe(there);
    expect(db.pluck('SELECT count(*) FROM mastery_events')).toBe(2);
  });

  it.each(['existing peer', 'fresh peer', 'prior reset', 'late original'])(
    'uses one reset as evidence of a retry even when the second answer never went on the wire (%s)', peer => {
      const original = changes(here);
      const alias = 'as_7890123456';
      const event = changes(alias)[2]!;
      const decided: EngineChange = {
        ...event, operation: 'Update', data: { ...event.data as object, outcome: 'wrong', updated_at: late },
      };
      const decision: EngineChange[] = [
        { ...reset(alias), change_log_id: 19 }, { ...reset(here), change_log_id: 19 }, decided,
      ];
      if (peer === 'existing peer' || peer === 'prior reset') download(original);
      if (peer === 'prior reset') download([reset(here)]);
      download(peer === 'fresh peer' ? [...original, ...decision] : decision);
      if (peer === 'late original') download(original);
      expect(db.pluck('SELECT count(*) FROM answer_submissions')).toBe(0);
      expect(db.all('SELECT outcome FROM mastery_events')).toEqual([{ outcome: 'wrong' }]);
      download([decided, ...retake()]);
      expect(db.all('SELECT outcome FROM mastery_events ORDER BY outcome')).toEqual([{ outcome: 'correct' }, { outcome: 'wrong' }]);
      expect(db.pluck('SELECT id FROM answer_submissions')).toBe(there);
    });

  it.each(['one download', 'later download'])(
    'does not request another decision for the older grade when the deciding writer sorts first (%s)', arrival => {
      const original = changes(here);
      const alias = 'as_7890123456', event = changes(alias)[2]!;
      const chosen: EngineChange[] = [
        { ...event, operation: 'Update', data: { ...event.data as object, outcome: 'wrong' } },
        { ...reset(alias), change_log_id: 19 }, { ...reset(here), change_log_id: 19 },
      ];
      if (arrival === 'one download') download([...chosen, ...original]);
      else { download(chosen); download(original); }
      expect(db.all('SELECT outcome FROM mastery_events')).toEqual([{ outcome: 'wrong' }]);
      expect(db.all('SELECT table_name,side FROM __sync_conflicts WHERE resolved_at IS NULL')).toEqual([]);
    });

  it.each(['same writer', 'independent writer'])(
    'replays a purge before its explicit undo but keeps an independent verdict visible (%s)', origin => {
      const alias = 'as_7890123456';
      const restored: EngineChange = {
        ...changes(alias)[1]!, source_device_id: origin === 'same writer' ? 'resetter' : 'grader', source_seq: 2,
        changed_at: late, data: { ...submission(alias), submitted_at: early, updated_at: late },
      };
      const result = download([restored, { ...reset(here), change_log_id: 11 }, { ...reset(alias), change_log_id: 11 },
        ...changes(here)]);
      expect(db.all('SELECT submitted_at,updated_at FROM answer_submissions')).toEqual([{ submitted_at: early, updated_at: late }]);
      if (origin === 'same writer') {
        expect(result.conflict.conflicts_saved).toBe(0);
        expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts')).toBe(0);
      } else expect(result.conflict.conflicts_saved).toBeGreaterThan(0);
    });

  it('does not write a retake through a pending local row whose deletion needs a decision', () => {
    pending();
    const result = applyDownloadedChangesWithConflictGuard(db, [reset(here), retake()[1]!], { deviceId: 'local' }, {
      policy: 'KeepLatest', cloudDeviceId: 'remote', localDeviceId: 'local', deferConflictingOverwrite: true,
    });
    expect(db.all('SELECT id, submitted_at FROM answer_submissions')).toEqual([{ id: here, submitted_at: early }]);
    expect(db.pluck("SELECT count(*) FROM __sync_conflicts WHERE table_name='answer_submissions'")).toBeGreaterThan(0);
    expect(result.apply.failures.some(f => f.record_id === there)).toBe(true);
  });
});
