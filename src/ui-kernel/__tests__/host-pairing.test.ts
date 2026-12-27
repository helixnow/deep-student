/**
 * FE-A3 内核侧：Host 状态驱动的 UI 插件撤下 / 重装、插件内配对半、v1 右键菜单适配、平台枚举单一来源。
 */
import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_PLATFORMS } from '../../../host/kernel/core';
import { defineUiPlugin, UiKernel } from '../kernel';
import { UiPluginLoader } from '../loader';
import { UI_PLATFORMS } from '../meta';

const manifest = (installed: string[], degraded: { id: string; reason: string }[] = []) => ({
  plugins: installed.map((id) => ({ id })),
  degraded,
});

const navIds = (kernel: UiKernel) => kernel.slots.list('nav').map((e) => `${e.owner}:${e.id}`);

describe('host status reconciliation', () => {
  it('installs paired plugins optimistically, withholds them while the Host half is missing and reinstalls on return', async () => {
    const kernel = new UiKernel();
    const applies: string[] = [];
    const plugin = defineUiPlugin({
      meta: { id: 'community.stats', host: true },
      apply(ctx) {
        applies.push(ctx.ui.hostStatus.state('community.stats'));
        ctx.ui.nav.register({ id: 'stats', viewId: 'stats', labelKey: 'stats' });
      },
    });
    expect(await kernel.install(plugin)).toBe(true);
    expect(navIds(kernel)).toEqual(['community.stats:stats']);

    kernel.hostStatus.update(manifest(['dstu.chat']));
    await kernel.settled();
    expect(navIds(kernel)).toEqual([]);
    expect(kernel.list()).toEqual([]);
    expect(kernel.pairing()).toEqual([{ id: 'community.stats', kind: 'plugin', hosts: ['community.stats'], availability: 'missing', active: false }]);
    expect(await kernel.install(plugin)).toBe(false);

    kernel.hostStatus.update(manifest(['dstu.chat', 'community.stats']));
    await kernel.settled();
    expect(navIds(kernel)).toEqual(['community.stats:stats']);
    expect(applies).toEqual(['unknown', 'online']);

    kernel.hostStatus.updateDegraded([{ id: 'community.stats', reason: 'missing service "db"' }]);
    await kernel.settled();
    expect(applies).toEqual(['unknown', 'online', 'degraded']);
    expect(kernel.pairing()).toEqual([{ id: 'community.stats', kind: 'plugin', hosts: ['community.stats'], availability: 'degraded', active: true }]);

    await kernel.unload('community.stats');
    expect(kernel.pairing()).toEqual([]);
    await kernel.dispose();
  });

  it.each(['queued', 'late'])('never revives a withheld plugin on a %s Host reply after disposal', async (timing) => {
    const kernel = new UiKernel();
    const apply = vi.fn();
    const plugin = defineUiPlugin({ meta: { id: 'community.stats', host: true }, apply });
    kernel.hostStatus.update(manifest([]));
    expect(await kernel.install(plugin)).toBe(false);
    await kernel.settled();
    expect(kernel.pairing()).toHaveLength(1);
    if (timing === 'queued') kernel.hostStatus.update(manifest(['community.stats']));
    await kernel.dispose();
    if (timing === 'late') kernel.hostStatus.update(manifest(['community.stats']));
    await kernel.settled();
    expect(kernel.list()).toEqual([]);
    expect(apply).toHaveBeenCalledTimes(0);
    expect(kernel.pairing()).toEqual([]);
  });

  it('stops a restored Host plugin between fiber registration and its first apply', async () => {
    const kernel = new UiKernel();
    const apply = vi.fn();
    const plugin = defineUiPlugin({ meta: { id: 'community.stats', host: true }, apply });
    kernel.hostStatus.update(manifest([]));
    expect(await kernel.install(plugin)).toBe(false);
    await kernel.settled();

    kernel.hostStatus.update(manifest(['community.stats']));
    await Promise.resolve();
    expect(kernel.list()).toEqual(['community.stats']);
    expect(apply.mock.calls.length).toBe(0);
    await kernel.dispose();
    await kernel.settled();
    expect(apply.mock.calls.length).toBe(0);
    expect(kernel.list()).toEqual([]);
    expect(kernel.pairing()).toEqual([]);
    expect(navIds(kernel)).toEqual([]);
  });

  it('returns false when shutdown cancels an ordinary install before apply', async () => {
    const kernel = new UiKernel();
    const apply = vi.fn();
    const installing = kernel.install(defineUiPlugin({ meta: { id: 'plain' }, apply }));
    expect(kernel.list()).toEqual(['plain']);
    const closing = kernel.dispose();
    expect(await installing).toBe(false);
    await closing;
    expect(apply.mock.calls.length).toBe(0);
    expect(kernel.list()).toEqual([]);
  });

  it('shares shutdown and cleans up an already started apply exactly once', async () => {
    const kernel = new UiKernel();
    const cleanup = vi.fn();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const apply = vi.fn(async (ctx) => {
      ctx.effect(() => cleanup);
      await gate;
    });
    const installing = kernel.install(defineUiPlugin({ meta: { id: 'plain' }, apply }));
    await Promise.resolve();
    expect(apply).toHaveBeenCalledOnce();
    const closing = kernel.dispose();
    expect(kernel.dispose()).toBe(closing);
    finish();
    await closing;
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await installing).toBe(false);
    expect(kernel.list()).toEqual([]);
  });

  it('propagates a late apply failure without releasing the replacement', async () => {
    const kernel = new UiKernel();
    const meta = { id: 'plain' };
    let fail!: (error: Error) => void;
    const gate = new Promise<void>((_, reject) => { fail = reject; });
    const installing = kernel.install(defineUiPlugin({ meta, apply: () => gate }));
    await Promise.resolve();
    expect(kernel.scope(meta.id)?.active).toBe(true);
    const leaving = kernel.unload(meta.id);
    expect(await kernel.install(defineUiPlugin({ meta, apply() {} }))).toBe(true);
    const error = new Error('old apply failed');
    fail(error);
    await expect(installing).rejects.toBe(error);
    await leaving;
    expect(kernel.list()).toEqual([meta.id]);
    await kernel.dispose();
  });

  it('does not finish a Host reinstall that yielded to release the previous fiber during disposal', async () => {
    const kernel = new UiKernel();
    const cleanup = vi.fn();
    const apply = vi.fn((ctx) => {
      ctx.effect(() => cleanup);
      ctx.ui.nav.register({ id: 'stats', viewId: 'stats', labelKey: 'stats' });
    });
    await kernel.install(defineUiPlugin({ meta: { id: 'community.stats', host: true }, apply }));
    kernel.hostStatus.updateDegraded([{ id: 'community.stats', reason: 'offline' }]);
    // Reconciliation has started replacing the plugin and is awaiting its old fiber.
    await Promise.resolve();
    expect(kernel.list()).toEqual([]);
    await kernel.dispose();
    await kernel.settled();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
    expect(navIds(kernel)).toEqual([]);
    expect(kernel.list()).toEqual([]);
  });

  it('does not touch plugins when the manifest confirms the optimistic state', async () => {
    const kernel = new UiKernel();
    const apply = vi.fn((ctx) => ctx.ui.nav.register({ id: 'stats', viewId: 'stats', labelKey: 'stats' }));
    await kernel.install(defineUiPlugin({ meta: { id: 'community.stats', host: true }, apply }));
    await kernel.install(defineUiPlugin({ meta: { id: 'plain' }, apply: () => {} }));
    const changes = vi.fn();
    kernel.slots.subscribe(changes);
    kernel.hostStatus.update(manifest(['community.stats']));
    await kernel.settled();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(changes).not.toHaveBeenCalled();
    await kernel.dispose();
  });

  it('only infers degradation (never absence) from a status list without the v2 inventory', async () => {
    const kernel = new UiKernel();
    kernel.hostStatus.updateDegraded([{ id: 'dstu.anki', reason: 'x' }]);
    expect(kernel.hostStatus.known).toBe(false);
    expect(kernel.hostStatus.state('dstu.anki')).toBe('degraded');
    expect(kernel.hostStatus.state('dstu.chat')).toBe('unknown');
    expect(kernel.hostStatus.availability(['dstu.chat'])).toBe('available');
    await kernel.dispose();
  });
});

