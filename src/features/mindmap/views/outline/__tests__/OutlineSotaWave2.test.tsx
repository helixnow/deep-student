import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';

import { createMindMapStore, type MindMapStoreApi } from '../../../store/mindmapStore';
import { MindMapStoreContext } from '../../../store';
import { MindMapActiveContext } from '../../../MindMapActiveContext';
import type { MindMapDocument, MindMapNode } from '../../../types';
import {
  captureOutlineResumePoint,
  ensureOutlineFocusTargetVisible,
  prepareOutlineResume,
} from '../../../utils/viewContinuity';
import { resolveOutlineCaretOffsetFromPoint } from '../../../utils/outlineCaret';
import { flattenOutlineTree } from '../../../utils/searchFilter';
import {
  computeOutlineProjectedLevel,
  resolveOutlineDropTarget,
} from '../outlineStructureActions';
import { MAX_VISUAL_OUTLINE_LEVEL } from '../outlineShared';
import { OutlineView, type OutlineViewHandle } from '../../OutlineView';

const stores: MindMapStoreApi[] = [];

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) {
    store.getState().reset();
  }
});

function mountStore(doc: MindMapDocument, initialState?: Partial<{ focusedNodeId: string | null }>) {
  const store = createMindMapStore();
  store.setState({
    document: doc,
    focusedNodeId: initialState?.focusedNodeId ?? null,
    selection: [],
  });
  stores.push(store);
  return store;
}

function makeRichHierarchyDoc(): MindMapDocument {
  const makeLeaf = (id: string, text: string): MindMapNode => ({ id, text, children: [] });
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: 'Course Root',
      children: [
        {
          id: 'ch_1',
          text: 'Chapter One Foundations',
          children: [
            {
              id: 'sec_1_1',
              text: 'Section 1.1 Limits',
              children: [
                {
                  id: 'top_1_1_1',
                  text: 'Epsilon Delta Proof',
                  children: [makeLeaf('leaf_deep', 'Squeeze Theorem Detail')],
                },
              ],
            },
          ],
        },
        {
          id: 'ch_2',
          text: 'Chapter Two Derivatives',
          children: [makeLeaf('sec_2_1', 'Chain Rule')],
        },
        {
          id: 'ch_3',
          text: 'Chapter Three Integrals',
          children: [makeLeaf('sec_3_1', 'Riemann Sums')],
        },
      ],
    },
    meta: { createdAt: '2026-01-01T00:00:00.000Z' },
  };
}

function makeVirtualizedCollapsedDoc(branchCount: number): MindMapDocument {
  return {
    version: '1.0',
    root: {
      id: 'root',
      text: 'Large Outline Root',
      children: Array.from({ length: branchCount }, (_, idx) => {
        const branchNum = idx + 1;
        const isTargetBranch = branchNum === 150;
        return {
          id: `b_${branchNum}`,
          text: `Branch ${branchNum}`,
          collapsed: isTargetBranch ? true : undefined,
          children: isTargetBranch
            ? [
                {
                  id: 'b_150_mid',
                  text: 'Collapsed Middle Layer',
                  collapsed: true,
                  children: [
                    {
                      id: 'b_150_target',
                      text: 'Deep Target Node From Canvas',
                      children: [],
                    },
                  ],
                },
              ]
            : [],
        };
      }),
    },
    meta: { createdAt: '2026-01-01T00:00:00.000Z' },
  };
}

