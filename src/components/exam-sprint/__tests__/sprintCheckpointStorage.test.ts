import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSprintCheckpoint, getSprintCheckpointStorageKey, loadSprintCheckpoint, saveSprintCheckpoint,
  type SprintCheckpointInput,
} from '../sprintCheckpointStorage';

const scope = 'checkpoint-test';
const input = {
  plan: { planSessionId: 'one', items: [] },
  queue: [{}, {}], cursor: 1, completedRecords: [{}], elapsedSeconds: 12,
} as SprintCheckpointInput;

afterEach(() => {
  vi.restoreAllMocks();
  clearSprintCheckpoint(scope);
});

describe('checkpoint write results', () => {
  it('reports quota failure, undo removal failure and successful recovery', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new DOMException('', 'QuotaExceededError'); });
    expect(saveSprintCheckpoint(scope, input)).toEqual({ ok: false, reason: 'quota', mayHaveEditableCopy: false });
    expect(saveSprintCheckpoint(scope, input)).toEqual({ ok: true });
    vi.spyOn(localStorage, 'removeItem').mockImplementationOnce(() => { throw new Error('denied'); });
    expect(saveSprintCheckpoint(scope, { ...input, completedRecords: [] })).toEqual({ ok: false, reason: 'storage-unavailable', mayHaveEditableCopy: true });
    expect(clearSprintCheckpoint(scope, 'other')).toEqual({ ok: true });
    expect(loadSprintCheckpoint(scope)?.planSessionId).toBe('one');
    expect(clearSprintCheckpoint(scope, 'one')).toEqual({ ok: true });
    expect(loadSprintCheckpoint(scope)).toBeNull();
  });

  it('blocks dispatch and never schedules replay if the editable copy survives', () => {
    saveSprintCheckpoint(scope, input);
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(saveSprintCheckpoint(scope, { ...input, settlementPending: true, cursor: 2, completedRecords: [{}, {}] as never[] }))
      .toEqual({ ok: false, reason: 'storage-unavailable', mayHaveEditableCopy: true });
    expect(clearSprintCheckpoint(scope, 'one').ok).toBe(false);
    expect(localStorage.getItem(getSprintCheckpointStorageKey(scope))).toBeTruthy();
    expect(loadSprintCheckpoint(scope)).toMatchObject({ cursor: 1, settlementPending: false });
  });

  it.each([true, false])('keeps only a safe volatile marker on quota failure (prior copy %s)', async (prior) => {
    if (prior) saveSprintCheckpoint(scope, input);
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('', 'QuotaExceededError'); });
    expect(saveSprintCheckpoint(scope, { ...input, settlementPending: true }))
      .toEqual({ ok: false, reason: 'quota', mayHaveEditableCopy: false });
    expect(loadSprintCheckpoint(scope)?.settlementPending).toBe(true);
    vi.resetModules();
    const fresh = await import('../sprintCheckpointStorage');
    expect(fresh.loadSprintCheckpoint(scope)).toBeNull();
  });

  it('treats a denied read as unknown even if no editable copy was previously seen', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(localStorage, 'getItem').mockImplementationOnce(() => { throw new Error('blocked'); });
    expect(saveSprintCheckpoint(scope, { ...input, settlementPending: true }))
      .toMatchObject({ ok: false, mayHaveEditableCopy: true });
    expect(loadSprintCheckpoint(scope)).toBeNull();
  });
});

it('cold-starts and launches a host plan with a throwing storage getter', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('Denied', 'SecurityError'); },
  });
  try {
    vi.resetModules();
    const launcher = await import('../sprintLauncherStore');
    const bridge = await import('../sprintBridge');
    const { startTodayReview } = await import('../useSprintPreview');
    const { setCtInvokeHandlers } = await import('../../../../tests/ct/mocks/tauri-core-mock');
    expect(launcher.readStoredActiveStudySpaceId()).toBeNull();
    expect(bridge.collectClientMindmapSignals()).toEqual([]);
    bridge.recordMindmapClozeSprintOutcome('map', 'node', 1, 3);
    expect(saveSprintCheckpoint(scope, { ...input, settlementPending: true }))
      .toMatchObject({ ok: false, mayHaveEditableCopy: true });
    const requests: unknown[] = [];
    setCtInvokeHandlers({ 'plugin:host|call': async (_cmd, payload) => {
      if (payload?.method !== 'getExamReadiness') return null;
      requests.push((payload.args as unknown[])[0]);
      return { ...bridge.createEmptyExamReadiness('runtime'), selectedSprintCount: 1 };
    } });
    const unsubscribe = launcher.subscribeSprintLauncher(() => {});
    try {
      window.dispatchEvent(new CustomEvent('study-space:changed', { detail: { spaceId: 'runtime' } }));
      expect(await startTodayReview(vi.fn())).toMatchObject({ kind: 'start-active-sprint' });
      expect(requests).toContainEqual(expect.objectContaining({ spaceId: 'runtime', clientMindmapSignals: null }));
      expect(launcher.getSprintLauncherSnapshot().launchOptions?.spaceId).toBe('runtime');
    } finally {
      unsubscribe();
    }
  } finally {
    Object.defineProperty(globalThis, 'localStorage', descriptor);
  }
});
