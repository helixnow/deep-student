import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMindMapStore, MindMapStoreContext } from '../../../store';
import { MobileSelectionToolbar } from '../MobileSelectionToolbar';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: { count: number }) =>
      key === 'style.selectedCount' ? `已选 ${options?.count} 项` : key,
  }),
}));

function renderSelection(selection: string[]) {
  const store = createMindMapStore();
  const { document } = store.getState();
  store.setState({
    document: {
      ...document,
      root: {
        ...document.root,
        id: 'root',
        children: [
          { id: 'a', text: 'A', children: [{ id: 'a1', text: 'A1', children: [] }] },
          { id: 'b', text: 'B', children: [] },
          { id: 'c', text: 'C', children: [] },
        ],
      },
    },
    touchMultiSelectMode: true,
    selection,
  });
  render(
    <MindMapStoreContext.Provider value={store}>
      <MobileSelectionToolbar />
    </MindMapStoreContext.Provider>,
  );
  return store;
}

describe('MobileSelectionToolbar', () => {
  afterEach(cleanup);

  it('keeps an empty selection escapable without offering a move', () => {
    const store = renderSelection([]);
    expect(screen.getByRole('status')).toHaveTextContent('已选 0 项');
    expect(screen.getByTestId('mm-mobile-selection-move')).toBeDisabled();
    fireEvent.click(screen.getByTestId('mm-mobile-selection-exit'));
    expect(store.getState().touchMultiSelectMode).toBe(false);
  });

  it('summarizes adjacent siblings in tree order and keeps the selection', () => {
    const store = renderSelection(['b', 'a']);
    const summary = screen.getByTestId('mm-mobile-selection-summary');
    fireEvent.click(summary);
    expect(store.getState().document.summaries).toMatchObject([
      { parentId: 'root', startChildId: 'a', endChildId: 'b' },
    ]);
    expect(store.getState().touchMultiSelectMode).toBe(true);
    expect(store.getState().selection).toEqual(['b', 'a']);
    expect(summary).toBeDisabled();
    expect(store.getState().history.past).toHaveLength(1);
  });

  it('does not include unselected siblings, descendants or the root in a summary', () => {
    const store = renderSelection(['a', 'c']);
    expect(screen.queryByTestId('mm-mobile-selection-summary')).toBeNull();
    act(() => store.getState().setSelection(['a', 'a1']));
    expect(screen.queryByTestId('mm-mobile-selection-summary')).toBeNull();
    act(() => store.getState().setSelection(['root', 'b']));
    expect(screen.queryByTestId('mm-mobile-selection-summary')).toBeNull();
    expect(screen.getByTestId('mm-mobile-selection-move')).toBeDisabled();
  });

  it('allows retry after an invalid target and cancellation without losing the selection', () => {
    const store = renderSelection(['a', 'b']);
    fireEvent.click(screen.getByTestId('mm-mobile-selection-move'));
    expect(screen.getByRole('status')).toHaveTextContent('touchEdit.moveHint');
    act(() => { store.getState().moveTouchSelectionTo('a1'); });
    expect(screen.getByRole('status')).toHaveTextContent('touchEdit.invalidTarget');
    fireEvent.click(screen.getByTestId('mm-mobile-selection-cancel-move'));
    expect(store.getState().selection).toEqual(['a', 'b']);
    expect(store.getState().touchMoveTargetPending).toBe(false);
    expect(store.getState().history.past).toHaveLength(0);
    fireEvent.click(screen.getByTestId('mm-mobile-selection-move'));
    expect(screen.getByRole('status')).toHaveTextContent('touchEdit.moveHint');
    act(() => { store.getState().moveTouchSelectionTo('c'); });
    expect(store.getState().document.root.children).toMatchObject([
      { id: 'c', children: [{ id: 'a' }, { id: 'b' }] },
    ]);
    expect(store.getState().history.past).toHaveLength(1);
  });
});