describe('Wave 2 SOTA Track 5: Flyweight Single-Active-Editor & Click-to-Char Caret', () => {
  it('mounts 0 textareas when unfocused and maintains strictly 1 active textarea across row switches with identical layout styles', () => {
    const store = mountStore(makeRichHierarchyDoc(), { focusedNodeId: null });

    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <OutlineView keymap="deep-student" descriptionPreview="full" />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    // Unfocused initial render: 0 active textareas, all rows use Flyweight display divs
    expect(container.querySelectorAll('textarea[data-mm-outline-input="true"]')).toHaveLength(0);
    const ch1Flyweight = container.querySelector<HTMLDivElement>(
      '[data-node-id="ch_1"] [data-outline-flyweight="true"]',
    );
    expect(ch1Flyweight).toBeTruthy();
    expect(ch1Flyweight!.style.whiteSpace).toBe('pre-wrap');
    expect(ch1Flyweight!.style.wordBreak).toBe('break-word');
    expect(ch1Flyweight!.style.overflowWrap).toBe('break-word');

    // Click Chapter 1 -> promotes ch_1 to active textarea with identical box styles
    fireEvent.click(ch1Flyweight!);
    const activeAfterCh1 = container.querySelectorAll<HTMLTextAreaElement>(
      'textarea[data-mm-outline-input="true"]',
    );
    expect(activeAfterCh1).toHaveLength(1);
    expect(activeAfterCh1[0]!.value).toBe('Chapter One Foundations');
    expect(activeAfterCh1[0]!.style.whiteSpace).toBe('pre-wrap');
    expect(activeAfterCh1[0]!.style.wordBreak).toBe('break-word');

    // Click Chapter 2 -> ch_1 immediately demotes back to Flyweight, ch_2 becomes sole active textarea
    const ch2Flyweight = container.querySelector<HTMLDivElement>(
      '[data-node-id="ch_2"] [data-outline-flyweight="true"]',
    );
    expect(ch2Flyweight).toBeTruthy();
    fireEvent.click(ch2Flyweight!);

    const activeAfterCh2 = container.querySelectorAll<HTMLTextAreaElement>(
      'textarea[data-mm-outline-input="true"]',
    );
    expect(activeAfterCh2).toHaveLength(1);
    expect(activeAfterCh2[0]!.value).toBe('Chapter Two Derivatives');
    expect(
      container.querySelector('[data-node-id="ch_1"] [data-outline-flyweight="true"]'),
    ).toBeTruthy();
  });

  it('places caret at exact clicked character via caretPositionFromPoint / caretRangeFromPoint and falls back to end in JSDOM', () => {
    const store = mountStore(makeRichHierarchyDoc(), { focusedNodeId: null });
    const docWithCaret = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node | null; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };

    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <OutlineView keymap="deep-student" descriptionPreview="full" />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    // 1. Headless JSDOM fallback (no caretPositionFromPoint / caretRangeFromPoint) -> end of text
    const ch1Flyweight = container.querySelector<HTMLDivElement>(
      '[data-node-id="ch_1"] [data-outline-flyweight="true"]',
    )!;
    fireEvent.click(ch1Flyweight, { clientX: 80, clientY: 16 });
    const ch1Textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="ch_1"] textarea[data-mm-outline-input="true"]',
    )!;
    expect(ch1Textarea.selectionStart).toBe('Chapter One Foundations'.length);

    // 2. Standard caretPositionFromPoint hits character offset 8 inside ch_2 ("Chapter |Two Derivatives")
    const ch2Flyweight = container.querySelector<HTMLDivElement>(
      '[data-node-id="ch_2"] [data-outline-flyweight="true"]',
    )!;
    const ch2TextNode = ch2Flyweight.querySelector('span')!.firstChild!;
    docWithCaret.caretPositionFromPoint = vi.fn(() => ({
      offsetNode: ch2TextNode,
      offset: 8,
    }));

    fireEvent.click(ch2Flyweight, { clientX: 120, clientY: 42 });
    const ch2Textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="ch_2"] textarea[data-mm-outline-input="true"]',
    )!;
    expect(globalThis.document.activeElement).toBe(ch2Textarea);
    expect(ch2Textarea.selectionStart).toBe(8);
    expect(ch2Textarea.selectionEnd).toBe(8);
    delete docWithCaret.caretPositionFromPoint;

    // 3. WebKit/Blink caretRangeFromPoint path
    const ch3Flyweight = container.querySelector<HTMLDivElement>(
      '[data-node-id="ch_3"] [data-outline-flyweight="true"]',
    )!;
    const ch3TextNode = ch3Flyweight.querySelector('span')!.firstChild!;
    const hitRange = document.createRange();
    hitRange.setStart(ch3TextNode, 5);
    hitRange.collapse(true);
    docWithCaret.caretRangeFromPoint = vi.fn(() => hitRange);

    expect(resolveOutlineCaretOffsetFromPoint(ch3Flyweight, 'Chapter Three Integrals', 90, 70)).toBe(5);
    fireEvent.click(ch3Flyweight, { clientX: 90, clientY: 70 });
    const ch3Textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="ch_3"] textarea[data-mm-outline-input="true"]',
    )!;
    expect(ch3Textarea.selectionStart).toBe(5);
    delete docWithCaret.caretRangeFromPoint;
  });
});

