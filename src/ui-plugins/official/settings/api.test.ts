/**
 * `workbenchMode` (settings api.ts) is the plugin-facing write path of the 学习桌面 switch: before the settings feature
 * loads, calls wait for it; once loaded, they run `persistWorkbenchModeEnabled` itself (persist, broadcast, failures).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_EVENTS, addAppEventListener } from '@/events';

const { invokeMock, notifyMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _payload?: Record<string, unknown>) => null as unknown),
  notifyMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/utils/settingsApi', () => ({
  getSetting: (key: string) => invokeMock('get_setting', { key }),
  saveSetting: (key: string, value: string) => invokeMock('save_setting', { key, value }),
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => notifyMock(...args),
}));

beforeEach(() => {
  vi.resetModules();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(null);
  notifyMock.mockReset();
});

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

const writes = () => invokeMock.mock.calls
  .filter(([command]) => command === 'save_setting')
  .map(([, args]) => args?.value);

describe('settings api: workbenchMode', () => {
  it('holds calls made before the settings feature provides the service and hands them over in order', async () => {
    const { workbenchMode, provideWorkbenchModeService } = await import('./api');
    const seen: boolean[] = [];
    const first = workbenchMode.setEnabled(false);
    const second = workbenchMode.setEnabled(true);
    await Promise.resolve();
    expect(seen).toEqual([]);

    provideWorkbenchModeService({ setEnabled: async (enabled) => { seen.push(enabled); return enabled; } });
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(true);
    expect(seen).toEqual([false, true]);

    await expect(workbenchMode.setEnabled(true)).resolves.toBe(true);
    expect(seen).toEqual([false, true, true]);
  });

  it('delivers pending requests before a new request issued as the provider registers', async () => {
    const { workbenchMode, provideWorkbenchModeService } = await import('./api');
    const seen: boolean[] = [];
    const first = workbenchMode.setEnabled(true);
    provideWorkbenchModeService({ setEnabled: async enabled => { seen.push(enabled); return true; } });
    await Promise.all([first, workbenchMode.setEnabled(false)]);
    expect(seen).toEqual([true, false]);
  });

  describe('through the settings feature', () => {
    let events: boolean[];
    let dispose: () => void;
    beforeEach(async () => {
      await import('@/app/workbench/load');
      events = [];
      dispose = addAppEventListener(APP_EVENTS.WORKBENCH_MODE_CHANGED, (detail) => { events.push(detail.enabled); });
    });
    afterEach(() => dispose());

    it('ignores a pending enable after a newer disable has already committed', async () => {
      const { workbenchMode } = await import('./api');
      const { persistWorkbenchModeEnabled, getCachedWorkbenchModeEnabled } = await import('@/features/settings/components/workbenchMode');
      const { registerWorkbenchHostLoader } = await import('@/shared/workbenchHost');
      const { installWorkbenchHost } = await import('@/app/workbench/host-runtime');
      const { workbenchBus } = await import('@/features/workbench/core/workbenchBus');
      const loading = gate();
      const resume = gate();
      registerWorkbenchHostLoader(async () => {
        loading.release();
        await resume.ready;
        installWorkbenchHost();
      });
      const first = workbenchMode.setEnabled(true);
      await loading.ready;
      try {
        await expect(persistWorkbenchModeEnabled(false)).resolves.toBe(true);
      } finally {
        resume.release();
      }
      await expect(first).resolves.toBe(false);
      expect(writes()).toEqual(['false']);
      expect(events).toEqual([false]);
      expect(getCachedWorkbenchModeEnabled()).toBe(false);
      expect(workbenchBus.isEnabled()).toBe(false);
      expect(notifyMock).not.toHaveBeenCalled();
    });

    it.each(['save_setting', 'browser_close'])('finishes the whole disable before enabling during a slow %s', async slow => {
      const { workbenchMode } = await import('./api');
      const { persistWorkbenchModeEnabled, getCachedWorkbenchModeEnabled } = await import('@/features/settings/components/workbenchMode');
      const { installWorkbenchHost } = await import('@/app/workbench/host-runtime');
      const { workbenchBus } = await import('@/features/workbench/core/workbenchBus');
      installWorkbenchHost();
      workbenchBus.setEnabled(true);
      const entered = gate();
      const resume = gate();
      const disk: unknown[] = [];
      const onSaved = vi.fn();
      invokeMock.mockImplementation(async (cmd, args) => {
        if (cmd === slow && args?.value !== 'true') {
          entered.release();
          await resume.ready;
        }
        if (cmd === 'save_setting') disk.push(args?.value);
      });
      const off = persistWorkbenchModeEnabled(false, onSaved);
      await entered.ready;
      const on = workbenchMode.setEnabled(true);
      try {
        await vi.dynamicImportSettled();
        expect(writes()).toEqual(['false']);
        expect(events).toEqual([]);
      } finally {
        resume.release();
      }
      await expect(Promise.all([off, on])).resolves.toEqual([true, true]);
      expect(disk).toEqual(['false', 'true']);
      expect(onSaved).toHaveBeenCalledOnce();
      expect(events).toEqual([false, true]);
      expect(getCachedWorkbenchModeEnabled()).toBe(true);
      expect(workbenchBus.isEnabled()).toBe(true);
    });

    it('pairs duplicate callers with the same write before closing the browser', async () => {
      const { workbenchMode } = await import('./api');
      const { persistWorkbenchModeEnabled } = await import('@/features/settings/components/workbenchMode');
      const order: string[] = [];
      invokeMock.mockImplementation(async cmd => { order.push(cmd); });
      const first = workbenchMode.setEnabled(false);
      const second = persistWorkbenchModeEnabled(false, () => { order.push('saved'); });
      await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
      expect(order).toEqual(['save_setting', 'saved', 'browser_close']);
      expect(events).toEqual([false]);
    });

    it('discards an obsolete close approval and does not enable a detached host', async () => {
      const { workbenchMode } = await import('./api');
      const { persistWorkbenchModeEnabled } = await import('@/features/settings/components/workbenchMode');
      const { installWorkbenchHost, uninstallWorkbenchHost } = await import('@/app/workbench/host-runtime');
      const transactions = await import('@/features/workbench/core/deactivationTransaction');
      const entered = gate();
      const resume = gate();
      const check = vi.spyOn(transactions, 'runWorkbenchDeactivationTransaction').mockImplementationOnce(async () => {
        entered.release();
        await resume.ready;
        return { ok: true };
      });
      installWorkbenchHost();
      try {
        const off = workbenchMode.setEnabled(false);
        await entered.ready;
        const on = persistWorkbenchModeEnabled(true);
        await vi.dynamicImportSettled();
        uninstallWorkbenchHost();
        resume.release();
        await expect(Promise.all([off, on])).resolves.toEqual([false, false]);
        expect(writes()).toEqual([]);
        expect(events).toEqual([]);
      } finally {
        resume.release();
        check.mockRestore();
      }
    });

    it('shares one cancelled close check between callers and recovers after a rejected write', async () => {
      const { workbenchMode } = await import('./api');
      const { persistWorkbenchModeEnabled } = await import('@/features/settings/components/workbenchMode');
      const transactions = await import('@/features/workbench/core/deactivationTransaction');
      const check = vi.spyOn(transactions, 'runWorkbenchDeactivationTransaction').mockResolvedValue({ ok: false });
      try {
        await expect(Promise.all([persistWorkbenchModeEnabled(false), workbenchMode.setEnabled(false)]))
          .resolves.toEqual([false, false]);
        expect(check).toHaveBeenCalledOnce();
        expect(writes()).toEqual([]);
        expect(events).toEqual([]);
      } finally {
        check.mockRestore();
      }
      invokeMock.mockRejectedValueOnce(new Error('disk full'));
      await expect(workbenchMode.setEnabled(true)).resolves.toBe(false);
      await expect(persistWorkbenchModeEnabled(true)).resolves.toBe(true);
      expect(events).toEqual([true]);
    });

    it('keeps a saved change paired with its broadcast even if the caller has gone away', async () => {
      const { workbenchMode } = await import('./api');
      const { persistWorkbenchModeEnabled } = await import('@/features/settings/components/workbenchMode');
      const { workbenchBus } = await import('@/features/workbench/core/workbenchBus');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(persistWorkbenchModeEnabled(true, () => { throw new Error('disposed observer'); })).resolves.toBe(true);
        expect(workbenchBus.isEnabled()).toBe(true);
        await expect(workbenchMode.setEnabled(false)).resolves.toBe(true);
        expect(workbenchBus.isEnabled()).toBe(false);
        expect(writes()).toEqual(['true', 'false']);
        expect(events).toEqual([true, false]);
      } finally {
        warn.mockRestore();
      }
    });

    it('persists the switch and broadcasts workbench:mode-changed, like persistWorkbenchModeEnabled', async () => {
      const { workbenchMode } = await import('./api');
      const pending = workbenchMode.setEnabled(true);
      const { WORKBENCH_MODE_SETTING_KEY, getCachedWorkbenchModeEnabled } = await import('@/features/settings/components/workbenchMode');

      await expect(pending).resolves.toBe(true);
      expect(invokeMock).toHaveBeenCalledWith('save_setting', { key: WORKBENCH_MODE_SETTING_KEY, value: 'true' });
      expect(getCachedWorkbenchModeEnabled()).toBe(true);
      expect(events).toEqual([true]);
    });

    it('resolves false, tells the user and broadcasts nothing when saving fails', async () => {
      const { WORKBENCH_MODE_SETTING_KEY } = await import('@/features/settings/components/workbenchMode');
      const { workbenchMode } = await import('./api');
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'save_setting') throw new Error('disk full');
        return null;
      });

      await expect(workbenchMode.setEnabled(true)).resolves.toBe(false);
      expect(invokeMock).toHaveBeenCalledWith('save_setting', { key: WORKBENCH_MODE_SETTING_KEY, value: 'true' });
      expect(notifyMock).toHaveBeenCalledWith('error', expect.stringContaining('disk full'));
      expect(events).toEqual([]);
    });
  });
});
