import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import { notesServiceDouble } from './support/notes-service.ts';
import { pathsServiceDouble } from './support/paths-service.ts';
import { createVfsTestStorage } from './support/vfs-test-storage.ts';
import type { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import plugin from '../index.ts';

let root: string;
let storage: ReturnType<typeof createStorageService>;
let host: Awaited<ReturnType<typeof createTestHost>>;
let db: DatabaseHandle;
beforeEach(async () => {
  ({ root, storage } = await createVfsTestStorage('l11-review-plan-'));
  host = await createTestHost({ plugins: [plugin], provide: { storage, paths: pathsServiceDouble(), 'notes': notesServiceDouble(() => storage.database('vfs')) } });
  db = storage.database('vfs');
}, 120_000);
afterEach(async () => {
  await host?.dispose();
  storage?.dispose();
  if (root) rmSync(root, { recursive: true, force: true });
}, 120_000);
const reviewPlans = () => host.ctx.vfsRepo.reviewPlans;

describe('review_plan_repo.rs', { timeout: 120_000 }, () => {
  it('groups and filters review history by the calendar of the requesting client', () => {
    db.run('CREATE TEMP TABLE review_history (reviewed_at TEXT, plan_id TEXT, passed INTEGER)');
    db.run('CREATE TEMP TABLE review_plans (id TEXT, exam_id TEXT)');
    db.run("INSERT INTO review_plans VALUES ('a','exam'), ('b','elsewhere')");
    db.run(`INSERT INTO review_history VALUES
      ('2026-12-18T16:15:00+00:00','a',1), ('2026-12-19T01:00:00+00:00','a',0),
      ('2026-12-18T16:15:00+00:00','b',1)`);
    const forDay = (date: string, zone: string) => reviewPlans().getCalendarData(db, date, date, 'exam', zone);
    expect(forDay('2026-12-19', 'Asia/Shanghai')).toEqual([{ date: '2026-12-19', count: 2, passed: 1, failed: 1 }]);
    expect(forDay('2026-12-18', 'America/Los_Angeles')).toEqual([{ date: '2026-12-18', count: 2, passed: 1, failed: 1 }]);
    expect(forDay('2026-12-19', 'America/Los_Angeles')).toEqual([]);
    db.run(`INSERT INTO review_history VALUES
      ('2026-03-08T07:59:00Z','a',0), ('2026-03-08T08:00:00Z','a',1),
      ('2026-03-09T06:59:00Z','a',1), ('2026-03-09T07:00:00Z','a',0)`);
    expect(forDay('2026-03-08', 'America/Los_Angeles')).toEqual([{ date: '2026-03-08', count: 2, passed: 2, failed: 0 }]);
  });

  it('global_stats_bind_today_without_exam_parameter', () => {
    const stats = reviewPlans().getStats(db, null);
    expect(stats.exam_id).toBeNull();
    expect(stats.total_plans).toBe(0);
    expect(stats.due_today).toBe(0);
    expect(stats.total_reviews).toBe(0);
  });
});
