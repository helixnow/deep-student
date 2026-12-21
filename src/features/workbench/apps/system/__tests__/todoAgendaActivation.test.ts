import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTodoStore } from '@/features/todo/stores/useTodoStore';
import { handleTodoActivation } from '../todoActivation';

vi.mock('@/features/todo/components/TodoTrashDialog', () => ({
  useTodoTrashView: { getState: () => ({ close: vi.fn() }) },
}));

const add = (dueDate: string) => handleTodoActivation({
  windowId: 'todo', instanceKey: null, action: 'quickAdd', payload: { dueDate },
});

describe('calendar quick add', () => {
  let firstRead: Promise<void>;
  let finish: () => void;
  const load = vi.fn(async () => {});

  beforeEach(() => {
    firstRead = new Promise<void>(resolve => { finish = resolve; });
    load.mockReset().mockImplementationOnce(async () => {
      useTodoStore.setState(state => ({ itemsRequestVersion: state.itemsRequestVersion + 1 }));
      await firstRead;
    });
    useTodoStore.setState({
      lists: [{ id: 'course', title: '课程', isDefault: true, isFavorite: false, sortOrder: 0, createdAt: '', updatedAt: '' }],
      activeListId: 'course',
      loadItems: load,
      reloadCurrentView: vi.fn(async () => {}),
    });
  });

  afterEach(() => {
    useTodoStore.setState(useTodoStore.getInitialState(), true);
  });

  it('does not overwrite the newer selected day when the older read is last', async () => {
    const previous = add('2026-12-31');
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    await add('2027-01-01');
    finish();
    const result = await previous;
    expect(useTodoStore.getState().quickAddPreset?.dueDate).toBe('2027-01-01');
    expect(result.acknowledged).not.toBe(true);
  });

  it('does not apply an old date preset to another list after navigation', async () => {
    const previous = add('2026-12-31');
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    useTodoStore.getState().setActiveList('other');
    finish();
    await previous;
    expect(useTodoStore.getState().quickAddPreset).toBeNull();
  });
});
