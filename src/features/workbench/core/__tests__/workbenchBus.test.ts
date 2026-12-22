import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appRegistry } from '../appRegistry';
import {
  clearWindowActivation,
  markWindowActivationPending,
  markWindowActivationReady,
  workbenchBus,
} from '../workbenchBus';
import { resetWindowStoreForTests, useWindowStore } from '../windowStore';
import type { AppDefinition, ActivationContext, ActivationHandlerResult } from '../types';
import { registerResourceWorkspace } from '../../apps/content/resourceWorkspaceRegistry';

const TYPE_ID = 'workbench-bus-async-test';
let handler: (ctx: ActivationContext) => ActivationHandlerResult | Promise<ActivationHandlerResult>;

appRegistry.register({
  typeId: TYPE_ID,
  nameKey: 'workbench:test.activation',
  icon: null,
  instanceMode: 'multi',
  memoryWeight: 1,
  defaultFrame: { w: 400, h: 300 },
  minSize: { w: 200, h: 150 },
  render: null as unknown as AppDefinition['render'],
  onActivation: (ctx) => handler(ctx),
});

appRegistry.register({
  typeId: 'exam',
  nameKey: 'workbench:apps.exam',
  icon: null,
  instanceMode: 'single',
  memoryWeight: 2,
  defaultFrame: { w: 800, h: 600 },
  minSize: { w: 360, h: 280 },
  render: null as unknown as AppDefinition['render'],
});

appRegistry.register({
  typeId: 'essay',
  nameKey: 'workbench:apps.essay',
  icon: null,
  instanceMode: 'single',
  memoryWeight: 2,
  defaultFrame: { w: 800, h: 600 },
  minSize: { w: 360, h: 280 },
  render: null as unknown as AppDefinition['render'],
});

appRegistry.register({
  typeId: 'translation',
  nameKey: 'workbench:apps.translation',
  icon: null,
  instanceMode: 'single',
  memoryWeight: 2,
  defaultFrame: { w: 800, h: 600 },
  minSize: { w: 360, h: 280 },
  render: null as unknown as AppDefinition['render'],
});

function openTarget(): string {
  return useWindowStore.getState().openWindow({ typeId: TYPE_ID, instanceKey: 'target' });
}

beforeEach(() => {
  resetWindowStoreForTests({ w: 1400, h: 900 });
  workbenchBus.setEnabled(true);
  handler = () => undefined;
});

afterEach(() => {
  workbenchBus.setEnabled(false);
  vi.restoreAllMocks();
});

