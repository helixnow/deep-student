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
    expect(saveSprintCheckpoint(scope, input)).toEqual({ ok: false, reason: 'quota' });
    expect(saveSprintCheckpoint(scope, input)).toEqual({ ok: true });
    vi.spyOn(localStorage, 'removeItem').mockImplementationOnce(() => { throw new Error('denied'); });
    expect(saveSprintCheckpoint(scope, { ...input, completedRecords: [] })).toEqual({ ok: false, reason: 'storage-unavailable' });
    expect(clearSprintCheckpoint(scope, 'other')).toEqual({ ok: true });
    expect(loadSprintCheckpoint(scope)?.planSessionId).toBe('one');
    expect(clearSprintCheckpoint(scope, 'one')).toEqual({ ok: true });
    expect(loadSprintCheckpoint(scope)).toBeNull();
  });

  it('never exposes the editable queue if neither marking nor removing it works', () => {
    saveSprintCheckpoint(scope, input);
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(saveSprintCheckpoint(scope, { ...input, settlementPending: true, cursor: 2, completedRecords: [{}, {}] as never[] }))
      .toEqual({ ok: false, reason: 'storage-unavailable' });
    expect(clearSprintCheckpoint(scope, 'one').ok).toBe(false);
    expect(localStorage.getItem(getSprintCheckpointStorageKey(scope))).toBeTruthy();
    expect(loadSprintCheckpoint(scope)).toMatchObject({ cursor: 2, settlementPending: true });
  });
});
