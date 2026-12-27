import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
let listeners: MockInstance<typeof window.addEventListener>;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  invoke.mockReset();
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  listeners = vi.spyOn(window, 'addEventListener');
});
afterEach(() => {
  for (const [name, listener] of listeners.mock.calls) {
    if (name === 'workbench:before-quit') window.removeEventListener(name, listener);
  }
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function requestQuit(pending: Promise<void> | null = null) {
  const detail = { pending };
  window.dispatchEvent(new CustomEvent('workbench:before-quit', { detail }));
  expect(detail.pending).toBeInstanceOf(Promise);
  return detail.pending!;
}

it('quit before the debounce expires persists the latest layout and awaits the Host reply', async () => {
  const snapshot = await import('../snapshot');
  let finish!: () => void;
  invoke.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
  snapshot.registerDockPinnedProvider(() => ['latest']);
  snapshot.saveSnapshot();
  await vi.advanceTimersByTimeAsync(100);
  expect(invoke).not.toHaveBeenCalled();
  const quitting = requestQuit();
  let finished = false;
  void quitting.then(() => { finished = true; });
  expect(JSON.parse(invoke.mock.calls[0][1].value).dockPinned).toEqual(['latest']);
  await Promise.resolve();
  expect(finished).toBe(false);
  finish();
  await quitting;
  // pagehide / duplicate quit does not send another save after Host shutdown.
  await snapshot.flushSnapshot();
  await requestQuit();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(invoke).toHaveBeenCalledTimes(1);
  // A cancelled close must not disable future saves.
  invoke.mockResolvedValue(undefined);
  snapshot.registerDockPinnedProvider(() => ['after-cancel']);
  snapshot.saveSnapshot();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('quit waits for an in-flight older write, then commits the latest pending metadata', async () => {
  const snapshot = await import('../snapshot');
  const completions: Array<() => void> = [];
  invoke.mockImplementation(() => new Promise<void>((resolve) => completions.push(resolve)));
  snapshot.registerDockPinnedProvider(() => ['old']);
  snapshot.saveSnapshot();
  await vi.advanceTimersByTimeAsync(2_000);
  snapshot.registerDockPinnedProvider(() => ['new']);
  snapshot.saveSnapshot('meta');
  const quitting = requestQuit();
  expect(invoke).toHaveBeenCalledTimes(1);
  completions[0]();
  await vi.advanceTimersByTimeAsync(0);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(JSON.parse(invoke.mock.calls[1][1].value).dockPinned).toEqual(['new']);
  completions[1]();
  await quitting;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('an imported but idle workbench does not replace a previously saved layout', async () => {
  await import('../snapshot');
  await requestQuit();
  expect(invoke).not.toHaveBeenCalled();
});

async function hasSettled(promise: Promise<unknown>) {
  const settled = vi.fn();
  void promise.then(settled, settled);
  await vi.advanceTimersByTimeAsync(0);
  return settled.mock.calls.length > 0;
}

it('preserves an earlier standalone quit promise even when the workbench is idle', async () => {
  await import('../snapshot');
  const earlier = Promise.withResolvers<void>();
  const quitting = requestQuit(earlier.promise);
  const premature = await hasSettled(quitting);
  earlier.resolve();
  await quitting;
  expect(premature).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
});

it.each([true, false])('waits for a global write without a second capture (paused=%s)', async (paused) => {
  const snapshot = await import('../snapshot');
  const host = Promise.withResolvers<void>();
  invoke.mockReturnValue(host.promise);
  const writing = snapshot.flushSnapshot();
  const capture = vi.fn(() => ['uncommitted']);
  snapshot.registerDockPinnedProvider(capture);
  if (paused) {
    snapshot.saveSnapshot('meta');
    snapshot.setSnapshotPersistencePaused(true);
    snapshot.saveSnapshot();
  }
  const quitting = requestQuit();
  const retry = requestQuit();
  const premature = await hasSettled(Promise.race([quitting, retry]));
  host.resolve();
  await Promise.all([writing, quitting, retry]);
  await vi.advanceTimersByTimeAsync(snapshot.SNAPSHOT_META_SAVE_DEBOUNCE_MS);
  expect(premature).toBe(false);
  expect(capture).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('waits for the outgoing space write alongside earlier quit tasks, without saving the target', async () => {
  const snapshot = await import('../snapshot');
  const spaces = await import('../spaceSnapshots');
  const host = Promise.withResolvers<void>();
  const earlier = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let saved: string | undefined;
  invoke.mockImplementation(async (command, { key, value }) => {
    if (command === 'get_setting') return null;
    if (key === spaces.WORKBENCH_SPACE_SNAPSHOTS_KEY) {
      entered.resolve();
      await host.promise;
      saved = value;
    }
  });
  (await spaces.bootInitialSpaceWorkbench('A')).complete();
  const capture = vi.fn(() => ['notes']);
  snapshot.registerDockPinnedProvider(capture);
  snapshot.saveSnapshot();
  const switching = spaces.handleStudySpaceChanged({
    spaceId: 'B', rootFolderId: 'root-b', defaultDeckId: null, targetRetention: 0.9,
    memoryScope: 'space_and_global', workbenchLayoutPreset: 'freeform_desktop',
  });
  await entered.promise;
  const pending = [earlier.promise];
  const detail = { pending };
  window.dispatchEvent(new CustomEvent('workbench:before-quit', { detail }));
  const quitting = Promise.all(detail.pending);
  earlier.resolve();
  const premature = await hasSettled(quitting);
  const beforeReply = saved;
  host.resolve();
  await quitting;
  const onQuit = saved;
  await switching;
  snapshot.cancelPendingSnapshotSave();
  expect(detail.pending).toBe(pending);
  expect(detail.pending).toContain(earlier.promise);
  expect(premature).toBe(false);
  expect(beforeReply).toBeUndefined();
  const envelope = JSON.parse(onQuit!);
  expect(envelope).toMatchObject({
    activeSpaceKey: 'B', entries: { A: { snapshot: { dockPinned: ['notes'] } } },
  });
  expect(Object.keys(envelope.entries)).toEqual(['A']);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls.filter(([command]) => command === 'save_setting')).toHaveLength(1);
});

it('tracks only writes queued by each quit, including a failed write behind a read', async () => {
  const snapshot = await import('../snapshot');
  const spaces = await import('../spaceSnapshots');
  const read = Promise.withResolvers<null>();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  invoke.mockClear().mockImplementationOnce(() => read.promise)
    .mockResolvedValueOnce(null)
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  const reading = spaces.loadSpaceSnapshotsEnvelope();
  const idle = await hasSettled(requestQuit());
  const entry = { snapshot: snapshot.buildSnapshot(), activeStagePreset: 'freeform-desktop' as const };
  const a = spaces.saveSpaceWorkbenchEntry({ ...entry, spaceKey: 'A' });
  const quitting = requestQuit();
  const b = spaces.saveSpaceWorkbenchEntry({ ...entry, spaceKey: 'B' });
  const retry = requestQuit();
  const beforeRead = await hasSettled(quitting);
  read.resolve(null);
  await reading;
  const beforeReply = await hasSettled(quitting);
  const failure = new Error('Host write failed');
  first.reject(failure);
  await a;
  const afterFailure = await hasSettled(quitting);
  const beforeSecondReply = await hasSettled(retry);
  second.resolve();
  await Promise.all([b, quitting, retry]);
  expect({ idle, beforeRead, beforeReply, afterFailure, beforeSecondReply }).toEqual({
    idle: true, beforeRead: false, beforeReply: false, afterFailure: true, beforeSecondReply: false,
  });
  expect(warn).toHaveBeenCalledWith('[workbench] space snapshots write failed:', failure);
  expect(invoke.mock.calls.map(([command]) => command)).toEqual([
    'get_setting', 'get_setting', 'save_setting', 'save_setting',
  ]);
});
