import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { TouchEvent } from 'react';
import type { ReactFlowInstance } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useCanvasEditAutoZoom,
  useCanvasTouchToolbar,
  type UseCanvasTouchToolbarOptions,
} from '../CanvasBottomControls';
import { createMindMapStore } from '../../../store';
import { useCanvasPointerHandlers } from '../hooks/useCanvasPointerHandlers';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function toolbarOptions(canvas: HTMLDivElement): UseCanvasTouchToolbarOptions {
  return {
    canvasContainerRef: { current: canvas },
    reactFlowInstance: {
      getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
      setViewport: vi.fn(),
    } as unknown as ReactFlowInstance,
    storeApi: createMindMapStore(),
    isCanvasActive: true,
    isCoarsePointer: true,
    reciteMode: false,
    associatingFromId: null,
    isDragging: false,
    focusedNodeId: 'editing',
    selectionLength: 1,
    editingNodeId: null,
    editingNoteNodeId: null,
    prevFocusedNodeIdRef: { current: null },
  };
}

describe('touch gestures', () => {
  const target = document.createElement('div');
  target.className = 'react-flow__node';
  target.dataset.id = 'editing';
  function touch(type: string, count = 1) {
    return {
      type,
      target,
      touches: Array.from({ length: count }, (_, identifier) => ({
        clientX: 64, clientY: 50, identifier, target: identifier ? document.body : target,
      })),
      cancelable: true,
      preventDefault: vi.fn(),
    } as unknown as TouchEvent;
  }

  it('leaves a manually panned viewport intact after an outline round trip, until the next selection', () => {
    vi.useFakeTimers();
    const canvas = document.createElement('div');
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 390, 752);
    const toolbar = document.createElement('div');
    toolbar.className = 'mm-mobile-node-toolbar';
    canvas.appendChild(toolbar);
    const options = toolbarOptions(canvas);
    options.reactFlowInstance.getNode = () => undefined;
    options.reactFlowInstance.flowToScreenPosition = point => point;
    const { rerender } = renderHook((id: string) => useCanvasTouchToolbar({
      ...options, restoreViewport: true, focusedNodeId: id,
      focusedLayoutNode: { id, position: { x: 12, y: -438 }, width: 140, height: 36, data: {} },
    }), { initialProps: 'editing' });
    act(() => vi.advanceTimersToNextFrame());
    rerender('editing');
    act(() => vi.advanceTimersToNextFrame());
    expect(options.reactFlowInstance.setViewport).not.toHaveBeenCalled();
    rerender('other');
    act(() => vi.advanceTimersToNextFrame());
    expect(options.reactFlowInstance.setViewport).toHaveBeenCalledWith(
      { x: 0, y: 450, zoom: 1 }, expect.anything(),
    );
  });

  it('reveals a dropped node and its collapse control using final layout even when it is culled', async () => {
    const canvas = document.createElement('div');
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 360, 800);
    const bar = document.createElement('div');
    bar.className = 'mm-mobile-node-toolbar';
    Object.defineProperty(bar, 'offsetHeight', { value: 56 });
    canvas.appendChild(bar);
    const options = toolbarOptions(canvas);
    options.reactFlowInstance.getNode = () => undefined;
    options.reactFlowInstance.flowToScreenPosition = point => point;
    options.focusedLayoutNode = {
      id: 'editing', type: 'branchNode', position: { x: 460, y: 740 }, width: 140, height: 36,
      data: { hasChildren: true, sourcePosition: 'right' },
    };
    const { result, rerender } = renderHook(
      (selectionLength: number) => useCanvasTouchToolbar({ ...options, selectionLength }),
      { initialProps: 0 },
    );
    expect(result.current.showMobileToolbar).toBe(false);
    rerender(1);
    await waitFor(() => expect(options.reactFlowInstance.setViewport).toHaveBeenCalledWith(
      { x: -276, y: -44, zoom: 1 }, expect.anything(),
    ));
  });

  it('reveals a restored multi-selection once and closes its toolbar on association selection', () => {
    vi.useFakeTimers();
    const canvas = document.createElement('div');
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 360, 390);
    const bar = document.createElement('div');
    bar.className = 'mm-mobile-selection-toolbar';
    Object.defineProperty(bar, 'offsetHeight', { value: 58 });
    canvas.appendChild(bar);
    const options = toolbarOptions(canvas);
    options.storeApi.setState({ currentView: 'mindmap', selection: ['b', 'a'], focusedNodeId: null });
    options.reactFlowInstance.flowToScreenPosition = point => point;
    const layouts = new Map(['a', 'b'].map((id, i) => [id, {
      id, position: { x: 100, y: 450 + 60 * i }, width: 120, height: 36, data: {},
    }]));
    const { result, rerender } = renderHook((association: string | null) => useCanvasTouchToolbar({
      ...options, selectionLength: 2, focusedNodeId: null, selectedAssociationId: association,
      touchMultiSelectMode: options.storeApi.getState().touchMultiSelectMode,
      layoutNodeById: new Map(layouts),
    }), { initialProps: null as string | null });
    expect(options.storeApi.getState().touchMultiSelectMode).toBe(true);
    rerender(null);
    act(() => vi.advanceTimersToNextFrame());
    expect(result.current.showSelectionToolbar).toBe(true);
    expect(options.reactFlowInstance.setViewport).toHaveBeenCalledWith(
      { x: 0, y: -226, zoom: 1 }, expect.anything(),
    );
    rerender(null);
    act(() => vi.advanceTimersToNextFrame());
    expect(options.reactFlowInstance.setViewport).toHaveBeenCalledOnce();
    rerender('association');
    expect(result.current.showSelectionToolbar).toBe(false);
    expect(options.storeApi.getState().touchMultiSelectMode).toBe(false);
  });

  it('keeps the whole group above the toolbar after a drag and an undo that retains focus', () => {
    vi.useFakeTimers();
    const canvas = document.createElement('div');
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 844, 390);
    const bar = document.createElement('div');
    bar.className = 'mm-mobile-selection-toolbar';
    Object.defineProperty(bar, 'offsetHeight', { value: 58 });
    canvas.appendChild(bar);
    const options = toolbarOptions(canvas);
    const ids = ['a', 'b', 'c', 'd'];
    options.storeApi.setState({ currentView: 'mindmap', selection: ids, touchMultiSelectMode: true });
    options.reactFlowInstance.getNode = () => undefined;
    options.reactFlowInstance.flowToScreenPosition = point => point;
    const { rerender } = renderHook(({ top, dragging }) => {
      const layouts = new Map(ids.map((id, i) => [id, {
        id, position: { x: 100, y: top + 60 * i }, width: 120, height: 36, data: {},
      }]));
      return useCanvasTouchToolbar({
        ...options, touchMultiSelectMode: true, selectionLength: 4, focusedNodeId: 'b',
        focusedLayoutNode: layouts.get('b'), layoutNodeById: layouts, isDragging: dragging,
      });
    }, { initialProps: { top: 170, dragging: true } });
    rerender({ top: 170, dragging: false });
    act(() => vi.advanceTimersToNextFrame());
    expect(options.reactFlowInstance.setViewport).toHaveBeenLastCalledWith(
      { x: 0, y: -66, zoom: 1 }, expect.anything(),
    );
    rerender({ top: 180, dragging: false });
    act(() => vi.advanceTimersToNextFrame());
    expect(options.reactFlowInstance.setViewport).toHaveBeenLastCalledWith(
      { x: 0, y: -76, zoom: 1 }, expect.anything(),
    );
  });

  it('reveals a new summary and its wider editor without panning on initial load or a label update', () => {
    const canvas = document.createElement('div');
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 360, 800);
    const pill = document.createElement('div');
    pill.className = 'mm-mn5-summary-pill';
    pill.dataset.summaryId = 'new';
    pill.getBoundingClientRect = () => new DOMRect(380, 300, 100, 44);
    const input = document.createElement('input');
    pill.appendChild(input);
    canvas.appendChild(pill);
    const options = toolbarOptions(canvas);
    const old = { id: 'old', label: '一', parentId: 'root', startChildId: 'a', endChildId: 'b' };
    const next = { ...old, id: 'new', startChildId: 'c', endChildId: 'd' };
    const { rerender } = renderHook((summaries: typeof old[]) =>
      useCanvasTouchToolbar({ ...options, selectionLength: 2, summaries }),
    { initialProps: [old] });
    const { setViewport } = options.reactFlowInstance;
    expect(setViewport).not.toHaveBeenCalled();
    rerender([old, next]);
    expect(setViewport).toHaveBeenCalledWith({ x: -132, y: 0, zoom: 1 });
    pill.getBoundingClientRect = () => new DOMRect(248, 300, 150, 44);
    options.reactFlowInstance.getViewport = () => ({ x: -132, y: 0, zoom: 1 });
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(setViewport).toHaveBeenLastCalledWith({ x: -182, y: 0, zoom: 1 });
    rerender([old, { ...next, label: '二' }]);
    expect(setViewport).toHaveBeenCalledTimes(2);
  });

  it('anchors the selected branch on collapse and expansion instead of moving it to opposite screen edges', () => {
    vi.useFakeTimers();
    const canvas = document.createElement('div');
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 360, 800);
    const bar = document.createElement('div');
    bar.className = 'mm-mobile-node-toolbar';
    canvas.appendChild(bar);
    const options = toolbarOptions(canvas);
    const flow = options.reactFlowInstance;
    flow.getNode = () => undefined;
    flow.flowToScreenPosition = point => ({ x: point.x, y: point.y + flow.getViewport().y });
    const { rerender } = renderHook((collapsed: boolean) => useCanvasTouchToolbar({
      ...options,
      focusedLayoutNode: {
        id: 'editing', type: 'branchNode', position: { x: 100, y: collapsed ? -600 : 360 },
        width: 140, height: 36, data: { collapsed, hasChildren: true },
      },
    }), { initialProps: false });
    act(() => vi.advanceTimersToNextFrame());
    expect(flow.setViewport).not.toHaveBeenCalled();
    rerender(true);
    act(() => vi.advanceTimersToNextFrame());
    expect(flow.setViewport).toHaveBeenCalledWith(
      { x: 0, y: 960, zoom: 1 }, expect.objectContaining({ interpolate: 'linear' }),
    );
    flow.getViewport = () => ({ x: 0, y: 960, zoom: 1 });
    rerender(false);
    act(() => vi.advanceTimersToNextFrame());
    expect(flow.setViewport).toHaveBeenLastCalledWith({ x: 0, y: 0, zoom: 1 }, expect.anything());
  });

  function renderPointerHandlers({ storeApi, prevFocusedNodeIdRef }: UseCanvasTouchToolbarOptions, onFitView?: () => void, reactFlowInstance?: ReactFlowInstance) {
    return renderHook(() => useCanvasPointerHandlers({
      root: storeApi.getState().document.root, storeApi, prevFocusedNodeIdRef, onFitView, reactFlowInstance,
      isCoarsePointer: true, reciteMode: false, rfMeasuredRef: { current: new Map() },
      openNodeContextMenu: vi.fn(), closeContextMenu: vi.fn(),
      assoc: {
        associatingFromId: null, clearAssociationMode: vi.fn(),
        setSelectedAssociationId: vi.fn(), setEditingAssociationId: vi.fn(),
      },
      touch: {
        suppressNodeClickRef: { current: false }, cancelLongPress: vi.fn(),
        suppressNextNodeClick: vi.fn(), openMobileNodeActions: vi.fn(),
      },
    }));
  }

  it('keeps the tapped topic under the finger when zooming back from an overview', () => {
    const options = toolbarOptions(target);
    const flow = options.reactFlowInstance;
    flow.getViewport = () => ({ x: 80, y: 100, zoom: 0.5 });
    flow.getZoom = () => 0.5;
    const { result } = renderPointerHandlers(options, undefined, flow);
    const tap = () => result.current.onNodeClick({} as React.MouseEvent, {
      id: 'a', position: { x: 200, y: 180 }, data: {}, measured: { width: 100, height: 40 },
    });
    tap();
    expect(flow.setViewport).toHaveBeenCalledWith({ x: -45, y: 0, zoom: 1 });
    expect(options.storeApi.getState()).toMatchObject({ selection: ['a'], editingNodeId: null });
    flow.getZoom = () => 1;
    tap();
    expect(options.storeApi.getState().editingNodeId).toBe('a');
  });

  it('toggles selections without editing, then waits for an explicit move target', () => {
    const options = toolbarOptions(target);
    const { storeApi } = options;
    const moveTouchSelectionTo = vi.fn(() => false);
    storeApi.setState({ currentView: 'mindmap', viewRootId: 'scope', moveTouchSelectionTo });
    storeApi.getState().setTouchMultiSelectMode(true);
    const { result } = renderPointerHandlers(options);
    const click = (id: string) => result.current.onNodeClick(
      {} as React.MouseEvent, { id, data: {}, position: { x: 0, y: 0 } },
    );
    click(storeApi.getState().document.root.id);
    click('scope');
    expect(storeApi.getState().selection).toEqual([]);
    click('a');
    click('b');
    click('a');
    expect(storeApi.getState().selection).toEqual(['b']);
    const stopPropagation = vi.fn();
    result.current.onDoubleClickCapture({ target, stopPropagation } as unknown as React.MouseEvent);
    expect(stopPropagation).toHaveBeenCalledOnce();
    click('b');
    expect(storeApi.getState()).toMatchObject({ selection: [], editingNodeId: null, focusedNodeId: null });
    click('a');
    storeApi.getState().setTouchMoveTargetPending(true);
    result.current.onPaneClick();
    click('scope');
    expect(moveTouchSelectionTo).toHaveBeenCalledExactlyOnceWith('scope');
    expect(storeApi.getState().selection).toEqual(['a']);
    storeApi.getState().setTouchMoveTargetPending(false);
    result.current.onPaneClick();
    expect(storeApi.getState()).toMatchObject({ selection: [], touchMultiSelectMode: true });
  });

  it('keeps the single-node menu closed while long pressing in multi-select mode', () => {
    vi.useFakeTimers();
    const options = { ...toolbarOptions(target), touchMultiSelectMode: true };
    const { result } = renderHook(() => useCanvasTouchToolbar(options));
    act(() => {
      result.current.handleContainerTouchStart(touch('touchstart'));
      vi.advanceTimersByTime(800);
    });
    expect(result.current.showMobileToolbar).toBe(false);
    expect(result.current.mobileToolbarPanel).toBeNull();
  });

  it('fits on a touch double tap in the pane without taking over mouse, mixed or selection gestures', () => {
    const options = toolbarOptions(target);
    const fit = vi.fn();
    const { result } = renderPointerHandlers(options, fit);
    const pane = document.createElement('div');
    pane.className = 'react-flow__pane';
    const double = (first: Element, pointerType = 'touch') => {
      for (const el of [first, pane]) {
        result.current.onTouchPointerDownCapture({ target: el, pointerType, isPrimary: true } as React.PointerEvent);
      }
      result.current.onDoubleClickCapture({ target: pane } as unknown as React.MouseEvent);
    };
    double(pane, 'mouse');
    double(target);
    expect(fit).not.toHaveBeenCalled();
    double(pane);
    expect(fit).toHaveBeenCalledOnce();
    options.storeApi.getState().setTouchMultiSelectMode(true);
    double(pane);
    expect(fit).toHaveBeenCalledOnce();
  });

  it('ignores a synthetic double click across adjacent touch targets only', () => {
    const { result } = renderPointerHandlers(toolbarOptions(target));
    const other = target.cloneNode() as HTMLElement;
    other.dataset.id = 'adjacent';
    const input = document.createElement('textarea');
    other.appendChild(input);
    const down = (el: Element, pointerType = 'touch') => result.current.onTouchPointerDownCapture({
      target: el, pointerType, isPrimary: true,
    } as React.PointerEvent);
    const stopPropagation = vi.fn();
    const double = (el: Element) => result.current.onDoubleClickCapture({
      target: el, stopPropagation,
    } as unknown as React.MouseEvent);
    down(target);
    down(other);
    double(input);
    expect(stopPropagation).not.toHaveBeenCalled();
    double(other);
    expect(stopPropagation).toHaveBeenCalledOnce();
    stopPropagation.mockClear();
    down(other);
    double(other);
    down(target, 'pen');
    double(target);
    down(other, 'mouse');
    double(other);
    expect(stopPropagation).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps the second contact on the pane until release or cancellation (multi=%s)', (touchMultiSelectMode) => {
    const canvas = document.createElement('div');
    const pane = document.createElement('div');
    pane.className = 'react-flow__pane';
    const options = { ...toolbarOptions(canvas), touchMultiSelectMode };
    const { result } = renderHook(() => useCanvasTouchToolbar(options));
    const startPane = () => result.current.handleContainerTouchStart({ ...touch('touchstart'), target: pane });
    const held = () => canvas.hasAttribute('data-mm-pane-touch');
    result.current.handleContainerTouchStart(touch('touchstart'));
    expect(held()).toBe(false);
    result.current.handleContainerTouchEnd(touch('touchend', 0));
    startPane();
    expect(held()).toBe(true);
    result.current.handleContainerTouchStart(touch('touchstart', 2));
    result.current.handleContainerTouchEnd(touch('touchend', 1));
    expect(held()).toBe(true);
    result.current.handleContainerTouchEnd(touch('touchend', 0));
    expect(held()).toBe(false);
    startPane();
    result.current.handleContainerTouchEnd(touch('touchcancel', 0));
    expect(held()).toBe(false);
  });

  it('keeps a collapse button press separate from node editing and long-press actions', () => {
    vi.useFakeTimers();
    const canvas = target.cloneNode() as HTMLDivElement;
    const button = document.createElement('button');
    button.className = 'mm-collapse-btn';
    const icon = document.createElement('span');
    button.appendChild(icon);
    canvas.appendChild(button);
    const options = toolbarOptions(canvas);
    const toolbar = renderHook(() => useCanvasTouchToolbar(options));
    const pointer = renderPointerHandlers(options);
    const stopPropagation = vi.fn();
    act(() => {
      toolbar.result.current.handleContainerTouchStart({ ...touch('touchstart'), target: icon });
      vi.advanceTimersByTime(550);
    });
    expect(toolbar.result.current.mobileToolbarPanel).toBeNull();
    for (const pointerType of ['touch', 'mouse', 'pen']) {
      pointer.result.current.onTouchPointerDownCapture({
        target: icon, pointerType, isPrimary: true,
      } as React.PointerEvent);
      pointer.result.current.onDoubleClickCapture({ target: icon, stopPropagation } as unknown as React.MouseEvent);
      expect(stopPropagation).toHaveBeenCalledTimes(pointerType === 'touch' ? 1 : 0);
      stopPropagation.mockClear();
    }
  });

  it('consumes the release of a long press even after the node click suppression timer expires', () => {
    vi.useFakeTimers();
    const options = toolbarOptions(target);
    const { result } = renderHook(() => useCanvasTouchToolbar(options));
    const release = touch('touchend');
    act(() => {
      result.current.handleContainerTouchStart(touch('touchstart'));
      vi.advanceTimersByTime(1100);
      result.current.handleContainerTouchEnd(release);
    });
    expect(result.current.mobileToolbarPanel).toBe('more');
    expect(release.preventDefault).toHaveBeenCalledOnce();
    const tap = touch('touchend');
    act(() => {
      result.current.handleContainerTouchStart(touch('touchstart'));
      result.current.handleContainerTouchEnd(tap);
    });
    expect(tap.preventDefault).not.toHaveBeenCalled();
  });

  it('clears a pending long press and drag state on multitouch and system cancellation', () => {
    vi.useFakeTimers();
    const options = { ...toolbarOptions(target), isDragging: true, onCancelDrag: vi.fn() };
    const onCancelNode = vi.fn();
    target.addEventListener('touchcancel', onCancelNode, { once: true });
    const { result } = renderHook(() => useCanvasTouchToolbar(options));
    act(() => {
      result.current.handleContainerTouchStart(touch('touchstart'));
      result.current.handleContainerTouchStart(touch('touchstart', 2));
      vi.advanceTimersByTime(500);
    });
    expect(result.current.mobileToolbarPanel).toBeNull();
    expect(options.onCancelDrag).toHaveBeenCalledOnce();
    expect(onCancelNode).toHaveBeenCalledWith(expect.objectContaining({
      bubbles: false, changedTouches: [expect.objectContaining({ identifier: 0 })],
    }));
    expect(options.onCancelDrag.mock.invocationCallOrder[0]).toBeLessThan(onCancelNode.mock.invocationCallOrder[0]);
    result.current.handleContainerTouchEnd(touch('touchcancel'));
    result.current.handleContainerTouchEnd(touch('touchend'));
    expect(options.onCancelDrag).toHaveBeenCalledTimes(2);
  });
});

