import { act, renderHook } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineUiPlugin, UiKernel, type UiResourcesHandle } from '../kernel';
import { UiKernelProvider, useResource } from '../react';

const uri = 'ds-resource://study.summary/today';
const other = 'ds-resource://study.summary/' + encodeURIComponent('本周 #1');
let kernel: UiKernel;
let resources: UiResourcesHandle;

beforeEach(() => {
  kernel = new UiKernel();
  resources = kernel.ui().resources;
});
afterEach(async () => {
  await act(() => kernel.dispose());
});

function mount() {
  return renderHook((key: string) => useResource<number>(key), {
    initialProps: uri,
    wrapper: ({ children }: { children: ReactNode }) => (
      <StrictMode><UiKernelProvider kernel={kernel}>{children}</UiKernelProvider></StrictMode>
    ),
  });
}

async function plugin(id: string) {
  let handle!: UiResourcesHandle;
  await kernel.install(defineUiPlugin({ meta: { id }, apply(ctx) { handle = ctx.ui.resources; } }));
  return handle;
}

describe('URI resource subscriptions', () => {
  it('shares a request across mounts, separates ids and drops the last reference', async () => {
    const load = vi.fn((id: string, _signal: AbortSignal) => id.length);
    resources.provide('study.summary', load);
    const a = mount();
    const b = mount();
    await act(async () => {});
    expect(load).toHaveBeenCalledTimes(1);
    expect(a.result.current).toEqual({ status: 'ready', value: 5 });
    expect(a.result.current).toBe(b.result.current);
    const first = load.mock.calls[0][1];
    a.rerender(other);
    expect(a.result.current).toEqual({ status: 'loading', value: undefined });
    await act(async () => {});
    expect(load.mock.calls[1][0]).toBe('本周 #1');
    expect(first.aborted).toBe(false);
    b.unmount();
    expect(first.aborted).toBe(true);
    a.unmount();
    expect(load.mock.calls[1][1].aborted).toBe(true);
    resources.refresh(uri);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('retains a falsy success through pending, rejected and throwing refreshes, then recovers', async () => {
    const failure = new Error('offline');
    const load = vi.fn<() => number | Promise<number>>()
      .mockReturnValueOnce(0)
      .mockRejectedValueOnce(failure)
      .mockImplementationOnce(() => { throw failure; })
      .mockReturnValueOnce(7);
    resources.provide('study.summary', load);
    const { result } = mount();
    await act(async () => {});
    for (let i = 0; i < 2; i++) {
      act(() => resources.refresh(uri));
      expect(result.current).toEqual({ status: 'loading', value: 0 });
      await act(async () => {});
      expect(result.current).toEqual({ status: 'error', value: 0, error: failure });
    }
    await act(async () => resources.refresh(uri));
    expect(result.current).toEqual({ status: 'ready', value: 7 });
  });

  it('ignores a superseded success and error even when the provider ignores abort', async () => {
    const requests: { resolve(n: number): void; reject(e: Error): void; signal: AbortSignal }[] = [];
    resources.provide('study.summary', (_, signal) =>
      new Promise<number>((resolve, reject) => requests.push({ resolve, reject, signal })));
    const { result } = mount();
    await act(async () => {});
    await act(async () => resources.refresh(uri));
    await act(async () => resources.refresh(uri));
    expect(requests.map((r) => r.signal.aborted)).toEqual([true, true, false]);
    await act(async () => requests[2].resolve(12));
    await act(async () => {
      requests[0].resolve(1);
      requests[1].reject(new Error('stale'));
    });
    expect(result.current).toEqual({ status: 'ready', value: 12 });
  });

  it('waits for a provider, rejects conflicts and clears data at ownership changes', async () => {
    const { result } = mount();
    expect(result.current.status).toBe('unavailable');
    const owner = await plugin('study.summary');
    expect(() => owner.provide('other.summary', () => 4)).toThrow(/plugin id/);
    let revoke!: () => void;
    await act(async () => { revoke = owner.provide('study.summary', () => 3); });
    expect(result.current.value).toBe(3);
    expect(() => resources.provide('study.summary', () => 8)).toThrow(/already registered/);
    await act(async () => { await kernel.unload('study.summary'); });
    expect(result.current).toEqual({ status: 'unavailable', value: undefined });
    expect(() => owner.refresh(uri)).toThrow(/unloaded/);
    await act(async () => { resources.provide('study.summary', () => { throw new Error('first read'); }); });
    revoke();
    expect(result.current).toMatchObject({ status: 'error', value: undefined });
  });

  it.each(['abort', 'subscriber'])('invalidates every id before reentrant provider registration during %s', async (source) => {
    const service = kernel.resources;
    const signals: AbortSignal[] = [];
    const unrelated = 'ds-resource://study.totals/today';
    resources.provide('study.totals', () => 4);
    const unpin = resources.pin(unrelated, new AbortController().signal);
    const replace = vi.fn(() => {
      const sibling = service.snapshot(other);
      resources.provide('study.summary', () => { throw new Error('offline'); });
      return sibling;
    });
    const revoke = resources.provide('study.summary', (id, signal) => {
      signals.push(signal);
      if (source === 'abort' && id === 'today') signal.addEventListener('abort', replace, { once: true });
      return id;
    });
    const stop = service.subscribe(uri, () => {
      if (source === 'subscriber' && service.snapshot(uri).status === 'unavailable') replace();
    });
    const release = resources.pin(other, new AbortController().signal);
    await act(async () => {});
    expect(service.snapshot(uri)).toEqual({ status: 'ready', value: 'today' });
    expect(service.snapshot(other)).toEqual({ status: 'ready', value: '本周 #1' });
    revoke();
    expect(replace).toHaveReturnedWith({ status: 'unavailable', value: undefined });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(service.snapshot(other)).toEqual({ status: 'loading', value: undefined });
    await act(async () => {});
    expect(service.snapshot(other)).toMatchObject({ status: 'error', value: undefined });
    expect(service.snapshot(unrelated)).toEqual({ status: 'ready', value: 4 });
    unpin();
    stop();
    release();
  });

  it('releases pins independently on tab close, manual release, consumer unload and window shutdown', async () => {
    const consumer = await plugin('study.reader');
    const tab = new AbortController();
    const load = vi.fn((_id: string, _signal: AbortSignal) => 5);
    resources.provide('study.summary', load);
    consumer.pin(uri, tab.signal);
    const off = consumer.pin(uri, new AbortController().signal);
    const view = mount();
    await act(async () => {});
    view.unmount();
    tab.abort();
    const resumed = mount();
    expect(resumed.result.current.value).toBe(5);
    expect(load).toHaveBeenCalledTimes(1);
    resumed.unmount();
    expect(load.mock.calls[0][1].aborted).toBe(false);
    off();
    off();
    expect(load.mock.calls[0][1].aborted).toBe(true);

    consumer.pin(uri, tab.signal);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    const open = new AbortController();
    consumer.pin(uri, open.signal);
    await Promise.resolve();
    await kernel.unload('study.reader');
    expect(load.mock.calls[1][1].aborted).toBe(true);
    expect(() => consumer.pin(uri, open.signal)).toThrow(/unloaded/);

    resources.pin(uri, open.signal);
    await Promise.resolve();
    const shutdown = kernel.dispose();
    expect(load.mock.calls[2][1].aborted).toBe(true);
    await shutdown;
    expect(() => resources.provide('study.summary', load)).toThrow(/closed/);
  });

  it('cannot republish a closed tab’s pending result into a new tab or another window', async () => {
    let finish!: (n: number) => void;
    const tab = new AbortController();
    const second = new UiKernel();
    resources.provide('study.summary', () => new Promise<number>((resolve) => { finish = resolve; }));
    resources.pin(uri, tab.signal);
    await Promise.resolve();
    const late = finish;
    tab.abort();
    const view = mount();
    await act(async () => late(1));
    expect(view.result.current).toEqual({ status: 'loading', value: undefined });
    await act(async () => finish(2));
    expect(view.result.current.value).toBe(2);
    second.ui().resources.provide('study.summary', () => 11);
    second.ui().resources.pin(uri, new AbortController().signal);
    await act(async () => {});
    expect(second.resources.snapshot(uri).value).toBe(11);
    await second.dispose();
    expect(view.result.current.value).toBe(2);
    await act(() => kernel.dispose());
    expect(view.result.current.status).toBe('unavailable');
  });

  it('handles cancellation during refresh and isolates a failing listener', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const listener = vi.fn();
    const stop = kernel.resources.subscribe(uri, listener);
    const failure = new Error('subscriber');
    const remove = kernel.resources.subscribe(uri, () => { throw failure; });
    const load = vi.fn((_id: string, signal: AbortSignal) => {
      signal.addEventListener('abort', () => { remove(); stop(); }, { once: true });
      return 5;
    });
    const revoke = kernel.resources.provide('study.summary', load);
    await Promise.resolve();
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(expect.any(String), failure);
    error.mockRestore();
    resources.refresh(uri);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    revoke();
    kernel.resources.provide('study.summary', () => 9);
    revoke();
    const view = mount();
    await act(async () => {});
    expect(view.result.current.value).toBe(9);
  });

  it('rejects noncanonical or malformed ids before dispatch', async () => {
    const load = vi.fn(() => 1);
    const tab = new AbortController();
    resources.provide('study.summary', load);
    expect(() => resources.provide('bad:protocol', load)).toThrow();
    expect(() => resources.pin(uri, {} as AbortSignal)).toThrow(/AbortSignal/);
    for (const key of [
      'https://study.summary/today', 'ds-resource://user@study.summary/today', 'ds-resource://study.summary/',
      ...['..', 'a/b', 'a%2Fb', 'a%5Cb', 'a%00', 'a?x', 'a#x', '%61', '%FF'].map((id) => 'ds-resource://study.summary/' + id),
    ]) {
      expect(() => resources.pin(key, tab.signal)).toThrow();
    }
    await Promise.resolve();
    expect(load).not.toHaveBeenCalled();
  });
});
