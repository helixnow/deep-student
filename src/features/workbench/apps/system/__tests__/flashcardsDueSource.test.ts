/**
 * flashcardsDueSource — fsrs_get_stats 轮询与 badge 行为
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { requestFlashcardsDueRefresh } from '@/features/flashcards/events';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn(async () => null as unknown) }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import {
  FLASHCARDS_DUE_INSTANCE_KEY,
  flashcardsDueBadgeSource,
  flashcardsDueProjectionSource,
  getFlashcardsDueCount,
  getFlashcardsDueSnapshot,
  refreshFlashcardsDueCount,
  startFlashcardsDueWatcher,
  stopFlashcardsDueWatcher,
  subscribeFlashcardsDueCount,
} from '../flashcardsDueSource';

describe('flashcardsDueSource', () => {
  beforeEach(async () => {
    stopFlashcardsDueWatcher();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({ due: 0 });
    await refreshFlashcardsDueCount();
  });

  afterEach(() => {
    stopFlashcardsDueWatcher();
  });

  it('dueCount = fsrs_get_stats.due；badge 为 count；归零后 badge 消失', async () => {
    invokeMock.mockResolvedValue({ due: 3 });
    await refreshFlashcardsDueCount();
    expect(invokeMock).toHaveBeenCalledWith('fsrs_get_stats');
    expect(getFlashcardsDueCount()).toBe(3);
    expect(flashcardsDueBadgeSource()).toEqual({ kind: 'count', value: 3 });

    invokeMock.mockResolvedValue({ due: 0 });
    await refreshFlashcardsDueCount();
    expect(getFlashcardsDueCount()).toBe(0);
    expect(flashcardsDueBadgeSource()).toBeNull();
  });

  it('兼容 snake_case due 字段', async () => {
    invokeMock.mockResolvedValue({ due_count: 2 });
    await refreshFlashcardsDueCount();
    expect(getFlashcardsDueCount()).toBe(2);
  });

  it('invoke 失败不抛错，保持上次计数', async () => {
    invokeMock.mockResolvedValue({ due: 2 });
    await refreshFlashcardsDueCount();
    expect(getFlashcardsDueCount()).toBe(2);

    invokeMock.mockRejectedValue(new Error('no backend'));
    await expect(refreshFlashcardsDueCount()).resolves.toBeUndefined();
    expect(getFlashcardsDueCount()).toBe(2);
  });

  it('keeps the Dock badge but tells subscribers about a failed read and recovery to the same count', async () => {
    invokeMock.mockResolvedValue({ due: 2 });
    const changed = vi.fn();
    const stop = subscribeFlashcardsDueCount(changed);
    try {
      await refreshFlashcardsDueCount();
      changed.mockClear();
      invokeMock.mockRejectedValueOnce(new Error('offline'));
      await refreshFlashcardsDueCount();
      expect(getFlashcardsDueCount()).toBe(2);
      expect(getFlashcardsDueSnapshot()).toBeNull();
      expect(changed).toHaveBeenCalledTimes(1);
      await refreshFlashcardsDueCount();
      expect(getFlashcardsDueSnapshot()).toBe(2);
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it('无法解析的返回保持上次计数', async () => {
    invokeMock.mockResolvedValue({ due: 1 });
    await refreshFlashcardsDueCount();
    expect(getFlashcardsDueCount()).toBe(1);

    invokeMock.mockResolvedValue(null);
    await refreshFlashcardsDueCount();
    expect(getFlashcardsDueCount()).toBe(1);
    expect(getFlashcardsDueSnapshot()).toBeNull();
  });

  it('projection source 为 badge-only：subscribe 启动 watcher 并按计数产出 0/1 个实例', async () => {
    expect(flashcardsDueProjectionSource.projectWindows).toBe(false);

    invokeMock.mockResolvedValue({ due: 1 });
    const notify = vi.fn();
    const unsubscribe = flashcardsDueProjectionSource.subscribe(notify);
    expect(notify).toHaveBeenCalledWith([]);

    await refreshFlashcardsDueCount();
    expect(notify).toHaveBeenLastCalledWith([
      expect.objectContaining({ instanceKey: FLASHCARDS_DUE_INSTANCE_KEY }),
    ]);

    invokeMock.mockResolvedValue({ due: 0 });
    await refreshFlashcardsDueCount();
    expect(notify).toHaveBeenLastCalledWith([]);

    unsubscribe();
  });

  it('无订阅者时 stop；有订阅者时 start 幂等且立即刷新', async () => {
    invokeMock.mockResolvedValue({ due: 1 });
    const unsub = subscribeFlashcardsDueCount(() => {});
    await refreshFlashcardsDueCount();
    expect(getFlashcardsDueCount()).toBe(1);

    // 幂等 start 不重复开多个 interval（再调一次不应抛错）
    startFlashcardsDueWatcher();
    startFlashcardsDueWatcher();

    unsub();
    // 退订后 stop；再次 refresh 仍可用（手动）
    invokeMock.mockResolvedValue({ due: 2 });
    await refreshFlashcardsDueCount();
    expect(getFlashcardsDueCount()).toBe(2);
  });

  it('闪卡领域刷新事件会更新 Workbench 到期数', async () => {
    const unsub = subscribeFlashcardsDueCount(() => {});
    await refreshFlashcardsDueCount();
    invokeMock.mockClear();
    invokeMock.mockResolvedValue({ due: 1 });

    requestFlashcardsDueRefresh();

    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith('fsrs_get_stats'));
    expect(getFlashcardsDueCount()).toBe(1);
    unsub();
  });
});