describe('same-id replacement', () => {
  const id = 'community.frame';

  function gate() {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => { open = resolve; });
    return { wait, open };
  }

  it.each(['unload', 'dispose'])('keeps the manifest upgrade when the old Host reinstall resumes, then cleans up on %s', async (end) => {
    const kernel = new UiKernel();
    const releasing = gate();
    const finish = gate();
    const started: string[] = [];
    const stopped: string[] = [];
    const frame = (name: string, version: string) => defineUiPlugin({
      meta: { id, host: true, version },
      async apply(ctx) {
        started.push(name);
        ctx.effect(() => async () => {
          stopped.push(name);
          if (name === 'old') {
            releasing.open();
            await finish.wait;
          }
        });
        ctx.ui.nav.register({ id: name, viewId: name, labelKey: name });
        await ctx.ui.pair(defineUiPlugin({
          meta: { id: 'community.child.' + name, host: true },
          apply(child) {
            started.push(name + '*');
            child.effect(() => () => { stopped.push(name + '*'); });
            child.ui.nav.register({ id: 'child-' + name, viewId: name, labelKey: name });
          },
        }));
      },
    });
    const ready = vi.fn(async () => ({ id, matched: true }));
    let current = frame('old', '1.0.0');
    const loader = new UiPluginLoader(kernel, { importModule: async () => ({ default: current }), ready });
    const hosts = [id, 'community.child.old', 'community.child.new'];
    const degraded = [{ id, reason: 'offline' }];
    kernel.hostStatus.update(manifest(hosts));
    await loader.sync([{ id, file: 'frame.js', version: '1.0.0' }]);
    await kernel.settled();

    // The same manifest changes both Host availability and the UI module version.
    current = frame('new', '2.0.0');
    kernel.hostStatus.update(manifest(hosts, degraded));
    const upgrade = loader.sync([{ id, file: 'frame.js', version: '2.0.0' }]);
    await releasing.wait;
    await upgrade;
    expect(ready).toHaveBeenLastCalledWith(id, '2.0.0');
    const scope = kernel.scope(id);
    finish.open();
    await kernel.settled();
    kernel.hostStatus.update(manifest([id, 'community.child.old'], degraded));
    await kernel.settled();
    const version = kernel.plugins()[0]?.meta.version;
    const remaining = navIds(kernel);
    if (end === 'unload') await loader.dispose();
    else await kernel.dispose();
    expect(scope?.active).toBe(false);
    expect(navIds(kernel)).toEqual([]);
    expect(kernel.pairing()).toEqual([]);
    expect(kernel.list()).toEqual([]);
    expect(version).toBe('2.0.0');
    expect(remaining).toEqual([id + ':new']);
    expect(started).toEqual(['old', 'old*', 'new', 'new*']);
    expect(stopped.sort()).toEqual([...started].sort());
    if (end === 'unload') await kernel.dispose();
    else await loader.dispose();
  });

  it.each(['removed', 'skipped', 'failed', 'reinstalled'])('rechecks a %s dependency when the Host returns during release', async (outcome) => {
    const kernel = new UiKernel({}, { build: 'production' });
    const releasing = gate();
    const finish = gate();
    const dep = 'community.dep';
    const engine = 'community.engine';
    const child = 'community.child';
    const started: string[] = [];
    const frame = defineUiPlugin({
      meta: { id, host: engine, requires: [dep] },
      async apply(ctx) {
        started.push('frame');
        ctx.effect(() => () => {
          releasing.open();
          return finish.wait;
        });
        ctx.ui.nav.register({ id: 'frame', viewId: 'frame', labelKey: 'frame', order: 1 });
        await ctx.ui.pair(defineUiPlugin({
          meta: { id: child, host: true },
          apply(half) {
            started.push('child');
            half.ui.nav.register({ id: 'child', viewId: 'child', labelKey: 'child', order: 2 });
          },
        }));
      },
    });
    const loader = new UiPluginLoader(kernel, {
      async importModule(url) {
        if (url.includes('/frame.js')) return { default: frame };
        const upgrade = url.includes('/v2.js');
        return { default: defineUiPlugin({
          meta: { id: dep, devOnly: upgrade && outcome === 'skipped' },
          apply() {
            if (upgrade && outcome === 'failed') throw new Error('dependency failed');
          },
        }) };
      },
    });
    const entry = { id, file: 'frame.js' };
    const next = outcome === 'removed' ? [entry] : [{ id: dep, file: 'v2.js' }, entry];
    kernel.hostStatus.update(manifest([engine, child, dep, id]));
    await loader.sync([{ id: dep, file: 'v1.js' }, entry]);
    await kernel.settled();
    const previous = kernel.scope(dep);
    expect(started).toEqual(['frame', 'child']);

    // Both manifests finish syncing before the old frame can finish releasing.
    const hosts = [child, ...next.map((item) => item.id)];
    kernel.hostStatus.update(manifest(hosts));
    const sync = loader.sync(next);
    await releasing.wait;
    await sync;
    kernel.hostStatus.update(manifest([...hosts, engine]));
    await loader.sync(next);
    finish.open();
    await kernel.settled();

    const restored = outcome === 'reinstalled';
    expect(previous?.active).toBe(false);
    expect(kernel.scope(dep)?.active).toBe(restored ? true : undefined);
    expect(loader.loadErrors()).toEqual(outcome === 'failed' ? [{ id: dep, error: 'dependency failed' }] : []);
    expect(started).toEqual(restored ? ['frame', 'child', 'frame', 'child'] : ['frame', 'child']);
    expect(navIds(kernel)).toEqual(restored ? [id + ':frame', id + ':child'] : []);
    expect(kernel.skipped().find((item) => item.id === id)).toEqual(
      outcome === 'skipped' ? { id, reason: 'requires', requires: [dep] } : undefined,
    );
    if (outcome === 'removed') {
      // The loader keeps the same frame entry. A later Host retry must still be able to install it.
      kernel.hostStatus.update(manifest([child, dep, id]));
      await loader.sync([{ id: dep, file: 'v2.js' }, entry]);
      await kernel.settled();
      kernel.hostStatus.update(manifest([engine, child, dep, id]));
      await kernel.settled();
      expect(started).toEqual(['frame', 'child', 'frame', 'child']);
    }
    await loader.dispose();
    expect(kernel.list()).toEqual([]);
    expect(kernel.pairing()).toEqual([]);
    expect(navIds(kernel)).toEqual([]);
    await kernel.dispose();
  });

  it('rechecks a skipped dependency that becomes available during a direct replacement', async () => {
    const kernel = new UiKernel({}, { build: 'production' });
    const releasing = gate();
    const finish = gate();
    const dep = 'community.dep';
    await kernel.install(defineUiPlugin({ meta: { id: dep, devOnly: true }, apply() {} }));
    await kernel.install(defineUiPlugin({
      meta: { id },
      apply(ctx) {
        ctx.effect(() => () => {
          releasing.open();
          return finish.wait;
        });
      },
    }));
    const replacement = kernel.install(defineUiPlugin({ meta: { id, requires: [dep] }, apply() {} }));
    await releasing.wait;
    await kernel.install(defineUiPlugin({ meta: { id: dep }, apply() {} }));
    finish.open();
    expect(await replacement).toBe(true);
    expect(kernel.skipped()).toEqual([]);
    await kernel.dispose();
  });

  it('rejects a missing dependency before releasing an installed version', async () => {
    const kernel = new UiKernel();
    await kernel.install(defineUiPlugin({ meta: { id }, apply() {} }));
    const previous = kernel.scope(id);
    const invalid = defineUiPlugin({ meta: { id, requires: ['absent'] }, apply() {} });
    await expect(kernel.install(invalid)).rejects.toThrow('missing UI plugin dependencies: absent');
    expect(kernel.scope(id)).toBe(previous);
    expect(previous?.active).toBe(true);
    await kernel.dispose();
  });

  it.each(['installed', 'unloaded', 'waiting for Host'])('cancels a pending install when its successor is %s', async (state) => {
    const kernel = new UiKernel();
    const releasing = gate();
    const finish = gate();
    await kernel.install(defineUiPlugin({
      meta: { id },
      apply(ctx) {
        ctx.effect(() => () => {
          releasing.open();
          return finish.wait;
        });
      },
    }));
    const stale = vi.fn();
    const latest = vi.fn();
    const pending = kernel.install(defineUiPlugin({ meta: { id }, apply: stale }));
    await releasing.wait;
    expect(kernel.pairing()).toEqual([]);
    kernel.hostStatus.update(manifest([]));
    await kernel.settled();
    const host = state === 'waiting for Host' ? true : undefined;
    expect(await kernel.install(defineUiPlugin({ meta: { id, host }, apply: latest }))).toBe(!host);
    if (state === 'unloaded') await kernel.unload(id);
    finish.open();
    const result = await pending;
    kernel.hostStatus.update(manifest([id]));
    await kernel.settled();
    expect(result).toBe(false);
    expect(stale.mock.calls.length).toBe(0);
    expect(latest).toHaveBeenCalledOnce();
    expect(kernel.list()).toEqual(state === 'unloaded' ? [] : [id]);
    await kernel.dispose();
  });

  it.each([
    { reason: 'platform', meta: { platforms: ['mobile'] as const } },
    { reason: 'build', meta: { devOnly: true } },
    { reason: 'requires', meta: { requires: ['community.dep'] } },
  ])('forgets a withheld version when its replacement is skipped for $reason', async ({ reason, meta }) => {
    const kernel = new UiKernel({}, { build: 'production' });
    const apply = vi.fn();
    kernel.hostStatus.update(manifest([]));
    await kernel.settled();
    if (reason === 'requires') {
      await kernel.install(defineUiPlugin({ meta: { id: 'community.dep', devOnly: true }, apply }));
    }
    expect(await kernel.install(defineUiPlugin({ meta: { id, host: true, version: '1.0.0' }, apply }))).toBe(false);
    expect(kernel.pairing()).toMatchObject([{ id, active: false }]);
    expect(await kernel.install(defineUiPlugin({ meta: { id, version: '2.0.0', ...meta }, apply }))).toBe(false);
    const waiting = kernel.pairing();
    kernel.hostStatus.update(manifest([id]));
    await kernel.settled();
    expect(apply.mock.calls.length).toBe(0);
    expect(waiting).toEqual([]);
    expect(kernel.skipped().find((entry) => entry.id === id)?.reason).toBe(reason);
    expect(kernel.list()).toEqual([]);
    expect(kernel.pairing()).toEqual([]);
    await kernel.dispose();
  });
});

