import { afterEach, expect, it, vi } from 'vitest';
import type { SemanticAnchor } from '../contracts/interop';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock('../../shared/workbenchHost');
  vi.doUnmock('../../events/app');
  vi.resetModules();
});

async function delayImport(stage: 'workbench' | 'events', fail = false) {
  const started = gate();
  const resume = gate();
  const dispatch = vi.fn();
  const launch = vi.fn();
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  async function pause() {
    started.release();
    await resume.promise;
    if (fail) throw new Error('Import unavailable');
  }
  vi.doMock('../../shared/workbenchHost', async () => {
    if (stage === 'workbench') await pause();
    return { isWorkbenchHostEnabled: () => true, launchWorkbenchApp: launch };
  });
  vi.doMock('../../events/app', async () => {
    if (stage === 'events') await pause();
    return {
      APP_EVENTS: { NAVIGATE_TO_VIEW: 'NAVIGATE_TO_VIEW', NAVIGATE_TO_EXAM_SHEET: 'navigateToExamSheet' },
      dispatchAppEvent: dispatch,
    };
  });
  const { getAppKernel } = await import('../bootstrap');
  const kernel = getAppKernel();
  const windowEvents = vi.spyOn(window, 'dispatchEvent');
  const documentEvents = vi.spyOn(document, 'dispatchEvent');
  return {
    anchors: kernel.anchors,
    started: started.promise,
    async finish() {
      vi.useRealTimers();
      resume.release();
      await vi.dynamicImportSettled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      const events = [...windowEvents.mock.calls, ...documentEvents.mock.calls].map(([event]) => event.type);
      expect(events.filter(name => /^(DSTU_OPEN_NOTE|DSTU_FOCUS_|NAVIGATE_TO_VIEW|navigateToExamSheet|pdf-ref:open|media-ref:open)/.test(name))).toEqual([]);
      await kernel.dispose();
    },
  };
}

const note = { kind: 'note', resourceId: 'note' } as const;
const mindmap = { kind: 'mindmap', resourceId: 'map', nodeId: 'node' } as const;
const browser = { kind: 'custom', resourceId: 'link', namespace: 'browser', locator: 'https://example.org' } as const;

it.each([
  ['workbench', note, false],
  ['workbench', { kind: 'pdf', resourceId: 'doc', page: 2 }, false],
  ['workbench', { kind: 'media', resourceId: 'video', startMs: 1000 }, false],
  ['workbench', browser, false],
  ['workbench', browser, true],
  ['events', mindmap, false],
  ['events', { kind: 'qbank', resourceId: 'bank', questionId: 'q' }, true],
] as const)('suppresses late events after caller cancellation during %s import for %j (failure %s)', async (stage, target, fail) => {
  const host = await delayImport(stage, fail);
  const caller = new AbortController();
  const result = host.anchors.reveal(target as SemanticAnchor, { signal: caller.signal });
  await host.started;
  caller.abort();
  expect(await result).toMatchObject({ ok: false, outcome: 'unhandled' });
  await host.finish();
});

it.each(['timeout', 'dispose'])('stops an in-flight host import on %s', async reason => {
  const host = await delayImport('workbench');
  vi.useFakeTimers();
  const result = host.anchors.reveal(note);
  await host.started;
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(1500);
  else host.anchors.dispose();
  expect(await result).toMatchObject({ ok: false, outcome: 'unhandled' });
  await host.finish();
});

it('lets an independently mounted viewer finish without duplicate navigation after handoff', async () => {
  const host = await delayImport('events');
  const result = host.anchors.reveal(mindmap);
  await host.started;
  const reveal = vi.fn(() => true);
  host.anchors.registerAnchorRevealHandler('mindmap', { canHandle: () => 'exact-mounted', reveal });
  expect(await result).toMatchObject({ ok: true, outcome: 'opened-and-revealed' });
  expect(reveal).toHaveBeenCalledTimes(1);
  await host.finish();
});

it('keeps fallback cold-open alive when an early matching handler declines and unregisters', async () => {
  const started = gate();
  const resume = gate();
  vi.doMock('../../shared/workbenchHost', async () => {
    started.release();
    await resume.promise;
    return { isWorkbenchHostEnabled: () => true, launchWorkbenchApp: vi.fn() };
  });
  const { getAppKernel } = await import('../bootstrap');
  const kernel = getAppKernel();
  const windowEvents = vi.spyOn(window, 'dispatchEvent');
  try {
    const resultPromise = kernel.anchors.reveal(note);
    await started.promise;
    const disposeDeclining = kernel.anchors.registerAnchorRevealHandler('note', {
      canHandle: () => 'exact-mounted',
      reveal: () => {
        disposeDeclining();
        return false;
      },
    });
    // Let the declining handler attempt and fail before releasing the cold-open import.
    await new Promise(resolve => setTimeout(resolve, 40));
    resume.release();
    await vi.dynamicImportSettled();
    // Once fallback opens, a newly mounted viewer should claim and reveal.
    kernel.anchors.registerAnchorRevealHandler('note', {
      canHandle: () => 'exact-focused',
      reveal: () => true,
    });
    expect(await resultPromise).toMatchObject({ ok: true, outcome: 'opened-and-revealed' });
    const opened = windowEvents.mock.calls
      .map(([event]) => event)
      .filter((event): event is CustomEvent<{ noteId?: string }> => event.type === 'DSTU_OPEN_NOTE')
      .map(event => event.detail?.noteId ?? '');
    expect(opened).toEqual(['note']);
  } finally {
    await kernel.dispose();
  }
});
