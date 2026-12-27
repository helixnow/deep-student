import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineUiPlugin, UiKernel } from '@/ui-kernel/kernel';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { createAppUiKernel } from '../createAppUiKernel';
import { provideAppUiKernel, whenAppUiKernel } from '@/ui-kernel/app-kernel';

const install = vi.hoisted(() => vi.fn<(kernel: UiKernel) => Promise<void>>());
vi.mock('@/ui-plugins/official/install', () => ({ installOfficialUiPlugins: install }));
vi.mock('@/app/pluginWorkshop', () => ({}));
vi.mock('@/features/plugin-manager/production', () => ({}));
vi.mock('@/features/chat/registry/blockRegistry', () => ({ blockRegistry: {}, eventRegistry: {}, modeRegistry: {} }));
vi.mock('@/features/workbench/core/appRegistry', () => ({ appRegistry: {} }));
vi.mock('@/command-palette/registry/commandRegistry', () => ({ commandRegistry: {} }));

afterEach(async () => {
  await vi.dynamicImportSettled();
  provideAppUiKernel(undefined);
  install.mockReset();
  vi.restoreAllMocks();
});

describe('main window UI kernel lifetime', () => {
  it('withdraws the disposed kernel from both lookups and delivers the next boot to waiters', async () => {
    const fallback = getAppKernel();
    const first = await createAppUiKernel();
    expect(getAppKernel()).toBe(first);
    const initial = vi.fn();
    const stopInitial = whenAppUiKernel(initial);
    try {
      await vi.waitFor(() => expect(initial).toHaveBeenCalledWith(first));
    } finally {
      stopInitial();
      await first.dispose();
    }
    expect(getAppKernel()).toBe(fallback);
    const late = vi.fn();
    const cancel = whenAppUiKernel(late);
    let second: UiKernel | undefined;
    try {
      expect(late).toHaveBeenCalledTimes(0);
      second = await createAppUiKernel();
      expect(late).toHaveBeenCalledExactlyOnceWith(second);
      expect(getAppKernel()).toBe(second);
    } finally {
      cancel();
      await second?.dispose();
    }
  });

  it('does not let an old disposal withdraw the newer publication', async () => {
    const first = await createAppUiKernel();
    let second: UiKernel | undefined;
    try {
      second = await createAppUiKernel();
      await first.dispose();
      const late = vi.fn();
      whenAppUiKernel(late)();
      expect(late).toHaveBeenCalledExactlyOnceWith(second);
      expect(getAppKernel()).toBe(second);
    } finally {
      await first.dispose();
      await second?.dispose();
    }
  });

  it('keeps secondary kernels private and isolates failing and cancelled waiters', async () => {
    const failure = new Error('failed late plugin');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cancelled = vi.fn();
    const next = vi.fn();
    const cancelBroken = whenAppUiKernel(() => {
      cancel();
      throw failure;
    });
    const cancel = whenAppUiKernel(cancelled);
    const cancelNext = whenAppUiKernel(next);
    const secondary = new UiKernel();
    let main: UiKernel | undefined;
    try {
      expect(getAppKernel()).not.toBe(secondary);
      expect(next).toHaveBeenCalledTimes(0);
      main = await createAppUiKernel();
      expect(log).toHaveBeenCalledWith(expect.any(String), failure);
      expect(cancelled).toHaveBeenCalledTimes(0);
      expect(next).toHaveBeenCalledExactlyOnceWith(main);
    } finally {
      cancelBroken();
      cancel();
      cancelNext();
      await main?.dispose();
      await secondary.dispose();
    }
  });

  it('rolls back partial installation without publishing it or losing waiters', async () => {
    const fallback = getAppKernel();
    const release = vi.fn();
    const failure = new Error('official installation failed');
    install.mockImplementationOnce(async (kernel) => {
      await kernel.install(defineUiPlugin({
        meta: { id: 'example.partial' },
        apply(ctx) { ctx.effect(() => release); },
      }));
      throw failure;
    });
    const listener = vi.fn();
    const cancel = whenAppUiKernel(listener);
    let retry: UiKernel | undefined;
    try {
      await expect(createAppUiKernel()).rejects.toBe(failure);
      expect(release).toHaveBeenCalledOnce();
      expect(getAppKernel()).toBe(fallback);
      expect(listener).toHaveBeenCalledTimes(0);
      retry = await createAppUiKernel();
      await vi.dynamicImportSettled();
      expect(listener).toHaveBeenCalledExactlyOnceWith(retry);
    } finally {
      cancel();
      await retry?.dispose();
    }
  });
});