describe('ctx.ui.pair', () => {
  const frame = (degradedApplies: string[]) => defineUiPlugin({
    meta: { id: 'dstu.ui.frame' },
    async apply(ctx) {
      ctx.ui.nav.register({ id: 'home', viewId: 'home', labelKey: 'home', order: 10 });
      await ctx.ui.pair(defineUiPlugin({
        meta: { id: 'dstu.anki', host: true },
        apply(half) {
          const degraded = half.ui.hostStatus.state('dstu.anki') === 'degraded';
          degradedApplies.push(degraded ? 'degraded' : 'normal');
          half.ui.nav.register({ id: 'cards', viewId: 'cards', labelKey: degraded ? 'cards.unavailable' : 'cards', order: 20 });
        },
      }));
      ctx.ui.nav.register({ id: 'settings', viewId: 'settings', labelKey: 'settings', order: 30 });
    },
  });

  it('keeps half contributions under the frame plugin and swaps only the half on host changes', async () => {
    const kernel = new UiKernel();
    const applies: string[] = [];
    await kernel.install(frame(applies), { origin: 'builtin' });
    expect(navIds(kernel)).toEqual(['dstu.ui.frame:home', 'dstu.ui.frame:cards', 'dstu.ui.frame:settings']);
    expect(kernel.slots.list('nav').every((e) => e.origin === 'builtin')).toBe(true);
    expect(kernel.pairing()).toEqual([{ id: 'dstu.anki', kind: 'half', parent: 'dstu.ui.frame', hosts: ['dstu.anki'], availability: 'available', active: true }]);

    kernel.hostStatus.update(manifest([]));
    await kernel.settled();
    expect(navIds(kernel)).toEqual(['dstu.ui.frame:home', 'dstu.ui.frame:settings']);
    expect(kernel.list()).toEqual(['dstu.ui.frame']);

    kernel.hostStatus.update(manifest([], [{ id: 'dstu.anki', reason: 'boom' }]));
    await kernel.settled();
    expect(kernel.slots.list('nav').map((e) => (e.value as { labelKey: string }).labelKey)).toEqual(['home', 'cards.unavailable', 'settings']);
    expect(applies).toEqual(['normal', 'degraded']);

    kernel.hostStatus.update(manifest(['dstu.anki']));
    await kernel.settled();
    expect(navIds(kernel)).toEqual(['dstu.ui.frame:home', 'dstu.ui.frame:cards', 'dstu.ui.frame:settings']);
    expect(applies).toEqual(['normal', 'degraded', 'normal']);

    await kernel.unload('dstu.ui.frame');
    expect(kernel.pairing()).toEqual([]);
    kernel.hostStatus.update(manifest([]));
    await kernel.settled();
    expect(applies).toHaveLength(3);
    await kernel.dispose();
  });

  it('does not start a scheduled half after shutdown begins', async () => {
    const kernel = new UiKernel();
    const apply = vi.fn();
    const half = defineUiPlugin({ meta: { id: 'dstu.anki', host: true }, apply });
    kernel.hostStatus.update(manifest([]));
    await kernel.install(defineUiPlugin({ meta: { id: 'frame' }, apply: (ctx) => ctx.ui.pair(half) }));
    await kernel.settled();
    expect(kernel.pairing()[0]?.active).toBe(false);

    kernel.hostStatus.update(manifest(['dstu.anki']));
    // Stop on the first microtask that exposes the child fiber, before Cordis calls apply.
    for (let i = 0; i < 8 && !kernel.pairing()[0]?.active; i++) await Promise.resolve();
    expect(kernel.pairing()[0]).toMatchObject({ kind: 'half', active: true });
    expect(apply.mock.calls.length).toBe(0);
    await kernel.dispose();
    await kernel.settled();
    expect(apply.mock.calls.length).toBe(0);
    expect(kernel.pairing()).toEqual([]);
    expect(kernel.list()).toEqual([]);
  });

  it('cancels an initial half when its parent is unloaded during install', async () => {
    const kernel = new UiKernel();
    const apply = vi.fn();
    const half = defineUiPlugin({ meta: { id: 'dstu.anki', host: true }, apply });
    const installing = kernel.install(defineUiPlugin({ meta: { id: 'frame' }, apply: (ctx) => ctx.ui.pair(half) }));
    await Promise.resolve(); // Enter the parent.
    await Promise.resolve(); // Register the half.
    expect(kernel.pairing()[0]).toMatchObject({ kind: 'half', active: true });
    expect(apply.mock.calls.length).toBe(0);
    await kernel.unload('frame');
    expect(await installing).toBe(false);
    expect(apply.mock.calls.length).toBe(0);
    expect(kernel.pairing()).toEqual([]);
    await kernel.dispose();
  });

  it('skips the half at install time when the host is already known to be missing', async () => {
    const kernel = new UiKernel();
    kernel.hostStatus.update(manifest([]));
    await kernel.install(frame([]), { origin: 'builtin' });
    expect(navIds(kernel)).toEqual(['dstu.ui.frame:home', 'dstu.ui.frame:settings']);
    await kernel.dispose();
  });

  it('rejects halves without a host and calls from outside a plugin', async () => {
    const kernel = new UiKernel();
    const half = defineUiPlugin({ meta: { id: 'x' }, apply: () => {} });
    await expect(kernel.install(defineUiPlugin({ meta: { id: 'p' }, apply: (ctx) => ctx.ui.pair(half) }))).rejects.toThrow(/must declare meta.host/);
    await expect(kernel.ui().pair(defineUiPlugin({ meta: { id: 'y', host: true }, apply: () => {} }))).rejects.toThrow(/only available inside a UI plugin/);
    await kernel.dispose();
  });
});

