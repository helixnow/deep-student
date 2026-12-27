import React from 'react';
import { describe, expect, it, vi } from 'vitest';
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
  it('shows just the first long formula in a single-line preview, keeping the whole source for editing', () => {
    const store = createMindMapStore();
    const doc = makeLargeDoc(1);
    const equation = '$$\nx %' + 'x'.repeat(3000) + '\n$$';
    const note = [equation, equation, equation].join('\n');
    doc.root.children[0].note = note;
    store.setState({ document: doc, focusedNodeId: null });
    const { container, unmount } = render(
      <MindMapStoreContext.Provider value={store}>
        <OutlineView descriptionPreview="first-line" />
      </MindMapStoreContext.Provider>,
    );
    const preview = container.querySelector<HTMLElement>('.node-note-first-line')!;
    expect(preview.title).toBe(note);
    expect(preview.querySelectorAll('.outline-display-formula')).toHaveLength(1);
    fireEvent.click(preview);
    expect(container.querySelector('textarea.node-note-input')).toHaveValue(note);
    unmount();
  });

  it.each(['首行\n', '引言', '提示 $x+y$\n', '  \n', '\n', ' ', '\t'])(
    'does not typeset clipped display math after a preview line %j', prefix => {
      const store = createMindMapStore();
      const doc = makeLargeDoc(1);
      const equation = '$$\nx %' + 'x'.repeat(3000) + '\n$$';
      const note = prefix + equation + '\n' + equation;
      doc.root.children[0].note = note;
      store.setState({ document: doc, focusedNodeId: null });
      const wrapper = (mode: 'first-line' | 'full') => (
        <MindMapStoreContext.Provider value={store}>
          <OutlineView descriptionPreview={mode} />
        </MindMapStoreContext.Provider>
      );
      const { container, rerender, unmount } = render(wrapper('first-line'));
      const preview = container.querySelector<HTMLElement>('.node-note-first-line')!;
      expect(preview.title).toBe(note);
      expect(preview.querySelector('.outline-display-formula')).toBeNull();
      expect(preview.querySelector(':scope > [aria-hidden="true"]:last-child')).toHaveTextContent('…');
      if (prefix.includes('$')) expect(preview.querySelector('annotation')).toHaveTextContent('x+y');
      rerender(wrapper('full'));
      expect(container.querySelectorAll('.outline-display-formula')).toHaveLength(2);
      rerender(wrapper('first-line'));
      expect(container.querySelector('.outline-display-formula')).toBeNull();
      fireEvent.click(container.querySelector('.node-note-first-line')!);
      expect(container.querySelector('textarea.node-note-input')).toHaveValue(note);
      unmount();
    },
  );

  it('keeps long math readable until visible and renders one block per frame', () => {
    const visible = new Map<Element, (shown: boolean) => void>();
    vi.stubGlobal('IntersectionObserver', class {
      private element?: Element;
      constructor(private readonly notify: (items: { isIntersecting: boolean }[]) => void) {}
      observe(element: Element) {
        this.element = element;
        visible.set(element, shown => this.notify([{ isIntersecting: shown }]));
      }
      disconnect() { if (this.element) visible.delete(this.element); }
    });
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      const store = createMindMapStore();
      const doc = makeLargeDoc(1);
      const formula = (letter: string) => '$$\n' + letter + ' %' + 'x'.repeat(3000) + '\n$$';
      const note = [formula('a'), formula('b'), formula('c')].join('\n');
      doc.root.children[0].note = note;
      store.setState({ document: doc, focusedNodeId: null });
      const { container, unmount } = render(
        <MindMapStoreContext.Provider value={store}>
          <OutlineView descriptionPreview="full" />
        </MindMapStoreContext.Provider>,
      );
      const preview = container.querySelector<HTMLElement>('.node-note')!;
      expect(preview.textContent).toBe(note);
      const parts = [...visible].filter(([el]) => preview.contains(el));
      expect(parts).toHaveLength(3);
      for (const [, notify] of parts) notify(true);
      parts[1][1](false);
      act(() => vi.advanceTimersToNextFrame());
      expect(preview.querySelectorAll('.katex-mathml math')).toHaveLength(1);
      act(() => vi.advanceTimersToNextFrame());
      expect([...preview.querySelectorAll('annotation')].map(el => el.textContent?.[0])).toEqual(['a', 'c']);
      expect(preview.textContent).toContain(formula('b'));
      parts[1][1](true);
      unmount();
      act(() => vi.advanceTimersToNextFrame());
      expect(visible.size).toBe(0);
      expect(store.getState().document.root.children[0].note).toBe(note);
      expect(store.getState().history.past).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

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
