import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from '@milkdown/prose/state';
import { EditorView } from '@milkdown/prose/view';
import { history, undoDepth } from '@milkdown/prose/history';
import type { Crepe } from '@milkdown/crepe';
import { resolveHandleX } from '../blockDrop';
import { useCrepeBlockDrag } from '../hooks/useCrepeBlockDrag';
import { dragSourcePlugin } from '../plugins/blockSelection/dragSource';
import { BlockRangeSelection } from '../plugins/blockSelection/range';
import { blockTargetsAtY, resolveBlockSelection } from '../blockTarget';
import { bullet, doc, item, p, textPos, wrap } from './blockCommandFixtures';

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

function setup() {
  const original = doc(wrap('callout', bullet(item(p('a')), item(p('b')), item(p('c')))), p('outside'));
  const wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  const view = new EditorView(wrapper, {
    state: EditorState.create({ doc: original, plugins: [history(), dragSourcePlugin()],
      selection: TextSelection.create(original, textPos(original, 'b')) }),
    dispatchTransaction(tr) { view.updateState(view.state.apply(tr)); },
    handleScrollToSelection: () => true,
  });
  const rect = (top: number) => ({ x: 20, y: top, top, bottom: top + 30, left: 20, right: 300, width: 280, height: 30, toJSON() {} });
  original.descendants((node, pos) => {
    const dom = view.nodeDOM(pos);
    if (!(dom instanceof HTMLElement)) return;
    const y = node.textContent === 'a' ? 10 : node.textContent === 'b' ? 60 : node.textContent === 'c' ? 110 : 160;
    vi.spyOn(dom, 'getBoundingClientRect').mockReturnValue(rect(y));
  });
  const handle = document.createElement('div');
  handle.className = 'milkdown-block-handle';
  vi.spyOn(handle, 'getBoundingClientRect').mockReturnValue(rect(60));
  wrapper.appendChild(handle);
  wrapper.setPointerCapture = vi.fn();
  wrapper.hasPointerCapture = vi.fn(() => false);
  const indicator = document.createElement('div');
  wrapper.appendChild(indicator);
  const crepe = { editor: { action: (action: (ctx: unknown) => void) => action({ get: () => view }) } } as unknown as Crepe;
  const options = { crepeRef: { current: crepe }, wrapperRef: { current: wrapper },
    containerRef: { current: wrapper }, dropIndicatorRef: { current: indicator } };
  const hook = renderHook(() => useCrepeBlockDrag(options));
  const pointer = (x: number, y: number) => ({ target: handle, clientX: x, clientY: y,
    pointerId: 1, button: 0, preventDefault: vi.fn(), stopPropagation: vi.fn() }) as unknown as React.PointerEvent;
  const start = () => {
    act(() => hook.result.current.handlers.onPointerDown(pointer(10, 75)));
    act(() => hook.result.current.handlers.onPointerMove(pointer(25, 75)));
  };
  const dispose = () => { hook.unmount(); view.destroy(); };
  return { original, view, hook, pointer, start, dispose, indicator };
}