describe('workbenchBus async activation', () => {
  it('opens a new workspace beside the conversation without repositioning an existing workspace', () => {
    const session = openTarget();
    const state = useWindowStore.getState;
    state().setDisplayMode(session, 'tiled-left');
    const request = {
      typeId: 'translation', reason: 'api' as const,
      placement: { mode: 'beside' as const, anchorWindowId: session },
    };
    const off = registerResourceWorkspace('translation', vi.fn());
    try {
      const first = workbenchBus.launch({ ...request, instanceKey: 'tr_first' })!;
      expect(state().windows[first].displayMode).toBe('tiled-right');
      expect(state().windows[first].instanceKey).toBeNull();
      state().setDisplayMode(first, 'floating');
      expect(workbenchBus.launch({ ...request, instanceKey: 'tr_second' })).toBe(first);
      expect(state().windows[first].displayMode).toBe('floating');
    } finally {
      off();
    }
  });

  it.each(['exam', 'essay', 'translation'] as const)('%s 资源请求复用同一个工作区并发送内部定位事件', (typeId) => {
    const events: unknown[] = [];
    const unregister = registerResourceWorkspace(typeId, (resourceId) => {
      events.push({ type: typeId, resourceId });
    });

    const home = workbenchBus.launch({ typeId, reason: 'dock' });
    const resource = workbenchBus.launch({
      typeId,
      instanceKey: `${typeId}-1`,
      reason: 'files',
    });
    const otherResource = workbenchBus.launch({
      typeId,
      instanceKey: `${typeId}-2`,
      reason: 'api',
    });

    expect(resource).toBe(home);
    expect(otherResource).toBe(home);
    expect(Object.values(useWindowStore.getState().windows).filter((win) => win.typeId === typeId)).toHaveLength(1);
    expect(useWindowStore.getState().windows[home!].instanceKey).toBeNull();
    expect(events).toEqual([
      { type: typeId, resourceId: `${typeId}-1` },
      { type: typeId, resourceId: `${typeId}-2` },
    ]);
    unregister();
  });

  it('等待 onActivation Promise，并传播 windowId 与结构化 handled 回执', async () => {
    const id = openTarget();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const seen: ActivationContext[] = [];
    handler = async (ctx) => {
      seen.push(ctx);
      await gate;
      return { handled: false, code: 'BUSINESS_REJECTED', hint: 'not applicable' };
    };

    let settled = false;
    const pending = workbenchBus.activateDetailed({
      typeId: TYPE_ID,
      instanceKey: 'target',
      action: 'focus-item',
      payload: { id: 1 },
    }).then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    release();
    const result = await pending;
    expect(seen).toEqual([{
      windowId: id,
      instanceKey: 'target',
      action: 'focus-item',
      payload: { id: 1 },
    }]);
    expect(result).toEqual({
      delivered: true,
      result: { handled: false, code: 'BUSINESS_REJECTED', hint: 'not applicable', message: undefined },
    });
  });

  it('WindowBody 标记 pending 时排队，ready 后才调用 handler', async () => {
    const id = openTarget();
    const onActivation = vi.fn(() => ({ handled: true }));
    handler = onActivation;
    markWindowActivationPending(id);
    const pending = workbenchBus.activateDetailed({
      typeId: TYPE_ID,
      instanceKey: 'target',
      action: 'after-mount',
    });
    await Promise.resolve();
    expect(onActivation).not.toHaveBeenCalled();
    markWindowActivationReady(id);
    await expect(pending).resolves.toMatchObject({ delivered: true, result: { handled: true } });
    expect(onActivation).toHaveBeenCalledTimes(1);
  });

  it('多实例不指定 key 时，指令携带实际选中的实例，不能向处理器发送空 key', async () => {
    openTarget();
    const id = useWindowStore.getState().openWindow({ typeId: TYPE_ID, instanceKey: 'active' });
    const receive = vi.fn();
    handler = receive;
    await workbenchBus.activateDetailed({ typeId: TYPE_ID, instanceKey: '', action: 'focus-item' });
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ windowId: id, instanceKey: 'active' }));
  });

  it('冷启动的兜底 launch 继承多实例目标，重复激活只打开一次', async () => {
    const req = {
      typeId: TYPE_ID, instanceKey: 'target', action: 'focus-item',
      fallbackLaunch: { typeId: TYPE_ID, reason: 'api' as const },
    };
    await workbenchBus.activateDetailed(req);
    await workbenchBus.activateDetailed(req);
    const windows = Object.values(useWindowStore.getState().windows);
    expect(windows.map((win) => win.instanceKey)).toEqual(['target']);
  });

  it('显式指定的兜底实例与激活目标冲突时不打开、不投递', async () => {
    const receive = vi.fn();
    handler = receive;
    const result = await workbenchBus.activateDetailed({
      typeId: TYPE_ID, instanceKey: 'target', action: 'write',
      fallbackLaunch: { typeId: TYPE_ID, instanceKey: 'other', reason: 'api' },
    });
    expect(result).toMatchObject({ delivered: false, result: { handled: false, code: 'INVALID_ARGS' } });
    expect(useWindowStore.getState().windows).toEqual({});
    expect(receive).not.toHaveBeenCalled();
  });

  it('窗口仍在但宿主无法挂载时，区分未就绪和已关窗', async () => {
    const id = openTarget();
    markWindowActivationPending(id);
    const pending = workbenchBus.activateDetailed({ typeId: TYPE_ID, instanceKey: 'target', action: 'resume' });
    clearWindowActivation(id);
    await expect(pending).resolves.toMatchObject({
      delivered: false, result: { handled: false, code: 'ACTIVATION_NOT_READY' },
    });
  });

  it('等待挂载后同轮关闭再打开，不向旧处理器投递，重试能送达新实例', async () => {
    const id = openTarget();
    const receive = vi.fn();
    handler = receive;
    const req = { typeId: TYPE_ID, instanceKey: 'target', action: 'focus-item' };
    markWindowActivationPending(id);
    const pending = workbenchBus.activateDetailed(req);
    markWindowActivationReady(id);
    useWindowStore.getState().closeWindow(id);
    const replacement = openTarget();
    await expect(pending).resolves.toMatchObject({
      delivered: false, result: { handled: false, code: 'WINDOW_NOT_FOUND' },
    });
    expect(receive).not.toHaveBeenCalled();
    await workbenchBus.activateDetailed(req);
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ windowId: replacement }));
  });

  it('fire-and-forget activate 捕获 handler rejection，避免 unhandled rejection', async () => {
    openTarget();
    handler = async () => { throw new Error('activation exploded'); };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(workbenchBus.activate({
      typeId: TYPE_ID,
      instanceKey: 'target',
      action: 'reject',
    })).resolves.toBe(false);
    expect(workbenchBus.consumeLastActivationResult()).toMatchObject({
      handled: false,
      code: 'ACTIVATION_FAILED',
      message: 'activation exploded',
    });
  });
});
