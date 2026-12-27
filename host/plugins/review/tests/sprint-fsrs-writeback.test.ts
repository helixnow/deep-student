import { readFileSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { SettleSprintSessionRequest } from '../api.ts';
import review from '../index.ts';
import { readSprintSettlement } from '../repository/exam-sprint.ts';
import { ensureDefaultDeck } from '../repository/fsrs.ts';
import { DailySprintService } from '../src/dailySprintService.ts';
import { FsrsReviewService } from '../src/review.ts';
import { insertTaskAndCard } from './anki-data-layer.ts';
import { mistakesFixture } from './storage.ts';

async function setup(legacy = false) {
  const fixture = mistakesFixture();
  const vfs = fixture.storage.database('vfs');
  for (const name of [
    'V20260130__init.sql',
    'V20260131__add_change_log.sql',
    'V20260718__add_mastery_tables.sql',
    'V20260719__mastery_events_signal.sql',
    'V20260720__mastery_events_sync.sql',
    'V20260909__mastery_events_insight_source.sql',
    'V20261006__study_time.sql',
    ...(legacy ? [] : ['V20261226__sprint_operations.sql']),
  ]) {
    vfs.exec(readFileSync(`resources/app/migrations/vfs/${name}`, 'utf8'));
  }
  const boot = () => createTestHost({ plugins: [review], provide: { storage: fixture.storage } });
  let host = await boot();
  const reopen = async () => {
    await host.dispose();
    fixture.storage.dispose();
    host = await boot();
    return { host, db: fixture.storage.database('mistakes'), vfs: fixture.storage.database('vfs') };
  };
  onTestFinished(async () => {
    await host.dispose();
    fixture.dispose();
  });
  const { db } = fixture;
  insertTaskAndCard(db, 'doc-a', 'task-a', 'card-a');
  insertTaskAndCard(db, 'doc-b', 'task-b', 'card-b');
  const fsrs = new FsrsReviewService(db);
  const cards = fsrs.enqueueCards(['card-a', 'card-b']).states;
  const a = cards[0]!;
  const b = cards[1]!;
  const answer = (
    card: typeof a, rating: 1 | 3, elapsedMs: number,
  ): SettleSprintSessionRequest['completedItems'][number] => ({
    kind: 'fsrs_card', sprintItemId: `fsrs:${card.id}`, cardStateId: card.id, ankiCardId: card.ankiCardId,
    rating, passed: rating > 1, elapsedMs, conceptTags: [], alreadyCommittedInline: false,
    planId: null, questionId: null, originalQuestionId: null, isVariant: false, mindmapId: null, nodeId: null,
  });
  const request: SettleSprintSessionRequest = {
    planSessionId: 'retry', spaceId: null, readinessBefore: new DailySprintService(host.ctx).getExamReadiness(),
    totalElapsedSeconds: 12, studyTimeSource: 'presence',
    completedItems: [answer(a, 1, 8000), answer(b, 3, 3000), answer(a, 3, 1000)],
  };
  const logA = `sprint:retry:fsrs:${a.id}`;
  const logB = `sprint:retry:fsrs:${b.id}`;
  const settle = () => new DailySprintService(host.ctx).settleSprintSession(request);
  const receipt = () => readSprintSettlement(db, request.planSessionId);
  const events = () => host.eventsNamed('fsrs://changed');
  const studySeconds = () => vfs.pluck<number>('SELECT COALESCE(SUM(seconds), 0) FROM study_time_daily');
  const mastery = () => vfs.all("SELECT id FROM mastery_events WHERE source = 'fsrs' ORDER BY rowid");
  const interrupt = () => {
    fsrs.suspendCard(b.id);
    expect(settle).toThrow('card is suspended');
    expect(receipt()).toBeNull();
    expect(events()).toEqual([]);
    expect(studySeconds()).toBe(0);
    expect(mastery()).toEqual([{ id: `me_fsrs_${logA}` }]);
    fsrs.unsuspendCard(b.id);
  };
  return { db, vfs, reopen, host, fsrs, a, b, logA, logB, request, settle, receipt, events, studySeconds, mastery, interrupt };
}

it.each(['fresh', 'lapse', 'final', 'next card'])('keeps sprint retry durations and final card log IDs aligned from %s', async stage => {
  const { db, fsrs, a, b, logA, logB, settle, receipt, events, mastery, interrupt } = await setup();
  if (stage === 'lapse' || stage === 'final') {
    const options = { desiredRetention: 0.88, compressInterval: (days: number) => days };
    fsrs.rateWithMasteryBias(a.id, 1, 8000, null, null, { ...options, operationId: `${logA}:lapse` });
    if (stage === 'final') fsrs.rateWithMasteryBias(a.id, 3, 1000, null, null, { ...options, operationId: logA });
    expect(mastery()).toEqual([]);
  }
  if (stage === 'next card') interrupt();

  const settled = settle();
  expect(settled).toMatchObject({
    totalCompleted: 2, passedCount: 2, againCount: 1, firstRatingPassedCount: 1,
    masteryEventsWritten: 2, studyTimeRecordedSeconds: 0, byKind: { fsrsCards: 2 },
  });
  expect(receipt()).toEqual(settled);
  expect(settle()).toEqual(settled);
  expect(mastery()).toEqual([{ id: `me_fsrs_${logA}` }, { id: `me_fsrs_${logB}` }]);
  expect(fsrs.getStats().reviewsToday).toBe(3);
  expect({
    logs: db.all('SELECT id, duration_ms FROM fsrs_review_logs ORDER BY rowid'),
    studyMs: fsrs.getReviewStatistics(7).dailyReviews.reduce((sum, day) => sum + day.studyMs, 0),
    events: events(),
  }).toEqual({
    logs: [
      { id: `${logA}:lapse`, duration_ms: 8000 },
      { id: logA, duration_ms: 1000 },
      { id: logB, duration_ms: 3000 },
    ],
    studyMs: 12000,
    events: [expect.objectContaining({ cards: [
      { id: a.id, ankiCardId: a.ankiCardId, logId: logA },
      { id: b.id, ankiCardId: b.ankiCardId, logId: logB },
    ] })],
  });
});

it.each([false, true])('resumes only unfinished writes and records elapsed fallback once (Again %s)', async again => {
  const { db, a, request, settle, interrupt, studySeconds, events } = await setup();
  delete request.studyTimeSource;
  if (!again) request.completedItems = [request.completedItems[2]!, request.completedItems[1]!];
  interrupt();
  const firstCard = () => db.all('SELECT * FROM fsrs_review_logs WHERE card_state_id = ?1 ORDER BY rowid', [a.id]);
  const before = firstCard();
  expect(before).toHaveLength(again ? 2 : 1);
  const result = settle();
  expect(result).toMatchObject({ totalCompleted: 2, passedCount: 2, studyTimeRecordedSeconds: 12 });
  expect(settle()).toEqual(result);
  expect(studySeconds()).toBe(12);
  expect(firstCard()).toEqual(before);
  expect(events()).toHaveLength(1);
});

it('publishes the settlement receipt before a change listener can redeliver the checkpoint', async () => {
  const { host, request, settle, receipt, events, studySeconds } = await setup();
  request.completedItems = request.completedItems.slice(2);
  delete request.studyTimeSource;
  const observed: ReturnType<typeof receipt>[] = [];
  host.ctx.backendEvents.listen('fsrs://changed', () => {
    observed.push(receipt());
    if (observed.length === 1) settle();
  });
  const result = settle();
  expect(observed).toEqual([result]);
  expect(events()).toHaveLength(1);
  expect(studySeconds()).toBe(12);
});

it.each(['undo', 'later rating'])('rejects a lapse that is no longer current after %s', async change => {
  const { db, fsrs, logA, a, settle, receipt, events } = await setup();
  const operationId = `${logA}:lapse`;
  fsrs.rateWithMasteryBias(a.id, 1, 8000, null, null, {
    operationId, desiredRetention: 0.88, compressInterval: days => days,
  });
  if (change === 'undo') fsrs.undoLastReview(operationId, a.id);
  else fsrs.rate(a.id, 4, 900, null);
  const before = db.all('SELECT * FROM fsrs_review_logs ORDER BY rowid');
  expect(settle).toThrow(expect.objectContaining({ value: expect.objectContaining({ error_type: 'Conflict' }) }));
  expect(db.all('SELECT * FROM fsrs_review_logs ORDER BY rowid')).toEqual(before);
  expect(receipt()).toBeNull();
  expect(events()).toEqual([]);
});

it.each(['undo', 'later rating', 'new score', 'different state', 'different card', 'remove lapse', 'add lapse'])(
  'rejects a conflicting partial settlement without further writes after %s', async change => {
    const { db, a, b, fsrs, request, logA, settle, interrupt, receipt, events, mastery } = await setup();
    const [again, second, final] = request.completedItems;
    if (change === 'add lapse') request.completedItems = [final!, second!];
    interrupt();
    if (change === 'undo') fsrs.undoLastReview(logA, a.id);
    if (change === 'later rating') fsrs.rate(a.id, 4, 900, null);
    if (change === 'new score') final!.rating = 4;
    if (change === 'different state') final!.cardStateId = b.id;
    if (change === 'different card') final!.ankiCardId = b.ankiCardId;
    if (change === 'remove lapse') request.completedItems = [final!, second!];
    if (change === 'add lapse') request.completedItems.unshift(again!);
    const logs = () => db.all('SELECT * FROM fsrs_review_logs ORDER BY rowid');
    const before = logs();
    expect(settle).toThrow(expect.objectContaining({ value: expect.objectContaining({ error_type: 'Conflict' }) }));
    expect(logs()).toEqual(before);
    expect(mastery()).toEqual([{ id: `me_fsrs_${logA}` }]);
    expect(receipt()).toBeNull();
    expect(events()).toEqual([]);
  },
);

it.each([
  { elapsed: 12, tracked: false, credit: 12 },
  { elapsed: 3720, tracked: false, credit: 3720 },
  { elapsed: 3720, tracked: true, credit: 0 },
  { elapsed: 4, tracked: false, credit: 0 },
])('recovers the original time across midnight after a deck receipt failure ($elapsed, tracked=$tracked)', async ({ elapsed, tracked, credit }) => {
  const { db, vfs, reopen, request, settle, receipt, events, logA, logB } = await setup();
  if (!tracked) delete request.studyTimeSource;
  request.totalElapsedSeconds = elapsed;
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date(2026, 9, 14, 23, 59, 55));
  db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE OF config_json ON anki_decks
    WHEN instr(NEW.config_json, '"sprint_session_receipts"') > 0
    BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
  expect(settle).toThrow('receipt failed');
  expect(receipt()).toBeNull();
  expect(events()).toEqual([]);
  const days = credit ? [{ date: '2026-10-14', seconds: credit }] : [];
  const logs = [{ id: logA + ':lapse' }, { id: logA }, { id: logB }];
  const mastery = [{ id: 'me_fsrs_' + logA }, { id: 'me_fsrs_' + logB }];
  const check = (cards: typeof db, local: typeof vfs) => {
    expect(local.all('SELECT date, seconds FROM study_time_daily')).toEqual(days);
    expect(cards.all('SELECT id FROM fsrs_review_logs ORDER BY rowid')).toEqual(logs);
    expect(local.all('SELECT id FROM mastery_events ORDER BY rowid')).toEqual(mastery);
    expect(local.all("SELECT operation_id FROM sprint_operations WHERE kind = 'time'")).toEqual([{ operation_id: 'retry' }]);
  };
  check(db, vfs);
  vi.setSystemTime(new Date(2026, 9, 15, 0, 0, 5));
  const next = await reopen();
  check(next.db, next.vfs);
  const result = settle();
  expect(result).toMatchObject({ totalElapsedSeconds: elapsed, studyTimeRecordedSeconds: credit });
  expect(readSprintSettlement(next.db, 'retry')).toEqual(result);
  expect(settle()).toEqual(result);
  expect(events()).toHaveLength(1);
  check(next.db, next.vfs);
});