describe('v1 ctx.ui.contextMenu.register', () => {
  const context = (overrides: Record<string, unknown>) => ({ scope: 'empty', resourceItem: null, target: { type: 'empty' }, closeMenu: vi.fn(), ...overrides });

  it('contributes the ContentMenuContribution shape the official resource menu reads', async () => {
    const kernel = new UiKernel();
    const run = vi.fn();
    await kernel.install(defineUiPlugin({
      meta: { id: 'community.export' },
      apply: (ctx) => ctx.ui.contextMenu.register({ id: 'export', resourceTypes: ['note', 'folder'], labelKey: 'menu.export', order: 5, run }),
    }));
    const [entry] = kernel.slots.list('resource.contextMenu');
    const item = entry!.value as { id: string; order: number; labelKey: string; visible(c: unknown): boolean; run(c: unknown): void };
    expect(entry).toMatchObject({ id: 'export', order: 5, owner: 'community.export' });
    expect(item).toMatchObject({ id: 'export', order: 5, labelKey: 'community.export:menu.export' });

    const note = { id: 'n1', type: 'note' };
    const onNote = context({ scope: 'resource', resourceItem: note, target: { type: 'resource', resource: note } });
    expect(item.visible(onNote)).toBe(true);
    expect(item.visible(context({ scope: 'resource', resourceItem: { id: 'e', type: 'exam' } }))).toBe(false);
    expect(item.visible(context({ scope: 'trash-item', resourceItem: note }))).toBe(false);
    expect(item.visible(context({}))).toBe(false);
    const folder = { id: 'f1' };
    const onFolder = context({ scope: 'folder', target: { type: 'folder', folder: { folder } } });
    expect(item.visible(onFolder)).toBe(true);

    item.run(onNote);
    item.run(onFolder);
    expect(run.mock.calls).toEqual([[note], [folder]]);
    expect(onNote.closeMenu).toHaveBeenCalledTimes(1);
    await kernel.dispose();
  });

  it('matches folder items by itemType, keeps namespaced label keys and charges failures to the plugin', async () => {
    const kernel = new UiKernel();
    await kernel.install(defineUiPlugin({
      meta: { id: 'community.any' },
      apply: (ctx) => ctx.ui.contextMenu.register({ id: 'any', resourceTypes: ['*'], labelKey: 'common:ok', run: () => Promise.reject(new Error('nope')) }),
    }));
    const item = kernel.slots.list('resource.contextMenu')[0]!.value as { labelKey: string; visible(c: unknown): boolean; run(c: unknown): void };
    expect(item.labelKey).toBe('common:ok');
    const onItem = context({ scope: 'resource', target: { type: 'folderItem', item: { itemId: 'i', itemType: 'mindmap' } } });
    expect(item.visible(onItem)).toBe(true);
    item.run(onItem);
    await vi.waitFor(() => expect(kernel.errors.count('community.any')).toBe(1));
    await kernel.dispose();
  });
});

describe('platform vocabulary', () => {
  it('UI_PLATFORMS is the Host PLUGIN_PLATFORMS constant itself', () => {
    expect(UI_PLATFORMS).toBe(PLUGIN_PLATFORMS);
  });
});
