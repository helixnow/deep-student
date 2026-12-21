import React from 'react';
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

import { createMindMapStore } from '../../../store/mindmapStore';
import { MindMapStoreContext } from '../../../store';
import { MindMapActiveContext } from '../../../MindMapActiveContext';
import type { MindMapDocument } from '../../../types';
import { OutlineView, type OutlineViewHandle } from '../../OutlineView';

function makeLargeDoc(childCount: number): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: 'Root Topic',
      children: Array.from({ length: childCount }, (_, i) => ({
        id: `n_${i + 1}`,
        text: `Topic ${i + 1}`,
        children:
          i < 3
            ? [{ id: `n_${i + 1}_sub`, text: `Sub ${i + 1}`, children: [] }]
            : [],
      })),
    },
    meta: { createdAt: '2026-01-01T00:00:00.000Z' },
  };
}

describe('OutlineView virtualization, lazy menu shell & batch collapse', () => {
  it('keeps the same editor, draft and selection when the virtual range shifts and splits', () => {
    const store = createMindMapStore();
    store.setState({ document: makeLargeDoc(250), focusedNodeId: null });
    const ref = React.createRef<OutlineViewHandle>();
    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <OutlineView ref={ref} initialScrollTop={1100} />
      </MindMapStoreContext.Provider>,
    );

    const row = () => container.querySelector<HTMLElement>('[data-node-id="n_42"]')!;
    fireEvent.click(row().querySelector('[data-outline-flyweight]')!);
    const editor = row().querySelector('textarea')!;
    fireEvent.change(editor, { target: { value: 'unfinished draft' } });
    editor.setSelectionRange(3, 8);

    // Keep the row visible, scroll far enough to pin it separately, then bring it back.
    for (const top of [1200, 4000, 1100]) {
      act(() => ref.current!.setScrollTop(top));
      expect(row().querySelector('textarea')).toBe(editor);
      expect(editor).toHaveFocus();
      expect(editor.value).toBe('unfinished draft');
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([3, 8]);
      expect(store.getState().history.past).toHaveLength(0);
    }
  });

  it('mounts only windowed rows for 250+ nodes and keeps OutlineNodeMenu lazy until opened', () => {
    const store = createMindMapStore();
    store.setState({
      document: makeLargeDoc(250),
      focusedNodeId: 'n_240',
      selection: [],
    });

    const { container, queryByTestId, getByTestId, getByRole } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <div style={{ height: 600, width: 800 }}>
            <OutlineView keymap="deep-student" descriptionPreview="full" />
          </div>
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const mountedRows = container.querySelectorAll('[data-node-id]');
    // 254 visible nodes total, but virtualization mounts only main window + pinned focused row
    expect(mountedRows.length).toBeLessThan(60);
    // Pinned focused row outside top window stays mounted so active editing never drops text
    expect(container.querySelector('[data-node-id="n_240"]')).toBeTruthy();
    // Lazy menu shell: zero menu item testids mounted before clicking trigger
    expect(queryByTestId('outline-menu-flashcard')).toBeNull();

    const firstRowMenuBtn = container.querySelector(
      '[data-node-id="n_1"] button.app-menu-trigger',
    ) as HTMLButtonElement | null;
    expect(firstRowMenuBtn).toBeTruthy();
    fireEvent.click(firstRowMenuBtn!);
    expect(queryByTestId('outline-menu-flashcard')).toBeNull();
    fireEvent.keyDown(getByRole('menuitem', { name: /contextMenu\.studyGroup|学习与导出/ }), { key: 'ArrowRight' });
    expect(getByTestId('outline-menu-flashcard')).toBeTruthy();
  });

  it('collapses and re-expands multiple selected branches in single-step undo batches', () => {
    const store = createMindMapStore();
    store.setState({
      document: makeLargeDoc(5),
      focusedNodeId: null,
      selection: ['n_1', 'n_2'],
    });

    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <OutlineView keymap="deep-student" descriptionPreview="full" />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const toolbar = container.querySelector('.outline-multiselect-bar');
    expect(toolbar).toBeTruthy();

    // Buttons in multiselect bar: complete, indent, outdent, copy, collapse, delete, clear
    const buttons = toolbar!.querySelectorAll('button.outline-multiselect-btn');
    const collapseBtn = buttons[4] as HTMLButtonElement;
    fireEvent.click(collapseBtn);

    const afterCollapse = store.getState().document.root.children;
    expect(afterCollapse[0]!.collapsed).toBe(true);
    expect(afterCollapse[1]!.collapsed).toBe(true);

    // Clicking collapse again when all selected branches are already collapsed toggles expand
    fireEvent.click(collapseBtn);
    const afterExpand = store.getState().document.root.children;
    expect(afterExpand[0]!.collapsed).toBe(false);
    expect(afterExpand[1]!.collapsed).toBe(false);

    // Single undo step reverts the entire batch expand back to collapsed
    store.getState().undo();
    const afterUndo = store.getState().document.root.children;
    expect(afterUndo[0]!.collapsed).toBe(true);
    expect(afterUndo[1]!.collapsed).toBe(true);
  });
});