it.each(['study_time_daily', 'sprint_operations'])('rolls back time and allows retry after a failed %s write', async table => {
  const { vfs, request, settle, receipt, studySeconds, events } = await setup();
  delete request.studyTimeSource;
  request.totalElapsedSeconds = 7220;
  vfs.exec(`CREATE TEMP TRIGGER fail_time BEFORE INSERT ON ${table}
    BEGIN SELECT RAISE(ABORT, 'time write failed'); END`);
  expect(settle).toThrow('time write failed');
  expect(receipt()).toBeNull();
  expect(events()).toEqual([]);
  expect(studySeconds()).toBe(0);
  expect(vfs.all('SELECT * FROM sprint_operations')).toEqual([]);
  vfs.exec('DROP TRIGGER fail_time');
  expect(settle().studyTimeRecordedSeconds).toBe(7220);
  expect(studySeconds()).toBe(7220);
  expect(events()).toHaveLength(1);
});

it.each(['empty', 'unconfirmed', 'unavailable'])(
  'protects the recorded time across midnight when a retry is %s', async retry => {
    const { db, request, reopen, settle, vfs } = await setup();
    delete request.studyTimeSource;
    request.completedItems = [{ ...request.completedItems[2]!, elapsedMs: 12000 }];
    if (retry === 'unavailable') {
      request.completedItems = [{ ...request.completedItems[0]!, kind: 'mindmap_cloze',
        sprintItemId: 'mindmap:doc:node', alreadyCommittedInline: true, mindmapId: 'doc', nodeId: 'node',
        cardStateId: null, ankiCardId: null }];
      vfs.run(`INSERT INTO mastery_events(id, created_at,source,concept_key,item_id,outcome,signal)
        VALUES ('sprint:retry:mindmap:doc:node:concept:doc', '2026-12-27T15:59:55Z',
          'insight', 'doc', 'mindmap:doc:node', 'rating', 1)`);
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 55));
    ensureDefaultDeck(db, new Date().toISOString());
    db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE OF config_json ON anki_decks
      WHEN instr(NEW.config_json, '"sprint_session_receipts"') > 0
      BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
    expect(settle).toThrow('receipt failed');
    vi.setSystemTime(new Date(2026, 11, 28, 0, 0, 5));
    const next = await reopen();
    const service = new DailySprintService(next.host.ctx);
    const days = [{ date: '2026-12-27', seconds: 12 }];
    const marker = () => next.vfs.pluck("SELECT result_json FROM sprint_operations WHERE kind='time' AND operation_id='retry'");
    const saved = marker();
    expect(JSON.parse(String(saved))).toEqual({ totalElapsedSeconds: 12, studyTimeRecordedSeconds: 12 });
    if (retry === 'unavailable') {
      const storage = next.host.ctx.storage;
      const open = storage.database.bind(storage);
      const spy = vi.spyOn(storage, 'database').mockImplementation(name => {
        if (name === 'vfs') throw Object.assign(new Error('study data unavailable'), { code: 'BUSY' });
        return open(name);
      });
      try { expect(() => service.settleSprintSession(request)).toThrow('study data unavailable'); }
      finally { spy.mockRestore(); }
    } else {
      const completedItems = retry === 'empty' ? [] : [{ ...request.completedItems[0]!,
        alreadyCommittedInline: true, sprintItemId: 'unrated' }];
      expect(() => service.settleSprintSession({ ...request, completedItems })).toThrow(
        expect.objectContaining({ value: expect.objectContaining({ error_type: 'Conflict' }) }));
    }
    expect(readSprintSettlement(next.db, 'retry')).toBeNull();
    expect(next.host.eventsNamed('fsrs://changed')).toEqual([]);
    expect(next.vfs.all('SELECT date, seconds FROM study_time_daily')).toEqual(days);
    const result = settle();
    expect(result).toMatchObject({ totalCompleted: 1, totalElapsedSeconds: 12, studyTimeRecordedSeconds: 12 });
    expect(service.settleSprintSession({ ...request, completedItems: [] })).toEqual(result);
    expect(readSprintSettlement(next.db, 'retry')).toEqual(result);
    expect(marker()).toEqual(saved);
    expect(next.vfs.all('SELECT date, seconds FROM study_time_daily')).toEqual(days);
  },
);

