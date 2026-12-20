import './local-runtime-fixture.ts';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { applyDownloadedChangesWithConflictGuard } from '../repository/apply-guard.ts';
import { ensureConflictTable } from '../repository/conflict-resolver.ts';
import { ensureIdAliasTable } from '../repository/apply-id-aliases.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { openTestDatabase, type TestDatabase } from './test-db.ts';

let db: TestDatabase;
const first = '2026-12-19T12:00:00.100Z';
const second = '2026-12-19T12:00:01.300Z';

beforeEach(() => {
  db = openTestDatabase();
  ensureConflictTable(db);
  ensureIdAliasTable(db);
  db.exec(`
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, operation TEXT,
      changed_at TEXT DEFAULT (datetime('now')), sync_version INTEGER DEFAULT 0);
    CREATE TABLE questions(id TEXT PRIMARY KEY, exam_id TEXT, deleted_at TEXT);
    INSERT INTO questions VALUES ('q','exam',NULL);
    CREATE TABLE answer_submissions(id TEXT PRIMARY KEY, question_id TEXT REFERENCES questions(id),
      user_answer TEXT, is_correct INTEGER, grading_method TEXT, submitted_at TEXT, client_request_id TEXT,
      deleted_at TEXT, updated_at TEXT, local_version INTEGER, question_snapshot_json TEXT, material_snapshot_json TEXT,
      UNIQUE(question_id,client_request_id));
    CREATE TABLE review_plans(id TEXT PRIMARY KEY, question_id TEXT NOT NULL UNIQUE REFERENCES questions(id),
      exam_id TEXT, status TEXT, total_reviews INTEGER, total_correct INTEGER, next_review_date TEXT,
      last_review_date TEXT, fsrs_due_at INTEGER, fsrs_last_review_at INTEGER, fsrs_plan_revision TEXT,
      updated_at TEXT, created_at TEXT, deleted_at TEXT, local_version INTEGER, is_difficult INTEGER);
  `);
});
afterEach(() => db.raw.close());

function attempt(writer: string, clock: string, correct: boolean) {
  const common = { database_name: 'vfs', changed_at: clock, source_device_id: writer, source_seq: 3,
    operation: 'Insert', suppress_change_log: true } as const;
  const submission = { id: 'as_' + writer, question_id: 'q', client_request_id: 'same',
    user_answer: '2', is_correct: Number(correct), grading_method: 'manual', submitted_at: clock, deleted_at: null,
    updated_at: null, local_version: 0, question_snapshot_json: '{"id":"q"}', material_snapshot_json: null };
  const plan = { id: correct ? 'existing' : 'rp_' + writer, question_id: 'q', exam_id: 'exam',
    status: correct ? 'learning' : 'new', total_reviews: Number(correct), total_correct: Number(correct),
    next_review_date: '2026-12-19', last_review_date: correct ? '2026-12-19' : null,
    fsrs_due_at: correct ? Date.parse(clock) + 600000 : null, fsrs_last_review_at: correct ? Date.parse(clock) : null,
    fsrs_plan_revision: correct ? clock : null, updated_at: clock,
    created_at: correct ? '2026-12-18T12:00:00Z' : clock, deleted_at: null, local_version: 0, is_difficult: 0 };
  const answer = { ...common, table_name: 'answer_submissions', record_id: submission.id, data: submission };
  const schedule: EngineChange = { ...common, table_name: 'review_plans', record_id: plan.id, data: plan,
    operation: correct ? 'Update' : 'Insert' };
  return { answer, schedule, plan };
}

function download(...rows: EngineChange[]) {
  const { apply, conflict } = applyDownloadedChangesWithConflictGuard(db, rows, { deviceId: 'local' }, {
    policy: 'KeepLatest', cloudDeviceId: 'remote', localDeviceId: 'local', deferConflictingOverwrite: true,
  });
  expect(apply.failures).toEqual([]);
  return conflict.conflicts_saved;
}

function pending(clock: string, correct: boolean) {
  const local = attempt('here', clock, correct);
  download(local.answer, local.schedule);
  db.run(`INSERT INTO __change_log(table_name,record_id,operation) VALUES
    ('answer_submissions','as_here','INSERT'), ('review_plans',?1,?2)`, [local.plan.id, local.schedule.operation]);
}

it.each([[true, first, second], [true, second, first], [false, first, second], [false, second, first]] as const)(
  'keeps one equivalent schedule for a retried answer (correct=%s, local=%s)', (correct, local, remote) => {
    pending(local, correct);
    const { answer, schedule } = attempt('there', remote, correct);
    expect(download(answer, schedule)).toBe(0);
    expect(db.all('SELECT updated_at, fsrs_due_at FROM review_plans')).toEqual([
      { updated_at: first, fsrs_due_at: correct ? Date.parse(first) + 600000 : null },
    ]);
    expect(db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(1);
  });

it.each([true, false])('keeps the original schedule on a fresh peer when the later answer sorts first (correct=%s)', correct => {
  const a = attempt('first-device-id', second, correct);
  const b = attempt('second-device-id', first, correct);
  expect(download(a.answer, a.schedule, b.answer, b.schedule)).toBe(0);
  expect(db.all('SELECT updated_at, fsrs_due_at FROM review_plans')).toEqual([
    { updated_at: first, fsrs_due_at: correct ? Date.parse(first) + 600000 : null },
  ]);
});

it.each(['new request', 'other writer', 'later publication', 'no sequence', 'suspended', 'different due',
  'earlier independent review', 'different revision', 'different payload', 'changed difficulty'])(
  'leaves an independent plan decision visible for %s', kind => {
    pending(first, true);
    const { answer, schedule, plan } = attempt('there', second, true);
    if (kind === 'new request') answer.data.client_request_id = 'distinct';
    if (kind === 'other writer') schedule.source_device_id = 'third';
    if (kind === 'later publication') schedule.source_seq = 4;
    if (kind === 'no sequence') schedule.source_seq = null;
    if (kind === 'suspended') plan.status = 'suspended';
    if (kind === 'different due') plan.fsrs_due_at = Date.parse(second) + 600001;
    if (kind === 'earlier independent review') {
      plan.fsrs_last_review_at = Date.parse(second) - 1;
      plan.fsrs_due_at = Date.parse(second) + 599999;
    }
    if (kind === 'different revision') plan.fsrs_plan_revision = first;
    if (kind === 'different payload') answer.data.user_answer = '3';
    if (kind === 'changed difficulty') plan.is_difficult = 1;
    download(answer, schedule);
    expect(db.pluck("SELECT COUNT(*) FROM __sync_conflicts WHERE table_name='review_plans' AND resolved_at IS NULL")).toBe(2);
    expect(db.pluck('SELECT updated_at FROM review_plans')).toBe(first);
  });