describe('touch topic editing viewport', () => {
  it('zooms on entry and respects a manual pinch through text reflow and exit', () => {
    vi.useFakeTimers();
    const setCenter = vi.fn();
    const reactFlowInstance = {
      getNode: () => ({ position: { x: 50, y: 110 }, width: 100, height: 40 }),
      getZoom: () => 0.62,
      setCenter,
    } as unknown as ReactFlowInstance;
    const { rerender } = renderHook((editingNodeId: string | null) => useCanvasEditAutoZoom({
      isCoarsePointer: true, editingNodeId, reactFlowInstance, ensureNodeVisible: vi.fn(),
    }), { initialProps: 'editing' as string | null });
    act(() => { vi.advanceTimersByTime(100); });
    expect(setCenter).toHaveBeenCalledWith(100, 130, { zoom: 1, duration: 0 });
    rerender('editing');
    act(() => { vi.advanceTimersByTime(100); });
    rerender(null);
    act(() => { vi.advanceTimersByTime(100); });
    expect(setCenter).toHaveBeenCalledOnce();
  });

  it.each(['title', 'note'])('fits desktop %s editing to the zoomed canvas and clears the constraint', async mode => {
    const canvas = document.createElement('div');
    const editor = mode === 'title'
      ? '<div class="mm-title-editor-wrap"><textarea></textarea></div>'
      : '<textarea></textarea>';
    canvas.innerHTML = `<div class="react-flow__node">${editor}</div>`;
    document.body.appendChild(canvas);
    try {
      canvas.getBoundingClientRect = () => new DOMRect(0, 40, 1280, 600);
      const input = canvas.querySelector('textarea')!;
      const limited = canvas.querySelector<HTMLElement>('.mm-title-editor-wrap') ?? input;
      input.focus();
      const options = toolbarOptions(canvas);
      options.isCoarsePointer = false;
      options.reactFlowInstance.getViewport = () => ({ x: 0, y: 0, zoom: 2 });
      if (mode === 'title') options.editingNodeId = 'editing';
      else options.editingNoteNodeId = 'editing';
      const { unmount } = renderHook(() => useCanvasTouchToolbar(options));
      await waitFor(() => expect(limited.style.maxHeight).toBe('288px'));
      unmount();
      expect(limited.style.maxHeight).toBe('');
    } finally {
      canvas.remove();
    }
  });

  it('recovers a virtualized note on keyboard resize without changing the zoom', async () => {
    const canvas = document.createElement('div');
    canvas.innerHTML = '<div class="react-flow__node"><textarea></textarea></div>';
    document.body.appendChild(canvas);
    try {
      const input = canvas.querySelector('textarea')!;
      const visual = Object.assign(new EventTarget(), { height: 800, offsetTop: 0 });
      vi.stubGlobal('visualViewport', visual);
      canvas.getBoundingClientRect = () => new DOMRect(0, 153, 360, visual.height - 153);
      input.getBoundingClientRect = () => new DOMRect(100, 474, 148, 24);
      input.focus();
      const options = toolbarOptions(canvas);
      options.editingNoteNodeId = 'editing';
      const setCenter = vi.fn();
      Object.assign(options.reactFlowInstance, {
        getNode: () => ({ position: { x: 100, y: 458 }, measured: { width: 160, height: 36 } }),
        flowToScreenPosition: (point: { x: number; y: number }) => point,
        getZoom: () => 0.9,
        setCenter,
      });
      renderHook(() => useCanvasTouchToolbar(options));
      await waitFor(() => expect(input.style.maxHeight).toBe('623px'));
      input.remove();
      visual.height = 424;
      visual.dispatchEvent(new Event('resize'));
      await waitFor(() => expect(setCenter).toHaveBeenCalledWith(180, 476, { zoom: 0.9, duration: 0 }));
    } finally {
      canvas.remove();
    }
  });

  it.each([
    { mode: 'overlay', height: 690, inset: 300 },
    { mode: 'adjustResize', height: 390, inset: 0 },
  ])('uses only the obscured canvas height for $mode', async ({ height, inset }) => {
    const canvas = document.createElement('div');
    canvas.innerHTML = '<div class="react-flow__node"><textarea></textarea></div><div class="mm-title-toolbar"></div>';
    const input = canvas.querySelector('textarea')!;
    const bar = canvas.querySelector<HTMLElement>('.mm-title-toolbar')!;
    document.body.appendChild(canvas);
    const viewport = Object.assign(new EventTarget(), { height: 460, offsetTop: 10 });
    vi.stubGlobal('visualViewport', viewport);
    canvas.getBoundingClientRect = () => new DOMRect(0, 80, 360, height);
    input.getBoundingClientRect = () => new DOMRect(250, 420, 130, 32);
    Object.defineProperty(bar, 'offsetHeight', { value: 56 });
    input.focus();
    const options = toolbarOptions(canvas);
    options.editingNodeId = 'editing';
    try {
      renderHook(() => useCanvasTouchToolbar(options));
      await waitFor(() => expect(options.reactFlowInstance.setViewport).toHaveBeenCalledWith({ x: -32, y: -50, zoom: 1 }));
      expect(bar.style.bottom).toBe(`${inset}px`);
      viewport.height = 760;
      viewport.dispatchEvent(new Event('resize'));
      await waitFor(() => expect(bar.style.bottom).toBe('0px'));
    } finally {
      canvas.remove();
    }
  });
});
