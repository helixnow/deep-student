import { createElement, StrictMode, type PropsWithChildren } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isMobileHost, offerSavedPractice, takeSavedPractice, usePracticeViewportHandoff } from '../practiceViewportHandoff';

describe('saved practice during a workbench host change', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('innerWidth', 768); });
  afterEach(() => { vi.runOnlyPendingTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('only hands off to the same bank and host, on the opposite side of the breakpoint, once', () => {
    const origin = isMobileHost();
    vi.stubGlobal('innerWidth', 767);
    offerSavedPractice('bank', 'draft-2', origin, Promise.resolve(true));
    expect(takeSavedPractice('bank')?.id).toBe('draft-2');
    expect(takeSavedPractice('bank')).toBeNull();
  });

  it('discards the old id permanently if a different bank or window mounts first', () => {
    offerSavedPractice('one', 'draft-3', true, Promise.resolve(true));
    expect(takeSavedPractice('two')).toBeNull();
    expect(takeSavedPractice('one')).toBeNull();
  });

  it('keeps the newest transfer on rapid turns and ignores old timers', () => {
    offerSavedPractice('bank', 'old', true, Promise.resolve(true));
    vi.advanceTimersByTime(300);
    vi.stubGlobal('innerWidth', 390);
    offerSavedPractice('bank', 'latest', false, Promise.resolve(true));
    vi.advanceTimersByTime(2300);
    expect(takeSavedPractice('bank')?.id).toBe('latest');
    expect(takeSavedPractice('bank')).toBeNull();
  });

  it('never restores an ordinary manual close, a switch back or a late reopen', () => {
    offerSavedPractice('bank', 'draft-3', false, Promise.resolve(true));
    expect(takeSavedPractice('bank')).toBeNull();
    vi.stubGlobal('innerWidth', 390);
    offerSavedPractice('bank', 'draft-3', false, Promise.resolve(true));
    vi.stubGlobal('innerWidth', 900);
    expect(takeSavedPractice('bank')).toBeNull();
    offerSavedPractice('bank', 'draft-4', true, Promise.resolve(true));
    vi.advanceTimersByTime(3000);
    expect(takeSavedPractice('bank')).toBeNull();
  });

  function mountWaitingHost() {
    const restore = vi.fn();
    offerSavedPractice('bank', 'draft-2', true, Promise.resolve(true));
    const props = { scope: 'bank', active: false, blocked: false };
    const view = renderHook(
      ({ scope, active, blocked }) => usePracticeViewportHandoff(scope, active, blocked, restore),
      {
        initialProps: props,
        wrapper: ({ children }: PropsWithChildren) => createElement(StrictMode, null, children),
      },
    );
    return { ...view, props, restore };
  }

  it('waits for the initially inactive host and resumes exactly once, including under Strict Mode', () => {
    const { rerender, props, restore } = mountWaitingHost();
    rerender(props);
    expect(restore).not.toHaveBeenCalled();
    rerender({ ...props, active: true });
    expect(restore).toHaveBeenCalledWith(expect.objectContaining({ id: 'draft-2' }));
    rerender(props);
    rerender({ ...props, active: true });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(takeSavedPractice('bank')).toBeNull();
  });

  it.each(['manual input', 'blocked', 'resource switch', 'timeout'])(
    'never resumes after %s while awaiting activation',
    (reason) => {
      const { result, rerender, props, restore } = mountWaitingHost();
      if (reason === 'manual input') act(() => result.current());
      if (reason === 'blocked') rerender({ ...props, blocked: true });
      if (reason === 'resource switch') rerender({ ...props, scope: 'other' });
      if (reason === 'timeout') vi.advanceTimersByTime(2600);
      rerender({ ...props, active: true });
      expect(restore).not.toHaveBeenCalled();
      expect(takeSavedPractice('bank')).toBeNull();
    },
  );

  it('cancels the waiting offer when the host closes before activation', async () => {
    const { unmount } = mountWaitingHost();
    unmount();
    await Promise.resolve();
    vi.runAllTicks();
    expect(takeSavedPractice('bank')).toBeNull();
  });

  it('cannot take or discard a later offer even when its scope is identical', () => {
    const { props, rerender, restore } = mountWaitingHost();
    offerSavedPractice('bank', 'latest', true, Promise.resolve(true));
    rerender({ ...props, active: true });
    expect(restore).not.toHaveBeenCalled();
    expect(takeSavedPractice('bank')?.id).toBe('latest');
  });

  it('ignores a background mount for a different resource', () => {
    const { props, rerender, restore } = mountWaitingHost();
    const background = vi.fn();
    renderHook(() => usePracticeViewportHandoff('other', false, false, background));
    rerender({ ...props, active: true });
    expect(background).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledTimes(1);
  });
});
