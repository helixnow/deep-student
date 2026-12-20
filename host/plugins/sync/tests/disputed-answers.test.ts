import './local-runtime-fixture.ts';
import { describe, expect, it } from 'vitest';
import type { EngineChange } from '../src/change-payload.ts';
import { partitionUploadCandidatesAfterDownload } from '../src/record-progress.ts';
import { ensureConflictTable } from '../repository/conflict-resolver.ts';
import { ensureIdAliasTable } from '../repository/apply-id-aliases.ts';
import { keyOf } from '../repository/apply-shared.ts';
import { touchesPendingRecordDecision, unresolvedUploadKeys, unresolvedUploadKeyMatches } from '../repository/conflicts.ts';
import { openTestDatabase } from './test-db.ts';

const local = 'as_z5i5LSfGw8', remote = 'as_Kx4Ffh2-aN';
const change = (table: string, id: string, question = 'q'): EngineChange => ({
  database_name: 'vfs', table_name: table, record_id: id, operation: 'Insert',
  data: { id, question_id: question }, changed_at: '2026-12-19T12:34:56Z',
});

describe('a decision about one submitted answer', () => {
  it('holds every alias, corrections and the plan without blocking other answers or plans', () => {
    const db = openTestDatabase();
    try {
      ensureConflictTable(db);
      ensureIdAliasTable(db);
      db.exec(`
        CREATE TABLE answer_submissions(id TEXT PRIMARY KEY,question_id TEXT);
        CREATE TABLE review_plans(id TEXT PRIMARY KEY,question_id TEXT);
        INSERT INTO review_plans VALUES ('plan','q'),('other-plan','other');
      `);
      db.run("INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES ('answer_submissions',?1,?2)", [remote, local]);
      db.run('INSERT INTO answer_submissions VALUES (?1,?2)', [local, 'q']);
      db.run("INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES('answer_submissions',?1,'local',?2)",
        [local, JSON.stringify({ id: local, question_id: 'q' })]);
      const held = unresolvedUploadKeys(db);
      for (const id of [local, remote]) {
        expect(unresolvedUploadKeyMatches(held, 'answer_submissions', id)).toBe(true);
        for (const suffix of ['', '_r2']) {
          expect(unresolvedUploadKeyMatches(held, 'mastery_events', 'me_qbank_' + id + suffix)).toBe(true);
        }
      }
      expect(unresolvedUploadKeyMatches(held, 'questions', 'q')).toBe(true);
      expect(unresolvedUploadKeyMatches(held, 'review_plans', 'plan')).toBe(true);
      expect(unresolvedUploadKeyMatches(held, 'review_plans', 'other-plan')).toBe(false);
      expect(unresolvedUploadKeyMatches(held, 'mastery_events', 'me_qbank_' + local + 'extra')).toBe(false);
      expect(touchesPendingRecordDecision(db, [change('review_plans', 'incoming')])).toBe(true);
      expect(touchesPendingRecordDecision(db, [change('answer_submissions', 'independent')])).toBe(false);
      db.run("UPDATE __sync_conflicts SET resolved_at='2026-12-19'");
      expect(unresolvedUploadKeys(db).size).toBe(0);
    } finally { db.raw.close(); }
  });

  it('also holds newly downloaded conflicts before upload and leaves ordinary progress mergeable', () => {
    const pending = [change('questions', 'q'), change('answer_submissions', local),
      change('mastery_events', 'me_qbank_' + local), change('review_plans', 'plan')];
    const independent = [change('answer_submissions', 'other'), change('mastery_events', 'me_qbank_other'),
      change('review_plans', 'other-plan', 'another')];
    const all = [...pending, ...independent];
    const disputed = partitionUploadCandidatesAfterDownload(all, new Set(), new Set([keyOf('answer_submissions', local)]));
    expect(disputed.toUpload).toEqual(independent);
    expect(disputed.toMark).toEqual(independent);
    const progress = partitionUploadCandidatesAfterDownload(all, new Set(), new Set([keyOf('questions', 'q')]));
    expect(progress.toUpload).toEqual(all.slice(1));
  });
});