describe('Wave 2 SOTA Track 5: Alt+Shift+ArrowUp/Down Sibling Reorder, Alt+0..5 Level Fold & IME Guard', () => {
  it('reorders entire sibling subtree via Alt+Shift+ArrowDown/ArrowUp while preserving focus and selectionStart/selectionEnd, and blocks during IME composition', () => {
    const store = mountStore(makeRichHierarchyDoc(), { focusedNodeId: 'ch_2' });

    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <OutlineView keymap="deep-student" descriptionPreview="full" />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const getTopBranchIds = () => store.getState().document.root.children.map((c) => c.id);
    expect(getTopBranchIds()).toEqual(['ch_1', 'ch_2', 'ch_3']);

    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="ch_2"] textarea[data-mm-outline-input="true"]',
    )!;
    expect(textarea).toBeTruthy();
    textarea.setSelectionRange(3, 11);

    // Chinese IME composing (isComposing: true or keyCode: 229) MUST NOT trigger sibling move
    fireEvent.keyDown(textarea, {
      key: 'ArrowDown',
      altKey: true,
      shiftKey: true,
      isComposing: true,
    });
    fireEvent.keyDown(textarea, {
      key: 'ArrowDown',
      altKey: true,
      shiftKey: true,
      keyCode: 229,
    });
    expect(getTopBranchIds()).toEqual(['ch_1', 'ch_2', 'ch_3']);

    // Real Alt+Shift+ArrowDown moves ch_2 (and its child sec_2_1) after ch_3
    fireEvent.keyDown(textarea, {
      key: 'ArrowDown',
      altKey: true,
      shiftKey: true,
    });
    expect(getTopBranchIds()).toEqual(['ch_1', 'ch_3', 'ch_2']);
    expect(store.getState().focusedNodeId).toBe('ch_2');

    const movedTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="ch_2"] textarea[data-mm-outline-input="true"]',
    )!;
    expect(globalThis.document.activeElement).toBe(movedTextarea);
    expect(movedTextarea.selectionStart).toBe(3);
    expect(movedTextarea.selectionEnd).toBe(11);

    // Alt+Shift+ArrowUp moves ch_2 back up before ch_3 and then before ch_1
    fireEvent.keyDown(movedTextarea, {
      key: 'ArrowUp',
      altKey: true,
      shiftKey: true,
    });
    expect(getTopBranchIds()).toEqual(['ch_1', 'ch_2', 'ch_3']);

    fireEvent.keyDown(movedTextarea, {
      key: 'ArrowUp',
      altKey: true,
      shiftKey: true,
    });
    expect(getTopBranchIds()).toEqual(['ch_2', 'ch_1', 'ch_3']);
    expect(movedTextarea.selectionStart).toBe(3);
    expect(movedTextarea.selectionEnd).toBe(11);
  });

  it('folds tree to depth 1..5 via Alt+1..5 (including macOS Digit code) and expands all via Alt+0 while lifting hidden focus safely', () => {
    const store = mountStore(makeRichHierarchyDoc(), { focusedNodeId: 'leaf_deep' });

    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <OutlineView keymap="deep-student" descriptionPreview="full" />
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const deepInput = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="leaf_deep"] textarea[data-mm-outline-input="true"]',
    )!;
    expect(deepInput).toBeTruthy();

    // IME composition blocks Alt+1
    fireEvent.keyDown(deepInput, {
      key: '1',
      code: 'Digit1',
      altKey: true,
      keyCode: 229,
    });
    expect(store.getState().document.root.children[0]!.collapsed).toBeFalsy();

    // Alt+1 collapses level 1 branches and lifts focus from depth-4 leaf_deep up to visible ch_1
    fireEvent.keyDown(deepInput, {
      key: '¡', // macOS Option+1 symbol with Digit1 physical code
      code: 'Digit1',
      altKey: true,
    });
    const rootAfterAlt1 = store.getState().document.root;
    expect(rootAfterAlt1.children[0]!.collapsed).toBe(true);
    expect(rootAfterAlt1.children[1]!.collapsed).toBe(true);
    expect(store.getState().focusedNodeId).toBe('ch_1');

    // Alt+2 expands depth 1 and collapses depth 2 (sec_1_1)
    const ch1Input = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="ch_1"] textarea[data-mm-outline-input="true"]',
    )!;
    fireEvent.keyDown(ch1Input, {
      key: '2',
      code: 'Digit2',
      altKey: true,
    });
    const rootAfterAlt2 = store.getState().document.root;
    expect(rootAfterAlt2.children[0]!.collapsed).toBe(false);
    expect(rootAfterAlt2.children[0]!.children[0]!.collapsed).toBe(true);

    // Alt+0 expands the entire tree
    fireEvent.keyDown(ch1Input, {
      key: '0',
      code: 'Digit0',
      altKey: true,
    });
    const rootAfterAlt0 = store.getState().document.root;
    expect(rootAfterAlt0.children[0]!.children[0]!.collapsed).toBe(false);
    expect(rootAfterAlt0.children[0]!.children[0]!.children[0]!.collapsed).toBe(false);
    expect(container.querySelector('[data-node-id="leaf_deep"]')).toBeTruthy();
  });
});

