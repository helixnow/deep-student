import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupAndExportZip, backupTiered, restoreBackup, restoreWithAssets, runBackup } from '@/api/dataGovernance';
import { addTypedEventListener } from '@/events';
import { useViewStore } from '@/stores/viewStore';
import { examSprintClient } from '@/shared/exam-sprint/examSprintClient';
import { checkpointStudyTime } from '@/shared/studyTimeSession';
import {
  __studyTimeTestHooks, createScopedStudyTimeTracker, flushStudyTime, getRealtimePendingStudySeconds, startStudyTracking,
  stopStudyTracking, studyTimeTick, STUDY_TIME_FLUSHED_EVENT,
} from '../studyTimeTracker';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));

const beforeMidnight = new Date(2026, 11, 31, 23, 59, 50).getTime();
const yesterday = '2026-12-31';
const today = '2027-01-01';

function start(reporter = vi.fn().mockResolvedValue(undefined)) {
  startStudyTracking({ reporter });
  __studyTimeTestHooks.reset(beforeMidnight);
  return reporter;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(beforeMidnight);
  invoke.mockReset().mockResolvedValue({ job_id: 'test' });
  notify.mockReset();
  useViewStore.setState({ currentView: 'chat-v2', previousView: null });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

afterEach(async () => {
  stopStudyTracking();
  await flushStudyTime();
  __studyTimeTestHooks.reset();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('study time at backup and sprint boundaries', () => {
  it('keeps fractional seconds and never repeats an acknowledged day in a scoped tracker', async () => {
    const report = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined);
    const clock = createScopedStudyTimeTracker([], report);
    clock.tick(beforeMidnight + 15_500);
    await clock.flush();
    await clock.flush();
    clock.tick(beforeMidnight + 16_000);
    await clock.flush();
    expect(report.mock.calls.map(([day]) => day)).toEqual([
      { date: yesterday, seconds: 10 }, { date: today, seconds: 5 },
      { date: today, seconds: 5 }, { date: today, seconds: 1 },
    ]);
    expect(clock.getRealtimeSeconds(yesterday)).toBe(10);
    expect(clock.getRealtimeSeconds(today)).toBe(6);
  });

  it.each([
    ['data_governance_run_backup', () => runBackup('full', true)],
    ['data_governance_backup_tiered', () => backupTiered()],
    ['data_governance_backup_and_export_zip', () => backupAndExportZip('/tmp/test.zip')],
    ['data_governance_restore_backup', () => restoreBackup('test')],
    ['data_governance_restore_with_assets', () => restoreWithAssets('test')],
  ] as const)('waits for the in-flight local day and trailing seconds before %s', async (command, request) => {
    let commit!: () => void;
    const blocked = new Promise<void>(resolve => { commit = resolve; });
    const report = start(vi.fn().mockReturnValueOnce(blocked).mockResolvedValue(undefined));
    vi.setSystemTime(beforeMidnight + 8_000);
    studyTimeTick();
    const first = flushStudyTime();
    await Promise.resolve();
    expect(getRealtimePendingStudySeconds(yesterday)).toBe(8);
    expect(getRealtimePendingStudySeconds('2026-12-30')).toBe(0);
    vi.setSystemTime(beforeMidnight + 15_000);
    const snapshot = request();
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
    commit();
    await Promise.all([first, snapshot]);
    expect(report.mock.calls.map(([day]) => day)).toEqual([
      { date: yesterday, seconds: 8 }, { date: yesterday, seconds: 2 }, { date: today, seconds: 5 },
    ]);
    expect(invoke.mock.calls.map(([name]) => name)).toEqual([command]);
    expect(getRealtimePendingStudySeconds(today)).toBe(0);
  });

  it('warns about a failed flush without withholding recovery, then retries only unpaid time', async () => {
    const report = start(vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('busy')));
    vi.setSystemTime(beforeMidnight + 15_000);
    await restoreBackup('test');
    expect(invoke).toHaveBeenCalledWith('data_governance_restore_backup', expect.anything());
    expect(notify).toHaveBeenCalledWith('warning', expect.any(String));
    expect([...__studyTimeTestHooks.pending()]).toEqual([[today, 5]]);
    await flushStudyTime();
    expect(report.mock.calls.map(([day]) => day)).toEqual([
      { date: yesterday, seconds: 10 }, { date: today, seconds: 5 }, { date: today, seconds: 5 },
    ]);
  });

  it('preserves a rejected calendar day without blocking or misdating the next day', async () => {
    const report = start(vi.fn().mockRejectedValueOnce({ error_type: 'Validation' }).mockResolvedValue(undefined));
    const emitted: unknown[] = [];
    const dispose = addTypedEventListener(STUDY_TIME_FLUSHED_EVENT, detail => emitted.push(detail));
    try {
      studyTimeTick(beforeMidnight + 15_000);
      await flushStudyTime();
      expect(report).toHaveBeenLastCalledWith({ date: today, seconds: 5 });
      expect([...__studyTimeTestHooks.pending()]).toEqual([[yesterday, 10]]);
      expect(emitted).toEqual([[{ date: today, seconds: 5 }]]);
    } finally {
      dispose();
    }
  });

  it('keeps the last visible interval when pagehide arrives before visibilitychange', async () => {
    const report = start();
    vi.setSystemTime(beforeMidnight + 7_000);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    window.dispatchEvent(new Event('pagehide'));
    vi.setSystemTime(beforeMidnight + 150_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushStudyTime();
    expect(report.mock.calls).toEqual([[{ date: yesterday, seconds: 7 }]]);
  });

  it('joins desktop quit, waits for the active write and never repeats it on pagehide', async () => {
    let acknowledge!: () => void;
    const write = new Promise<void>(done => { acknowledge = done; });
    const report = start(vi.fn().mockReturnValue(write));
    vi.setSystemTime(beforeMidnight + 8_000);
    const chatSave = Promise.resolve();
    const detail = { pending: [chatSave] };
    window.dispatchEvent(new CustomEvent('workbench:before-quit', { detail }));
    expect(detail.pending).toHaveLength(2);
    expect(detail.pending[0]).toBe(chatSave);
    let finished = false;
    const done = Promise.all(detail.pending).then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(report).toHaveBeenCalledWith({ date: yesterday, seconds: 8 });
    acknowledge();
    await done;
    window.dispatchEvent(new Event('pagehide'));
    await flushStudyTime();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('counts silent reading from the first question, excluding loading, background and results', async () => {
    const report = vi.fn().mockResolvedValue(undefined);
    startStudyTracking({ reporter: report });
    document.body.innerHTML = '<section data-testid="unified-daily-sprint-player" data-study-active="false"></section>';
    vi.setSystemTime(beforeMidnight + 6_000);
    const player = document.querySelector('section')!;
    player.dataset.studyActive = 'true';
    await checkpointStudyTime('sprint-open');
    vi.setSystemTime(beforeMidnight + 12_000);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushStudyTime();
    vi.setSystemTime(beforeMidnight + 72_000);
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    vi.setSystemTime(beforeMidnight + 79_000);
    expect(await checkpointStudyTime('sprint')).toBe(true);
    player.dataset.studyActive = 'false';
    vi.setSystemTime(beforeMidnight + 90_000);
    await checkpointStudyTime('snapshot');
    expect(report.mock.calls.map(([day]) => day)).toEqual([
      { date: yesterday, seconds: 4 }, { date: today, seconds: 2 }, { date: today, seconds: 7 },
    ]);
  });

  it('assigns sprint time to the active tracker even during a failed flush, with legacy fallback elsewhere', async () => {
    const request = { planSessionId: 'S', completedItems: [], totalElapsedSeconds: 300 } as never;
    const report = start(vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined));
    document.body.innerHTML = '<section data-testid="unified-daily-sprint-player"></section>';
    vi.setSystemTime(beforeMidnight + 15_000);
    await examSprintClient.settleSprintSession(request);
    expect(invoke.mock.calls[0]![1].args[0].studyTimeSource).toBe('presence');
    expect([...__studyTimeTestHooks.pending()]).toEqual([[yesterday, 10], [today, 5]]);
    await flushStudyTime();
    expect(report.mock.calls.slice(1).map(([day]) => day)).toEqual([
      { date: yesterday, seconds: 10 }, { date: today, seconds: 5 },
    ]);
    document.body.innerHTML = '';
    await examSprintClient.settleSprintSession(request);
    expect(invoke.mock.calls[1]![1].args[0]).not.toHaveProperty('studyTimeSource');
    stopStudyTracking();
    expect(await checkpointStudyTime('sprint')).toBe(false);
  });
});
