/**
 * useMindMapKeyboard 键盘心流升级回归测试：
 * 1. Space 在非背诵态放行给画布抓手平移（不进入编辑，不 preventDefault）；
 *    背诵态仍揭示下一个未翻开的挖空。
 * 2. 选中节点直接打字即进入编辑（Type-to-edit）：首字符注入 textarea 且光标在末尾，
 *    Escape 恢复原文；中文 IME Process / keyCode=229 立即进入编辑挂载 textarea。
 * 3. Mod+/ 切换当前焦点节点折叠/展开。
 */
import React, { useLayoutEffect, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMindMapStore, MindMapStoreContext, useMindMapStore } from '../../store';
import { MindMapActiveContext } from '../../MindMapActiveContext';
import {
  clearPendingTypeToEditChar,
  consumePendingTypeToEditChar,
  useMindMapKeyboard,
} from '../useMindMapKeyboard';
import { getMindMapPreferences, setMindMapPreferences } from '../../utils/mindmapPreferences';
import type { MindMapDocument } from '../../types';

function createSampleDoc(): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: '中心主题',
      children: [
        {
          id: 'n1',
          text: '原始标题',
          blankedRanges: [{ start: 0, end: 2 }],
          children: [
            { id: 'n1_1', text: '子节点', children: [] },
          ],
        },
        { id: 'n2', text: '兄弟节点', children: [] },
      ],
    },
    meta: { createdAt: '2026-01-01T00:00:00.000Z' },
  };
}

const KeyboardCanvasHarness: React.FC<{ nodeId?: string }> = ({ nodeId = 'n1' }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useMindMapKeyboard({ containerRef });
  const editingNodeId = useMindMapStore((s) => s.editingNodeId);
  const setEditingNodeId = useMindMapStore((s) => s.setEditingNodeId);
  const nodeText = useMindMapStore(
    (s) => s.document.root.children.find((c) => c.id === nodeId)?.text ?? '',
  );
  const [draft, setDraft] = useState(nodeText);

  const isEditing = editingNodeId === nodeId;

  useLayoutEffect(() => {
    if (!isEditing) return;
    const pending = consumePendingTypeToEditChar(nodeId);
    if (pending !== null) {
      setDraft(pending);
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.value = pending;
        textareaRef.current.setSelectionRange(pending.length, pending.length);
      }
    }
  }, [isEditing, nodeId]);

  return (
    <div ref={containerRef}>
      <div className="react-flow__node" data-id={nodeId}>
        {isEditing ? (
          <textarea
            ref={textareaRef}
            aria-label="node-editor"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setDraft(nodeText);
                setEditingNodeId(null);
              }
            }}
          />
        ) : (
          <span>{nodeText}</span>
        )}
      </div>
    </div>
  );
};

function setupStore(overrides?: Partial<ReturnType<ReturnType<typeof createMindMapStore>['getState']>>) {
  const store = createMindMapStore();
  store.setState({
    document: JSON.parse(JSON.stringify(createSampleDoc())) as MindMapDocument,
    focusedNodeId: 'n1',
    editingNodeId: null,
    editingNoteNodeId: null,
    selection: ['n1'],
    reciteMode: false,
    revealedBlanks: {},
    ...overrides,
  });
  return store;
}