it.each(['empty', 'unconfirmed', 'identical'])(
  'does not publish a zero receipt from an older read transaction on a %s retry', async retry => {
    const { host, db, vfs, request, receipt, settle, studySeconds } = await setup();
    const { baseDir, dataLocalDir } = host.ctx.storage.locations;
    const peer = createStorageService({ baseDir, dataLocalDir });
    const other = await createTestHost({ plugins: [review], provide: { storage: peer } });
    onTestFinished(async () => { await other.dispose(); peer.dispose(); });
    const writer = new DailySprintService(other.ctx);
    const reader = new DailySprintService(host.ctx);
    delete request.studyTimeSource;
    const item = { ...request.completedItems[0]!, kind: 'mindmap_cloze' as const, sprintItemId: 'mindmap:doc:node',
      alreadyCommittedInline: true, mindmapId: 'doc', nodeId: 'node', cardStateId: null, ankiCardId: null };
    request.completedItems = [item];
    ensureDefaultDeck(db, new Date().toISOString());
    const decks = peer.database('mistakes');
    decks.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE OF config_json ON anki_decks
      WHEN instr(NEW.config_json, '"sprint_session_receipts"') > 0
      BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
    const completedItems = retry === 'identical' ? [item] : retry === 'empty' ? []
      : [{ ...item, sprintItemId: 'mindmap:doc:other', nodeId: 'other' }];
    vfs.transaction(() => {
      expect(studySeconds()).toBe(0);
      peer.database('vfs').run(`INSERT INTO mastery_events(id,created_at,source,concept_key,item_id,outcome,signal)
        VALUES ('sprint:retry:mindmap:doc:node:concept:doc', '2026-12-27T15:59:55Z',
          'insight', 'doc', 'mindmap:doc:node', 'rating', 1)`);
      expect(() => writer.settleSprintSession(request)).toThrow('receipt failed');
      expect(peer.database('vfs').pluck('SELECT SUM(seconds) FROM study_time_daily')).toBe(12);
      expect(() => reader.settleSprintSession({ ...request, completedItems }))
        .toThrow('Cannot verify sprint time in an open transaction');
      expect(receipt()).toBeNull();
      expect(vfs.inTransaction).toBe(true);
      expect(studySeconds()).toBe(0);
    }, { behavior: 'deferred' });
    const result = settle();
    expect(result).toMatchObject({ totalElapsedSeconds: 12, studyTimeRecordedSeconds: 12, totalCompleted: 1 });
    expect(vfs.transaction(() => reader.settleSprintSession({ ...request, completedItems: [] }))).toEqual(result);
    expect(receipt()).toEqual(result);
    expect(studySeconds()).toBe(12);
  },
);