describe('Wave 2 SOTA Track 5: Dual-Mode Switching Continuity Zero-Race Hardening', () => {
  it('auto-expands collapsed ancestor chain without polluting undo history, centers virtual window, and focuses target row with saved caret', () => {
    const store = mountStore(makeVirtualizedCollapsedDoc(220), {
      focusedNodeId: 'b_150_target',
    });
    const outlineRef = React.createRef<OutlineViewHandle>();

    // Simulate MindMap -> Outline switch with saved resume caret at offset 12..18
    prepareOutlineResume('b_150_target', {
      nodeId: 'b_150_target',
      caret: 12,
      selectionEnd: 18,
    });
    expect(store.getState().history.past).toHaveLength(0);

    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <div style={{ height: 600, width: 800 }}>
            <OutlineView
              ref={outlineRef}
              initialScrollTop={null}
              keymap="deep-student"
              descriptionPreview="full"
            />
          </div>
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    // Both collapsed ancestors (b_150 and b_150_mid) were automatically unfolded with skipHistory: true
    const branch150 = store.getState().document.root.children[149]!;
    expect(branch150.collapsed).toBe(false);
    expect(branch150.children[0]!.collapsed).toBe(false);
    expect(store.getState().history.past).toHaveLength(0);

    // Virtual window scrolled away from 0 to center around b_150_target (~index 152)
    expect(outlineRef.current!.getScrollTop()).toBeGreaterThan(3500);

    // Target row is mounted inside the virtual window, focused, and restored selection [12, 18]
    const targetTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="b_150_target"] textarea[data-mm-outline-input="true"]',
    )!;
    expect(targetTextarea).toBeTruthy();
    expect(globalThis.document.activeElement).toBe(targetTextarea);
    expect(targetTextarea.selectionStart).toBe(12);
    expect(targetTextarea.selectionEnd).toBe(18);

    // Round-trip capture preserves exact selection range
    expect(captureOutlineResumePoint(targetTextarea)).toEqual({
      nodeId: 'b_150_target',
      caret: 12,
      selectionEnd: 18,
    });
  });

  it('preserves historical initialScrollTop without letting initial mount scrollOffset = 0 overwrite it', () => {
    const store = mountStore(makeVirtualizedCollapsedDoc(220), {
      focusedNodeId: 'b_70',
    });
    const outlineRef = React.createRef<OutlineViewHandle>();

    // Row b_70 is at offset 60 + 69 * 28 = 1992px, which is already inside [1820, 1820 + 600]
    render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <div style={{ height: 600, width: 800 }}>
            <OutlineView
              ref={outlineRef}
              initialScrollTop={1820}
              keymap="deep-student"
              descriptionPreview="full"
            />
          </div>
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    expect(outlineRef.current!.getScrollTop()).toBe(1820);
    // Subsequent MindMapContentView rAF calling scrollFocusedIntoView keeps 1820 intact
    outlineRef.current!.scrollFocusedIntoView();
    expect(outlineRef.current!.getScrollTop()).toBe(1820);

    // ensureOutlineFocusTargetVisible also exits viewRootId if focus target is outside zoomed branch
    store.getState().setViewRootId('b_10');
    const resolved = ensureOutlineFocusTargetVisible(store, 'b_70');
    expect(resolved).toBe('b_70');
    expect(store.getState().viewRootId).toBeNull();
  });

  it('pins non-focused note editing rows across virtualized scrolling, flushes dirty drafts on filter unmount, guards post-IME Enter, and prevents bottom-left drop teleport to index 0', () => {
    // 1. 底部左移反缩进拖拽绝不越界到 level=0 / index=0
    const hierarchyDoc = makeRichHierarchyDoc();
    const flatNodes = flattenOutlineTree(hierarchyDoc.root);
    const flatNodeById = new Map(flatNodes.map((f) => [f.id, f]));
    const flatNodeIndexById = new Map(flatNodes.map((f, idx) => [f.id, idx]));
    const dropCtx = { flatNodes, flatNodeById, flatNodeIndexById };

    // sec_3_1 位于整张大纲最末行（level=2），将 sec_1_1 拖到其 after 并大幅左移 -90px 反缩进
    const projected = computeOutlineProjectedLevel('sec_1_1', 'sec_3_1', 'after', -90, dropCtx);
    expect(projected).toBe(1);
    const dropRes = resolveOutlineDropTarget({
      docRoot: hierarchyDoc.root,
      scopeRootId: 'root',
      sourceId: 'sec_1_1',
      targetId: 'sec_3_1',
      pos: 'after',
      offsetX: -90,
      ctx: dropCtx,
    });
    // 必须落到 root 末尾（ch_3 之后，index = 3），绝不能瞬移到顶部 index = 0
    expect(dropRes).toEqual({ parentId: 'root', index: 3 });

    // 2. 虚拟化大纲中点击非聚焦行的备注：自动晋升焦点 + 钉住 editingNoteNodeId + 过滤卸载自动保存草稿
    const largeDoc = makeVirtualizedCollapsedDoc(220);
    largeDoc.root.children[4]!.note = 'Initial Note On Branch 5';
    const store = mountStore(largeDoc, { focusedNodeId: 'b_1' });

    let nowMs = 5000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const { container } = render(
      <MindMapStoreContext.Provider value={store}>
        <MindMapActiveContext.Provider value={{ isActive: true, resourceId: null }}>
          <div style={{ height: 500, width: 460 }}>
            <OutlineView keymap="deep-student" descriptionPreview="full" />
          </div>
        </MindMapActiveContext.Provider>
      </MindMapStoreContext.Provider>,
    );

    const noteDisplay = container.querySelector<HTMLElement>('[data-node-id="b_5"] .node-note')!;
    expect(noteDisplay).toBeTruthy();
    fireEvent.click(noteDisplay);
    expect(store.getState().focusedNodeId).toBe('b_5');
    expect(store.getState().editingNoteNodeId).toBe('b_5');

    const noteTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="b_5"] textarea.node-note-input',
    )!;
    expect(noteTextarea).toBeTruthy();
    fireEvent.change(noteTextarea, { target: { value: 'Unsaved Draft Before Filter Unmount' } });

    // 开启仅匹配项搜索过滤使 b_5 直接从 DOM 卸载（无 blur 触发），unmount cleanup 必须幂等落盘备注草稿
    act(() => {
      store.setState({
        searchQuery: 'Branch 200',
        searchResults: ['b_200'],
        searchFilterMode: true,
      });
    });
    expect(container.querySelector('[data-node-id="b_5"]')).toBeNull();
    expect(store.getState().document.root.children[4]!.note).toBe(
      'Unsaved Draft Before Filter Unmount',
    );
    expect(store.getState().editingNoteNodeId).toBeNull();

    // 3. 120Hz WebKit compositionend 后 40ms 内的尾随 Enter 不得误拆分节点
    act(() => {
      store.setState({
        searchQuery: '',
        searchResults: [],
        searchFilterMode: false,
        focusedNodeId: 'b_2',
      });
    });
    const b2Input = container.querySelector<HTMLTextAreaElement>(
      '[data-node-id="b_2"] textarea[data-mm-outline-input="true"]',
    )!;
    expect(b2Input).toBeTruthy();
    const childCountBeforeIme = store.getState().document.root.children.length;
    fireEvent.compositionStart(b2Input);
    fireEvent.compositionEnd(b2Input);
    nowMs = 5040;
    fireEvent.keyDown(b2Input, { key: 'Enter' });
    expect(store.getState().document.root.children.length).toBe(childCountBeforeIme);

    // 4. 超过 8 层深度时缩进封顶并展示紧凑层级徽章，避免窄分屏挤压成一字竖排
    let deepCursor: MindMapNode = { id: 'deep_11', text: 'Depth 11 Content', children: [] };
    for (let lvl = 10; lvl >= 1; lvl -= 1) {
      deepCursor = { id: `deep_${lvl}`, text: `Depth ${lvl}`, children: [deepCursor] };
    }
    act(() => {
      store.getState().setDocument({
        version: '1.0',
        root: { id: 'root', text: 'Deep Root', children: [deepCursor] },
        meta: { createdAt: '2026-12-07T00:00:00.000Z' },
      });
    });
    const deepControls = container.querySelector<HTMLElement>(
      '[data-node-id="deep_11"] .node-left-controls',
    )!;
    expect(deepControls).toBeTruthy();
    expect(deepControls.style.paddingLeft).toContain(`* var(--mm-indent-width`);
    expect(deepControls.style.paddingLeft).toContain(`${MAX_VISUAL_OUTLINE_LEVEL} *`);
    const deepBadge = container.querySelector('[data-node-id="deep_11"] [data-testid="outline-deep-level-badge"]');
    expect(deepBadge?.textContent).toBe('L11');

    nowSpy.mockRestore();
  });
});