describe('useMindMapKeyboard flow upgrades', () => {
  let rafQueue: FrameRequestCallback[] = [];

  beforeEach(() => {
    rafQueue = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    clearPendingTypeToEditChar();
    cleanup();
    vi.restoreAllMocks();
  });

  function flushRaf() {
    const pending = [...rafQueue];
    rafQueue = [];
    pending.forEach((cb) => cb(16));
  }

  it('accepts shortcuts from the focused canvas shell, but ignores its toolbar and other shells', () => {
    const store = setupStore({ selection: [], focusedNodeId: null });
    render(
      <MindMapStoreContext.Provider value={store}>
        <div className="mindmap-container" data-testid="own-shell" tabIndex={-1}>
          <button type="button">Toolbar</button>
          <KeyboardCanvasHarness />
        </div>
        <div className="mindmap-container" data-testid="other-shell" tabIndex={-1} />
      </MindMapStoreContext.Provider>,
    );
    const shell = screen.getByTestId('own-shell');
    shell.focus();
    fireEvent.keyDown(shell, { key: 'a', ctrlKey: true });
    expect(store.getState().selection).toContain('n1_1');
    fireEvent.keyDown(screen.getByRole('button'), { key: 'Delete' });
    fireEvent.keyDown(screen.getByTestId('other-shell'), { key: 'Delete' });
    expect(store.getState().document.root.children).toHaveLength(2);
    fireEvent.keyDown(shell, { key: 'Delete' });
    expect(store.getState().document.root.children).toHaveLength(0);
  });

  it.each(['Delete', 'Backspace'])('waits for a cross-branch search result to be visible before %s', (key) => {
    const store = setupStore();
    store.getState().setViewRootId('n2');
    store.getState().setSearchFilterMode(false);
    const mount = (nodeId: string) => (
      <MindMapStoreContext.Provider value={store}>
        <KeyboardCanvasHarness nodeId={nodeId} />
      </MindMapStoreContext.Provider>
    );
    const { container, rerender } = render(mount('n2'));
    const original = store.getState().document.root;
    act(() => {
      store.getState().search('原始标题');
      store.getState().clearSearch({ keepLocation: true });
    });
    expect(store.getState()).toMatchObject({ viewRootId: null, focusedNodeId: 'n1', selection: [] });
    const canvas = container.firstElementChild!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 500));
    fireEvent.keyDown(canvas, { key });
    expect(store.getState().document.root).toBe(original);
    rerender(mount('n1'));
    const node = canvas.querySelector('.react-flow__node')!;
    const bounds = vi.spyOn(node, 'getBoundingClientRect');
    bounds.mockReturnValue(new DOMRect(700, 20, 100, 30));
    fireEvent.keyDown(canvas, { key });
    expect(store.getState().document.root).toBe(original);
    bounds.mockReturnValue(new DOMRect(80, 20, 100, 30));
    fireEvent.keyDown(canvas, { key });
    expect(store.getState().document.root.children.map(c => c.id)).toEqual(['n2']);
    act(() => store.getState().undo());
    expect(store.getState().document.root).toEqual(original);
  });

  it('routes only the save shortcut from a toolbar button to its own document', () => {
    const saveFirst = vi.fn().mockResolvedValue(true);
    const saveSecond = vi.fn().mockResolvedValue(true);
    const first = setupStore({ save: saveFirst });
    const second = setupStore({ save: saveSecond });
    render(
      <>
        <MindMapStoreContext.Provider value={first}>
          <div className="mindmap-container">
            <div className="mm-toolbar">
              <button type="button">Structure</button>
              <input aria-label="Title" />
            </div>
            <KeyboardCanvasHarness />
          </div>
        </MindMapStoreContext.Provider>
        <MindMapStoreContext.Provider value={second}>
          <div className="mindmap-container">
            <div className="mm-toolbar"><button type="button">Style</button></div>
            <KeyboardCanvasHarness />
          </div>
        </MindMapStoreContext.Provider>
      </>,
    );
    const structure = screen.getByRole('button', { name: 'Structure' });
    structure.focus();
    expect(fireEvent.keyDown(structure, { key: 's', metaKey: true })).toBe(false);
    expect(saveFirst).toHaveBeenCalledOnce();
    expect(saveSecond).not.toHaveBeenCalled();
    fireEvent.keyDown(structure, { key: 'Delete' });
    expect(first.getState().document.root.children).toHaveLength(2);
    expect(fireEvent.keyDown(structure, { key: 's', ctrlKey: true, shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(screen.getByRole('textbox'), { key: 's', ctrlKey: true })).toBe(true);
    const style = screen.getByRole('button', { name: 'Style' });
    style.focus();
    expect(fireEvent.keyDown(style, { key: 's', ctrlKey: true })).toBe(false);
    expect(saveSecond).toHaveBeenCalledOnce();
    expect(saveFirst).toHaveBeenCalledOnce();
  });

  it.each(['mm-canvas-touch-actions', 'mm-canvas-breadcrumb', 'mm-touch-location'])(
    'leaves native button activation and tabbing intact in %s',
    (className) => {
      const save = vi.fn().mockResolvedValue(true);
      const store = setupStore({ save });
      const { container } = render(
        <MindMapStoreContext.Provider value={store}>
          <KeyboardCanvasHarness />
        </MindMapStoreContext.Provider>,
      );
      const controls = document.createElement('div');
      controls.className = className;
      const button = document.createElement('button');
      controls.appendChild(button);
      container.firstElementChild!.appendChild(controls);
      button.focus();
      for (const key of ['Enter', ' ', 'Tab']) {
        expect(fireEvent.keyDown(button, { key })).toBe(true);
      }
      expect(fireEvent.keyDown(button, { key: 'Tab', shiftKey: true })).toBe(true);
      expect(store.getState().history.past).toHaveLength(0);
      expect(store.getState().editingNodeId).toBeNull();
      expect(fireEvent.keyDown(button, { key: 's', metaKey: true })).toBe(false);
      expect(save).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])('keeps keys on the mobile toolbar until Escape (multi=%s)', (multi) => {
    const selection = multi ? ['n1', 'n2'] : ['n1'];
    const save = vi.fn().mockResolvedValue(true);
    const store = setupStore({
      focusedNodeId: multi ? null : 'n1', selection, touchMultiSelectMode: multi, save,
    });
    render(
      <MindMapStoreContext.Provider value={store}>
        <div className="mindmap-container" data-testid="shell" tabIndex={-1}>
          <KeyboardCanvasHarness />
        </div>
      </MindMapStoreContext.Provider>,
    );
    const shell = screen.getByTestId('shell');
    const toolbar = document.createElement('div');
    toolbar.className = 'mm-mobile-node-toolbar';
    toolbar.setAttribute('role', 'toolbar');
    const button = document.createElement('button');
    toolbar.appendChild(button);
    shell.firstElementChild!.appendChild(toolbar);
    button.focus();
    for (const key of ['Enter', ' ', 'Tab', 'Delete', 'Backspace', 'F2', 'x', 'Process']) {
      expect(fireEvent.keyDown(button, { key })).toBe(true);
    }
    expect(fireEvent.keyDown(button, { key: 'Tab', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(button, { key: 'b', ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(button, { key: 's', ctrlKey: true })).toBe(false);
    expect(save).toHaveBeenCalledOnce();
    expect(store.getState().history.past).toHaveLength(0);
    expect(store.getState().editingNodeId).toBeNull();
    expect(store.getState().selection).toEqual(selection);
    expect(document.activeElement).toBe(button);
    expect(fireEvent.keyDown(button, { key: 'Escape' })).toBe(false);
    expect(store.getState().selection).toEqual([]);
    expect(store.getState().touchMultiSelectMode).toBe(false);
    expect(document.activeElement).toBe(shell);
  });

  it('follows replaced selection buttons without reserving body shortcuts or stealing focus', async () => {
    const store = setupStore({ selection: ['n1', 'n2'] });
    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <KeyboardCanvasHarness />
        <input aria-label="outside" />
      </MindMapStoreContext.Provider>,
    );
    const toolbar = document.createElement('div');
    toolbar.className = 'mm-mobile-node-toolbar';
    toolbar.setAttribute('role', 'toolbar');
    const enter = document.createElement('button');
    toolbar.appendChild(enter);
    container.firstElementChild!.appendChild(toolbar);
    enter.focus();
    const exit = document.createElement('button');
    await act(async () => {
      store.getState().setTouchMultiSelectMode(true);
      toolbar.classList.add('mm-mobile-selection-toolbar');
      toolbar.replaceChildren(document.createElement('button'), exit);
    });
    expect(document.activeElement).toBe(exit);
    expect(fireEvent.keyDown(exit, { key: 'Delete' })).toBe(true);
    const cancel = document.createElement('button');
    await act(async () => {
      store.getState().setTouchMoveTargetPending(true);
      toolbar.replaceChildren(cancel);
    });
    expect(document.activeElement).toBe(cancel);
    const outside = screen.getByLabelText('outside');
    await act(async () => {
      fireEvent.keyDown(cancel, { key: 'Escape' });
      toolbar.replaceChildren(exit);
      outside.focus();
    });
    expect(document.activeElement).toBe(outside);
    expect(store.getState().touchMoveTargetPending).toBe(false);
    expect(store.getState().touchMultiSelectMode).toBe(true);
    expect(store.getState().selection).toEqual(['n1', 'n2']);
    outside.blur();
    expect(fireEvent.keyDown(document.body, { key: 'Delete' })).toBe(false);
    expect(store.getState().document.root.children).toHaveLength(0);
  });

  it('passes Space through in non-recite mode for canvas pan hand instead of editing', () => {
    const store = setupStore();
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <KeyboardCanvasHarness />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(store.getState().editingNodeId).toBeNull();
  });

  it('keeps Space revealing the next unrevealed blank in recite mode', () => {
    const store = setupStore({ reciteMode: true });
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <KeyboardCanvasHarness />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(store.getState().revealedBlanks.n1?.[0]).toBe(true);
  });

  it('still enters editing mode on F2', () => {
    const store = setupStore();
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <KeyboardCanvasHarness />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const event = new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(store.getState().editingNodeId).toBe('n1');
  });

  it('supports type-to-edit with printable character, puts caret at end, and lets Escape restore original text', () => {
    const store = setupStore();
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <KeyboardCanvasHarness />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const event = new KeyboardEvent('keydown', { key: 'A', shiftKey: true, bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(store.getState().editingNodeId).toBe('n1');
    // store 原文尚未被覆写，Escape 可安全恢复
    expect(store.getState().document.root.children[0].text).toBe('原始标题');

    act(() => {
      flushRaf();
    });

    const textarea = screen.getByLabelText('node-editor') as HTMLTextAreaElement;
    expect(textarea.value).toBe('A');
    expect(textarea.selectionStart).toBe(1);
    expect(textarea.selectionEnd).toBe(1);

    // 按 Escape 退出编辑后原文保持完好
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(store.getState().editingNodeId).toBeNull();
    expect(store.getState().document.root.children[0].text).toBe('原始标题');
  });

  it('starts editing immediately on CJK IME Process / keyCode 229 without preventing default', () => {
    const store = setupStore();
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <KeyboardCanvasHarness />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const imeEvent = new KeyboardEvent('keydown', {
      key: 'Process',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeEvent, 'keyCode', { value: 229 });

    act(() => {
      document.body.dispatchEvent(imeEvent);
    });

    expect(imeEvent.defaultPrevented).toBe(false);
    expect(store.getState().editingNodeId).toBe('n1');
  });

  it('keeps classic branch focus on repeated Mod+] and returns one parent per Mod+[', () => {
    const { keymap } = getMindMapPreferences();
    setMindMapPreferences({ keymap: 'classic' });
    try {
      const store = setupStore();
      render(
        <MindMapStoreContext.Provider value={store}>
          <KeyboardCanvasHarness />
        </MindMapStoreContext.Provider>,
      );
      fireEvent.keyDown(document.body, { key: ']', metaKey: true });
      expect(store.getState().viewRootId).toBe('n1');
      act(() => store.setState({ focusedNodeId: 'n1_1', selection: ['n1_1'] }));
      fireEvent.keyDown(document.body, { key: ']', metaKey: true });
      expect(store.getState().viewRootId).toBe('n1_1');
      fireEvent.keyDown(document.body, { key: ']', ctrlKey: true });
      expect(store.getState().viewRootId).toBe('n1_1');
      fireEvent.keyDown(document.body, { key: '[', ctrlKey: true });
      expect(store.getState().viewRootId).toBe('n1');
      expect(store.getState().selection).toEqual(['n1_1']);
      fireEvent.keyDown(document.body, { key: '[', metaKey: true });
      expect(store.getState().viewRootId).toBeNull();
    } finally {
      setMindMapPreferences({ keymap });
    }
  });

  it('toggles node collapse/expand with Mod+/', () => {
    const store = setupStore();
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <KeyboardCanvasHarness />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const collapseEvent = new KeyboardEvent('keydown', {
      key: '/',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.body.dispatchEvent(collapseEvent);
    });
    expect(collapseEvent.defaultPrevented).toBe(true);
    expect(store.getState().document.root.children[0].collapsed).toBe(true);

    const expandEvent = new KeyboardEvent('keydown', {
      key: '/',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.body.dispatchEvent(expandEvent);
    });
    expect(expandEvent.defaultPrevented).toBe(true);
    expect(store.getState().document.root.children[0].collapsed).toBe(false);
  });

  it('accumulates rapid consecutive type-to-edit characters without dropping the 2nd char or touching unrelated activeElement', () => {
    const store = setupStore();
    const { container } = render(
      <div>
        <textarea data-testid="unrelated-editor" defaultValue="DO_NOT_MUTATE" />
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <KeyboardCanvasHarness />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>
      </div>,
    );

    const unrelated = container.querySelector('[data-testid="unrelated-editor"]') as HTMLTextAreaElement;

    // Two printable keys dispatched back-to-back before React flushes intermediate render
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'A', shiftKey: true, bubbles: true, cancelable: true }),
      );
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'B', shiftKey: true, bubbles: true, cancelable: true }),
      );
    });

    const textarea = screen.getByLabelText('node-editor') as HTMLTextAreaElement;
    expect(textarea.value).toBe('AB');
    expect(textarea.selectionStart).toBe(2);
    expect(textarea.selectionEnd).toBe(2);
    expect(unrelated.value).toBe('DO_NOT_MUTATE');

    // Escape restores original node text cleanly
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(store.getState().editingNodeId).toBeNull();
    expect(store.getState().document.root.children[0].text).toBe('原始标题');
  });

  it('lets Escape pass through to close open menus/popovers/lightboxes without clearing node selection first', () => {
    const store = setupStore();
    const { rerender } = render(
      <div>
        <div role="menu" data-state="open">
          <button type="button" data-testid="menu-item">Item</button>
        </div>
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <KeyboardCanvasHarness />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>
      </div>,
    );

    const esc1 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(esc1);
    });
    expect(esc1.defaultPrevented).toBe(false);
    expect(store.getState().focusedNodeId).toBe('n1');
    expect(store.getState().selection).toEqual(['n1']);

    // Settings popover open -> still passes Escape through
    rerender(
      <div>
        <div className="mm-settings-popover">Settings</div>
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <KeyboardCanvasHarness />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>
      </div>,
    );
    const esc2 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(esc2);
    });
    expect(esc2.defaultPrevented).toBe(false);
    expect(store.getState().focusedNodeId).toBe('n1');

    // Lightbox open -> still passes Escape through
    rerender(
      <div>
        <div data-testid="mm-image-lightbox">Lightbox</div>
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <KeyboardCanvasHarness />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>
      </div>,
    );
    const esc3 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(esc3);
    });
    expect(esc3.defaultPrevented).toBe(false);
    expect(store.getState().focusedNodeId).toBe('n1');

    // No overlay open -> clears focus and selection as normal
    rerender(
      <div>
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <KeyboardCanvasHarness />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>
      </div>,
    );
    const esc4 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(esc4);
    });
    expect(esc4.defaultPrevented).toBe(true);
    expect(store.getState().focusedNodeId).toBeNull();
    expect(store.getState().selection).toEqual([]);
  });

  it('keeps consecutive Mod+B and Mod+I style toggles as separate undo steps', () => {
    const store = setupStore({ selection: ['n1', 'n2'], focusedNodeId: 'n1' });
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <KeyboardCanvasHarness />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'b', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'i', metaKey: true, bubbles: true, cancelable: true }),
      );
    });

    expect(store.getState().document.root.children[0].style?.fontWeight).toBe('bold');
    expect(store.getState().document.root.children[0].style?.fontStyle).toBe('italic');
    expect(store.getState().document.root.children[1].style?.fontStyle).toBe('italic');

    // First undo should revert only italic, keeping bold intact
    act(() => {
      store.getState().undo();
    });
    expect(store.getState().document.root.children[0].style?.fontWeight).toBe('bold');
    expect(store.getState().document.root.children[0].style?.fontStyle).toBeUndefined();

    // Second undo reverts bold across the whole selection
    act(() => {
      store.getState().undo();
    });
    expect(store.getState().document.root.children[0].style?.fontWeight).toBeUndefined();
    expect(store.getState().document.root.children[1].style?.fontWeight).toBeUndefined();
  });

  it('preserves all child nodes when pressing Ctrl+K or Meta+K while MindMap is focused', () => {
    const store = setupStore({
      focusedNodeId: 'n1',
      selection: ['n1', 'n2'],
    });
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <KeyboardCanvasHarness />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const ctrlK = new KeyboardEvent('keydown', {
      key: 'k',
      code: 'KeyK',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    const metaK = new KeyboardEvent('keydown', {
      key: 'k',
      code: 'KeyK',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      document.body.dispatchEvent(ctrlK);
      document.body.dispatchEvent(metaK);
    });

    expect(ctrlK.defaultPrevented).toBe(false);
    expect(metaK.defaultPrevented).toBe(false);
    expect(store.getState().editingNodeId).toBeNull();
    expect(store.getState().document.root.children.map((c) => c.id)).toEqual(['n1', 'n2']);
    expect(store.getState().document.root.children[0].children.map((c) => c.id)).toEqual(['n1_1']);
  });

  it('blocks destructive canvas shortcuts while AppsPanel or modal CommandPalette is open', () => {
    const store = setupStore({
      focusedNodeId: 'n1',
      selection: ['n1', 'n2'],
    });
    const { rerender } = render(
      <div>
        <div data-wb-apps-open="true" data-testid="apps-panel-backdrop">
          <button type="button">Result</button>
        </div>
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <KeyboardCanvasHarness />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>
      </div>,
    );

    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });

    expect(store.getState().document.root.children.map((c) => c.id)).toEqual(['n1', 'n2']);
    expect(store.getState().document.root.children[0].children.map((c) => c.id)).toEqual(['n1_1']);

    rerender(
      <div>
        <div role="dialog" aria-modal="true" data-testid="command-palette-dialog">
          <button type="button">Cmd</button>
        </div>
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <KeyboardCanvasHarness />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>
      </div>,
    );

    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    });

    expect(store.getState().document.root.children.map((c) => c.id)).toEqual(['n1', 'n2']);
  });

  it('causes zero host re-renders on store updates and performs zero-reflow spatial navigation via _reactFlowGetter', () => {
    setMindMapPreferences({ canvasNavigation: 'spatial' });
    try {
      const store = setupStore({
        focusedNodeId: 'n1',
        selection: ['n1'],
        _reactFlowGetter: () => ({
          getNodes: () => [
            { id: 'root', position: { x: 0, y: 100 }, measured: { width: 120, height: 40 } },
            { id: 'n1', position: { x: 220, y: 40 }, measured: { width: 120, height: 40 } },
            { id: 'n2', position: { x: 220, y: 180 }, measured: { width: 120, height: 40 } },
          ],
        }),
      });

      let hostRenders = 0;
      const PureHookHost: React.FC = () => {
        hostRenders += 1;
        useMindMapKeyboard();
        return null;
      };

      const addListenerSpy = vi.spyOn(window.document, 'addEventListener');
      const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');

      render(
        <MindMapStoreContext.Provider value={store}>
          <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
            <PureHookHost />
          </MindMapActiveContext.Provider>
        </MindMapStoreContext.Provider>,
      );

      const initialRenders = hostRenders;
      const initialKeydownBinds = addListenerSpy.mock.calls.filter(([t]) => t === 'keydown').length;

      act(() => {
        store.setState({ revealedBlanks: { n1: { 0: true } } });
        store.getState().updateNode('n1', { text: '修改后不重绑键盘监听' });
      });

      expect(hostRenders).toBe(initialRenders);
      expect(addListenerSpy.mock.calls.filter(([t]) => t === 'keydown').length).toBe(
        initialKeydownBinds,
      );

      rectSpy.mockClear();
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
        );
      });

      expect(store.getState().focusedNodeId).toBe('n2');
      expect(rectSpy).not.toHaveBeenCalled();
    } finally {
      setMindMapPreferences({ canvasNavigation: 'document' });
    }
  });
});