it('does not treat session metadata on a time marker as a completed settlement', async () => {
  const { request, settle, receipt, vfs, studySeconds } = await setup();
  delete request.studyTimeSource;
  const marker = { planSessionId: 'retry', totalElapsedSeconds: 12, studyTimeRecordedSeconds: 0 };
  vfs.run("INSERT INTO sprint_operations (operation_id, kind, result_json) VALUES ('retry', 'time', ?1)",
    [JSON.stringify(marker)]);
  const result = settle();
  expect(result).toMatchObject({ ...marker, totalCompleted: 2 });
  expect(receipt()).toEqual(result);
  expect(studySeconds()).toBe(0);
});

it('accepts an initial empty settlement without recording time', async () => {
  const { request, receipt, studySeconds, settle, vfs } = await setup();
  request.completedItems = [];
  delete request.studyTimeSource;
  const result = settle();
  expect(result).toMatchObject({ totalCompleted: 0, unconfirmedCount: 0, studyTimeRecordedSeconds: 0 });
  expect(receipt()).toEqual(result);
  expect(settle()).toEqual(result);
  expect(studySeconds()).toBe(0);
  expect(vfs.all("SELECT * FROM sprint_operations WHERE kind='time'")).toEqual([]);
});

it('replays the winning session if an empty retry races the final receipt', async () => {
  const { host, request, settle, events, studySeconds, receipt } = await setup();
  delete request.studyTimeSource;
  const service = new DailySprintService(host.ctx);
  const read = service.getExamReadiness.bind(service);
  vi.spyOn(service, 'getExamReadiness').mockImplementationOnce(args => {
    expect(settle()).toMatchObject({ totalCompleted: 2, studyTimeRecordedSeconds: 12 });
    return read(args);
  });
  const result = service.settleSprintSession({ ...request, completedItems: [] });
  expect(result).toMatchObject({ totalCompleted: 2, studyTimeRecordedSeconds: 12 });
  expect(receipt()).toEqual(result);
  expect(studySeconds()).toBe(12);
  expect(events()).toHaveLength(1);
});