describe('nested block drag wiring', () => {
  it('only projects coordinates in this editor’s handle gutter', () => {
    const { view, dispose } = setup();
    const shell = view.dom.parentElement!;
    const overlay = document.createElement('aside');
    shell.appendChild(overlay);
    vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(90, 25, 300, 200));
    expect(resolveHandleX(view, 69, 50, shell)).toBe(96);
    expect(resolveHandleX(view, 25, 50, shell)).toBeNull();
    expect(resolveHandleX(view, 69, 20, shell)).toBeNull();
    expect(resolveHandleX(view, 69, 50, overlay)).toBeNull();
    expect(resolveHandleX(view, 69, 50, document.body)).toBeNull();
    expect(resolveHandleX(view, 131, 50, view.dom)).toBe(131);
    dispose();
  });

  it.each(['Backspace', 'Delete', 'z', 'x', 'Enter'])('cancels on %s without editing or undoing prior changes', key => {
    const { view, original, start, hook, pointer, dispose } = setup();
    start();
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ctrlKey: key === 'z' });
    act(() => { view.dom.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(hook.result.current.dragState).toBeNull();
    expect(document.querySelector('.crepe-drag-ghost')).toBeNull();
    act(() => hook.result.current.handlers.onPointerUp(pointer(25, 139)));
    expect(view.state.doc).toBe(original);
    expect(undoDepth(view.state)).toBe(0);
    dispose();
  });

  it('cancels a drag only when the wrapper loses capture of the active pointer', () => {
    const { view, original, start, hook, dispose } = setup();
    const wrapper = view.dom.parentElement!;
    const loseCapture = (target: Element, pointerId: number) => act(() => {
      target.dispatchEvent(Object.assign(new Event('lostpointercapture', { bubbles: true }), { pointerId }));
    });
    try {
      start();
      loseCapture(view.dom, 1);
      loseCapture(wrapper, 2);
      expect(hook.result.current.dragState).not.toBeNull();
      loseCapture(wrapper, 1);
      expect(hook.result.current.dragState).toBeNull();
      expect(view.state.doc).toBe(original);
    } finally {
      dispose();
    }
  });

  it('releases the drag on composition start without blocking IME', () => {
    const { view, original, start, hook, dispose } = setup();
    start();
    const event = new CompositionEvent('compositionstart', { bubbles: true, cancelable: true });
    act(() => { view.dom.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(hook.result.current.dragState).toBeNull();
    expect(view.state.doc).toBe(original);
    dispose();
  });

  it('uses the same nested item from handle hit-testing through pointer-up movement', () => {
    const { original, view, hook, pointer, start, dispose } = setup();
    expect(blockTargetsAtY(view, 75)?.nodes[0].textContent).toBe('b');
    start();
    expect(hook.result.current.dragState?.sourceTarget.type).toBe('list_item');
    expect(hook.result.current.dragState?.sourceTarget.depth).toBe(3);
    act(() => hook.result.current.handlers.onPointerMove(pointer(25, 139)));
    act(() => hook.result.current.handlers.onPointerUp(pointer(25, 139)));
    expect(view.state.doc.eq(doc(wrap('callout', bullet(item(p('a')), item(p('c')), item(p('b')))), p('outside')))).toBe(true);
    expect(undoDepth(view.state)).toBe(1);
    expect(view.state.doc.textContent.length).toBe(original.textContent.length);
    dispose();
  });

  it('document edits during drag invalidate the captured source instead of moving a new node', () => {
    const { view, hook, pointer, start, dispose, indicator } = setup();
    start();
    expect(hook.result.current.dragState).not.toBeNull();
    view.dispatch(view.state.tr.insertText('changed', textPos(view.state.doc, 'a')));
    const changed = view.state.doc;
    act(() => hook.result.current.handlers.onPointerMove(pointer(25, 139)));
    expect(indicator.dataset.visible).toBeUndefined();
    act(() => hook.result.current.handlers.onPointerUp(pointer(25, 139)));
    expect(view.state.doc).toBe(changed);
    dispose();
  });

  it('Escape cancels a nested drag without document history', () => {
    const { view, original, hook, start, dispose } = setup();
    start();
    expect(hook.result.current.dragState).not.toBeNull();
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(hook.result.current.dragState).toBeNull();
    expect(view.state.doc).toBe(original);
    expect(undoDepth(view.state)).toBe(0);
    dispose();
  });

  it('uses the final pointer-up coordinates even before the next animation frame', () => {
    const { view, hook, pointer, start, dispose } = setup();
    start();
    act(() => hook.result.current.handlers.onPointerUp(pointer(25, 139)));
    expect(view.state.doc.textContent).toBe('acboutside');
    expect(undoDepth(view.state)).toBe(1);
    dispose();
  });

  it('ignores other pointers and restores selection, cursor and preview on cancellation', () => {
    const { view, hook, pointer, start, dispose } = setup();
    document.body.style.cursor = 'text';
    const selection = view.state.selection;
    start();
    expect(document.querySelector('.crepe-drag-ghost')).not.toBeNull();
    act(() => hook.result.current.handlers.onPointerUp({ ...pointer(25, 139), pointerId: 2 }));
    expect(hook.result.current.dragState).not.toBeNull();
    act(() => { window.dispatchEvent(Object.assign(new Event('pointercancel'), { pointerId: 1 })); });
    expect(document.querySelector('.crepe-drag-ghost')).toBeNull();
    expect(document.body.style.cursor).toBe('text');
    document.body.style.removeProperty('cursor');
    expect(view.state.selection.eq(selection)).toBe(true);
    expect(undoDepth(view.state)).toBe(0);
    expect(hook.result.current.dragState).toBeNull();
    dispose();
  });

  it('a selected range of sibling items is consumed by the actual drag entry point', () => {
    const { view, original, hook, pointer, start, dispose } = setup();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(original,
      textPos(original, 'a'), textPos(original, 'b') + 1)));
    const range = resolveBlockSelection(view)!;
    view.dispatch(view.state.tr.setSelection(BlockRangeSelection.create(original,
      range.pos, range.to, textPos(original, 'a'))));
    start();
    const ghost = document.querySelector('.crepe-drag-ghost')!;
    expect(ghost.getAttribute('data-count')).toBe('2');
    expect(view.dom.querySelectorAll('.ds-drag-source')).toHaveLength(2);
    expect(ghost.querySelector('.ProseMirror')?.textContent).toBe('ab');
    expect(hook.result.current.dragState?.sourceTarget.nodes.map((node) => node.textContent)).toEqual(['a', 'b']);
    act(() => hook.result.current.handlers.onPointerMove(pointer(25, 139)));
    act(() => hook.result.current.handlers.onPointerUp(pointer(25, 139)));
    expect(view.state.doc.textContent).toBe('caboutside');
    expect(view.dom.querySelector('.ds-drag-source')).toBeNull();
    expect(undoDepth(view.state)).toBe(1);
    dispose();
  });
});
