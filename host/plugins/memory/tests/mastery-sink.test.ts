import { afterEach, describe, expect, it } from 'vitest';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { MasteryProfileSink } from '../../review/api.ts';
import { WEAK_POINT_SOURCE_MASTERY } from '../src/profile-store.ts';
import { emptyProfileUpdate, MAX_WEAK_POINTS } from '../src/learner-profile.ts';
import type { MemoryServiceImpl } from '../src/service.ts';
import { setupMemoryHost, type MemoryHost } from './support.ts';

let current: MemoryHost | undefined;
afterEach(async () => { await current?.dispose(); current = undefined; });

describe('mastery profile sink', () => {
  it('replays cumulative evidence on a synced root without multiple notes, dates or versions drifting', async () => {
    current = await setupMemoryHost();
    const service = current.host.ctx.get('memory') as unknown as MemoryServiceImpl;
    const evidence = { score: 0.25, total: 3, wrongCount: 3,
      recentWrongSummary: 'q1, q2, q3', lastSignalAt: '2026-10-10T02:00:00.123456789Z' };
    service.upsertWeakPointFromMastery('配方', evidence);
    // A fresh peer receives VFS notes before it has any local memory preference.
    service.setConfigValue('memory_root_folder_id', '');
    expect(service.loadProfile()?.weak_points[0]?.evidence_count).toBe(3);
    const fourth = { ...evidence, total: 4, wrongCount: 4, subject: '数学' };
    service.upsertWeakPointFromMastery('配方', fourth);
    const before = service.loadProfile()!;
    expect(before.version).toBe(2);
    expect(before.weak_points).toHaveLength(1);
    expect(before.weak_points[0]).toMatchObject({ subject: '数学', evidence_count: 4, last_seen: '2026-10-10' });
    service.upsertWeakPointFromMastery('配方', fourth);
    service.upsertWeakPointFromMastery('配方', { ...fourth, subject: null });
    expect(service.loadProfile()).toEqual(before);
    expect(service.loadProfileHistory().map(p => p.version)).toEqual([2, 1]);
    expect(current.db.pluck("SELECT count(*) FROM notes WHERE title = '__learner_profile__' AND deleted_at IS NULL")).toBe(1);
    service.upsertWeakPointFromMastery('配方', { ...fourth, wrongCount: 3 });
    expect(service.loadProfile()?.weak_points[0]?.evidence_count).toBe(3);
    service.removeWeakPointFromMastery('配方');
    service.removeWeakPointFromMastery('配方');
    expect(service.loadProfile()?.weak_points).toEqual([]);
    expect(service.loadProfileHistory().map(p => p.version)).toEqual([4, 3, 2, 1]);
  });

  it('protects explicit edits in both directions, including recovery and full profiles', async () => {
    current = await setupMemoryHost();
    const service = current.host.ctx.get('memory') as unknown as MemoryServiceImpl;
    const evidence = { subject: '数学', score: 0.25, total: 10, wrongCount: 9, recentWrongSummary: 'q1' };
    service.upsertWeakPointFromMastery('配方', evidence);
    const update = emptyProfileUpdate();
    update.recent_status = '保留目标';
    update.weak_points_add = Array.from({ length: MAX_WEAK_POINTS }, (_, i) => ({
      subject: '数学', knowledge_point: i === 0 ? '配方' : '知识点' + i,
      error_pattern: '手工录入', evidence_count: 1, last_seen: '2026-07-19',
    }));
    service.applyProfileUpdate(update, { source: 'handler', reason: '编辑画像', limitPolicy: 'reject' });
    const manual = service.loadProfile()!;
    expect(manual.weak_points).toEqual(update.weak_points_add);
    service.upsertWeakPointFromMastery('配方', evidence);
    service.upsertWeakPointFromMastery('知识点1', evidence);
    service.removeWeakPointFromMastery('配方');
    service.upsertWeakPointFromMastery('新概念', evidence);
    expect(service.loadProfile()).toEqual(manual);
  });

  it('upserts and removes mastery weak points through the memory profile', async () => {
    current = await setupMemoryHost();
    await current.host.invoke<string>('memory_get_or_create_root_folder');
    const sink = current.host.ctx.get('masteryProfileSink') as MasteryProfileSink | undefined;
    expect(sink).toBeDefined();
    const service = current.host.ctx.get('memory') as unknown as MemoryServiceImpl;
    const conn = current.db as unknown as SqlExecutor;

    sink!.upsertWeakPointFromMastery(conn, '  concept-a  ', {
      score: 0.5, total: 10, wrongCount: 3, recentWrongSummary: 'q1, q2',
    });

    const profile = service.loadProfile();
    expect(profile).not.toBeNull();
    const weakPoint = profile!.weak_points.find(point => point.knowledge_point === 'concept-a');
    expect(weakPoint).toMatchObject({
      subject: '掌握度', evidence_count: 3, source: WEAK_POINT_SOURCE_MASTERY,
    });
    expect(weakPoint!.error_pattern).toBe('[mastery] score=0.50 total=10 wrongs=3; q1, q2');

    sink!.removeWeakPointFromMastery(conn, 'CONCEPT-A');
    expect(service.loadProfile()!.weak_points
      .some(point => point.knowledge_point === 'concept-a')).toBe(false);
  });

  it('keeps the Rust mastery concept validation', async () => {
    current = await setupMemoryHost();
    await current.host.invoke<string>('memory_get_or_create_root_folder');
    const sink = current.host.ctx.get('masteryProfileSink') as MasteryProfileSink;
    expect(() => sink.upsertWeakPointFromMastery(current!.db as unknown as SqlExecutor, '   ', {
      score: 0, total: 0, wrongCount: 0, recentWrongSummary: '',
    })).toThrow(/mastery concept must be non-empty/);
    expect(() => sink.removeWeakPointFromMastery(
      current!.db as unknown as SqlExecutor, '   '))
      .toThrow(/mastery concept must be non-empty/);
  });
});