it('keeps the first time and publishes once when another settlement finishes before the deck write', async () => {
  const { host, vfs, request, settle, receipt, events, studySeconds } = await setup();
  delete request.studyTimeSource;
  vfs.exec("INSERT INTO sprint_operations VALUES ('retry', 'question', '{}'), ('retry', 'review', '{}')");
  await host.invoke('study_time_add', { seconds: 13 });
  const service = new DailySprintService(host.ctx);
  const read = service.getExamReadiness.bind(service);
  vi.spyOn(service, 'getExamReadiness').mockImplementationOnce(args => {
    request.totalElapsedSeconds = 23;
    expect(settle()).toMatchObject({ totalElapsedSeconds: 12, studyTimeRecordedSeconds: 12 });
    return read(args);
  });
  const result = service.settleSprintSession(request);
  expect(result).toEqual(receipt());
  expect(result).toMatchObject({ totalElapsedSeconds: 12, studyTimeRecordedSeconds: 12 });
  expect(vfs.all('SELECT kind FROM sprint_operations ORDER BY kind')).toEqual([{ kind: 'question' }, { kind: 'review' }, { kind: 'time' }]);
  expect(studySeconds()).toBe(25);
  expect(events()).toHaveLength(1);
});

it('defers the counter on an older VFS until the deck accepts the receipt', async () => {
  const { db, vfs, request, settle, receipt, studySeconds } = await setup(true);
  delete request.studyTimeSource;
  db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE OF config_json ON anki_decks
    WHEN instr(NEW.config_json, '"sprint_session_receipts"') > 0
    BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
  expect(settle).toThrow('receipt failed');
  expect(receipt()).toBeNull();
  expect(studySeconds()).toBe(0);
  db.exec('DROP TRIGGER reject_receipt');
  expect(settle().studyTimeRecordedSeconds).toBe(12);
  expect(settle()).toEqual(receipt());
  expect(studySeconds()).toBe(12);
  expect(vfs.pluck("SELECT COUNT(*) FROM sqlite_master WHERE name = 'sprint_operations'")).toBe(0);
});

it('commits legacy time with its receipt even if the caller stops before notification', async () => {
  const { db, vfs, request, settle, receipt, events, reopen } = await setup(true);
  delete request.studyTimeSource;
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 55));
  const commit = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementation((work, options) => {
    const result = commit(work, options);
    if (receipt()?.studyTimeRecordedSeconds === 12) throw new Error('interrupted after commit');
    return result;
  });
  expect(settle).toThrow('interrupted after commit');
  const first = receipt();
  const days = [{ date: '2026-12-27', seconds: 12 }];
  expect(vfs.all('SELECT date, seconds FROM study_time_daily')).toEqual(days);
  expect(db.all('PRAGMA database_list')).not.toContainEqual(expect.objectContaining({ name: 'sprint_vfs' }));
  expect(events()).toEqual([]);
  vi.setSystemTime(new Date(2026, 11, 28, 0, 0, 5));
  request.totalElapsedSeconds = 41;
  for (let i = 0; i < 2; i++) {
    const next = await reopen();
    expect(next.vfs.all('SELECT date, seconds FROM study_time_daily')).toEqual(days);
    expect(settle()).toEqual(first);
    expect(next.vfs.all('SELECT date, seconds FROM study_time_daily')).toEqual(days);
    expect(next.db.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(3);
    expect(next.vfs.pluck('SELECT COUNT(*) FROM mastery_events')).toBe(2);
    expect(events()).toEqual([]);
  }
});

it('rolls back both legacy writes if the counter is altered and releases the attachment', async () => {
  const { db, vfs, request, settle, receipt, events, studySeconds } = await setup(true);
  delete request.studyTimeSource;
  vfs.exec(`CREATE TRIGGER alter_time AFTER INSERT ON study_time_daily
    BEGIN UPDATE study_time_daily SET seconds = 8 WHERE date = NEW.date; END`);
  expect(settle).toThrow('Failed to credit sprint time');
  expect(receipt()).toBeNull();
  expect(studySeconds()).toBe(0);
  expect(events()).toEqual([]);
  expect(db.all('PRAGMA database_list')).not.toContainEqual(expect.objectContaining({ name: 'sprint_vfs' }));
  vfs.exec('DROP TRIGGER alter_time');
  expect(settle().studyTimeRecordedSeconds).toBe(12);
  expect(settle()).toEqual(receipt());
  expect(studySeconds()).toBe(12);
  expect(events()).toHaveLength(1);
});

for (const legacy of [false, true]) {
  it.each(['ignored', 'deleted', 'altered'])(
    `rejects the %s deck write before notifying, then recovers once (legacy VFS ${legacy})`, async fault => {
      const { db, request, settle, receipt, events, studySeconds, reopen } = await setup(legacy);
      delete request.studyTimeSource;
      ensureDefaultDeck(db, new Date().toISOString());
      const tombstone = '2026-10-13T12:00:00Z';
      if (fault === 'deleted') {
        expect(db.run("UPDATE anki_decks SET deleted_at = ?1 WHERE id = 'deck_default'", [tombstone]).changes).toBe(1);
      } else if (fault === 'ignored') {
        db.exec(`CREATE TEMP TRIGGER skip_receipt BEFORE UPDATE OF config_json ON anki_decks
          WHEN instr(NEW.config_json, '"sprint_session_receipts"') > 0 BEGIN SELECT RAISE(IGNORE); END`);
      } else {
        db.exec(`CREATE TEMP TRIGGER alter_receipt AFTER UPDATE OF config_json ON anki_decks
          WHEN json_extract(NEW.config_json, '$.sprint_session_receipts.retry.studyTimeRecordedSeconds') = 12
          BEGIN UPDATE anki_decks SET config_json = json_set(NEW.config_json,
            '$.sprint_session_receipts.retry.studyTimeRecordedSeconds', 123) WHERE id = NEW.id; END`);
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(settle).toThrow('Sprint settlement receipt was not persisted');
        expect(receipt()).toBeNull();
        expect(events()).toEqual([]);
        expect(studySeconds()).toBe(legacy ? 0 : 12);
      }
      const next = await reopen();
      expect(readSprintSettlement(next.db, 'retry')).toBeNull();
      if (fault === 'deleted') {
        expect(next.db.pluck("SELECT deleted_at FROM anki_decks WHERE id = 'deck_default'")).toBe(tombstone);
        // Simulate a separate, explicit restore so that settlement can now succeed.
        next.db.run("UPDATE anki_decks SET deleted_at = NULL WHERE id = 'deck_default'");
      }
      const observed: ReturnType<typeof receipt>[] = [];
      next.host.ctx.backendEvents.listen('fsrs://changed', () => {
        observed.push(readSprintSettlement(next.db, 'retry'));
        if (observed.length === 1) settle();
      });
      const result = settle();
      expect(result.studyTimeRecordedSeconds).toBe(12);
      expect(observed).toEqual([result]);
      expect(settle()).toEqual(result);
      expect(events()).toHaveLength(1);
      expect(next.vfs.pluck('SELECT SUM(seconds) FROM study_time_daily')).toBe(12);
      expect(next.db.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(3);
      expect(next.vfs.pluck('SELECT COUNT(*) FROM mastery_events')).toBe(2);
    },
  );
}

it('does not credit a hidden legacy settlement again after the local marker migration', async () => {
  const { db, request, settle, reopen, events } = await setup(true);
  delete request.studyTimeSource;
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date(2026, 9, 14, 23, 59, 55));
  const first = settle();
  expect(first.studyTimeRecordedSeconds).toBe(12);
  expect(events()).toHaveLength(1);
  const snapshot = db.pluck("SELECT config_json FROM anki_decks WHERE id = 'deck_default'");
  db.run("UPDATE anki_decks SET deleted_at = '2026-10-14T23:59:59Z' WHERE id = 'deck_default'");

  const upgraded = await reopen();
  vi.setSystemTime(new Date(2026, 9, 15, 0, 0, 5));
  upgraded.vfs.exec(readFileSync('resources/app/migrations/vfs/V20261226__sprint_operations.sql', 'utf8'));
  const check = (current: typeof upgraded) => {
    expect(current.vfs.all('SELECT date, seconds FROM study_time_daily')).toEqual([{ date: '2026-10-14', seconds: 12 }]);
    expect(current.vfs.all("SELECT * FROM sprint_operations WHERE kind = 'time'")).toEqual([]);
    expect(current.db.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(3);
    expect(current.vfs.pluck('SELECT COUNT(*) FROM mastery_events')).toBe(2);
    expect(events()).toEqual([]);
  };
  expect(settle).toThrow('not persisted');
  expect(readSprintSettlement(upgraded.db, 'retry')).toBeNull();
  check(upgraded);
  const restored = await reopen();
  expect(restored.db.get("SELECT deleted_at, config_json FROM anki_decks WHERE id = 'deck_default'"))
    .toEqual({ deleted_at: '2026-10-14T23:59:59Z', config_json: snapshot });
  check(restored);
  restored.db.run("UPDATE anki_decks SET deleted_at = NULL WHERE id = 'deck_default'");
  expect(settle()).toEqual(first);
  check(restored);
  const last = await reopen();
  expect(settle()).toEqual(first);
  check(last);
});

it.each(['delete', 'credit', 'elapsed'])('rolls back the daily increment when a trigger changes its marker (%s)', async fault => {
  const { vfs, request, settle, receipt, events, studySeconds, reopen } = await setup();
  delete request.studyTimeSource;
  const field = fault === 'credit' ? 'studyTimeRecordedSeconds' : 'totalElapsedSeconds';
  const change = fault === 'delete' ? 'DELETE FROM sprint_operations'
    : `UPDATE sprint_operations SET result_json = json_set(NEW.result_json, '$.${field}', ${fault === 'credit' ? 8 : 13})`;
  vfs.exec(`CREATE TEMP TRIGGER change_marker AFTER INSERT ON sprint_operations WHEN NEW.kind = 'time'
    BEGIN ${change} WHERE operation_id = NEW.operation_id AND kind = NEW.kind; END`);
  expect(settle).toThrow('Failed to record sprint time');
  expect(studySeconds()).toBe(0);
  expect(receipt()).toBeNull();
  expect(events()).toEqual([]);
  const next = await reopen();
  expect(next.vfs.all('SELECT * FROM sprint_operations')).toEqual([]);
  expect(next.vfs.all('SELECT * FROM study_time_daily')).toEqual([]);
  const result = settle();
  expect(result).toMatchObject({ totalElapsedSeconds: 12, studyTimeRecordedSeconds: 12 });
  expect(settle()).toEqual(result);
  expect(next.vfs.pluck('SELECT SUM(seconds) FROM study_time_daily')).toBe(12);
  expect(events()).toHaveLength(1);
});

it.each(['before', 'during'])('rejects an otherwise valid receipt owned by another session %s settlement', async phase => {
  const { db, host, request, receipt, events, studySeconds, reopen, settle } = await setup();
  delete request.studyTimeSource;
  const service = new DailySprintService(host.ctx);
  const other = service.settleSprintSession({ ...request, planSessionId: 'other', completedItems: [], totalElapsedSeconds: 97 });
  const inject = () => db.run(`UPDATE anki_decks SET config_json = json_set(config_json,
    '$.sprint_session_receipts.retry', json(?1)) WHERE id = 'deck_default'`, [JSON.stringify(other)]);
  if (phase === 'before') inject();
  else {
    const read = service.getExamReadiness.bind(service);
    vi.spyOn(service, 'getExamReadiness').mockImplementationOnce(args => { inject(); return read(args); });
  }
  expect(() => service.settleSprintSession(request)).toThrow('Invalid sprint settlement receipt');
  expect(receipt()).toBeNull();
  expect(studySeconds()).toBe(phase === 'before' ? 0 : 12);
  expect(events()).toEqual([]);
  const next = await reopen();
  expect(settle).toThrow('Invalid sprint settlement receipt');
  expect(next.db.pluck(`SELECT json_extract(config_json, '$.sprint_session_receipts.retry.planSessionId')
    FROM anki_decks WHERE id = 'deck_default'`)).toBe('other');
  expect(next.vfs.pluck('SELECT COALESCE(SUM(seconds), 0) FROM study_time_daily')).toBe(phase === 'before' ? 0 : 12);
  expect(next.db.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(phase === 'before' ? 0 : 3);
  expect(events()).toEqual([]);
});

it('accepts older receipt fields but rejects invalid durations or a missing summary without replaying writes', async () => {
  const { db, request, settle, events, studySeconds } = await setup(true);
  delete request.studyTimeSource;
  const legacy = settle();
  delete legacy.unconfirmedCount;
  delete legacy.firstRatingPassedCount;
  const replace = (value: unknown) => db.run(`UPDATE anki_decks SET config_json = json_set(config_json,
    '$.sprint_session_receipts.retry', json(?1)) WHERE id = 'deck_default'`, [JSON.stringify(value)]);
  request.totalElapsedSeconds = 98;
  replace(legacy);
  expect(settle()).toEqual(legacy);
  const summary = { planSessionId: 'retry', passedCount: legacy.passedCount };
  replace(summary);
  expect(readSprintSettlement(db, 'retry')).toEqual(summary);
  expect(settle).toThrow('Invalid sprint settlement receipt');
  for (const patch of [{ studyTimeRecordedSeconds: 13 }, { totalElapsedSeconds: -1 }, { totalElapsedSeconds: 12.5 }, { byKind: null }]) {
    replace({ ...legacy, ...patch });
    expect(settle).toThrow('Invalid sprint settlement receipt');
  }
  expect(events()).toHaveLength(1);
  expect(studySeconds()).toBe(12);
});
