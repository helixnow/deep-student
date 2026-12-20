import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactFlowInstance } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCanvasTouchToolbar } from '../CanvasBottomControls';
import { createMindMapStore } from '../../../store';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('touch topic editing viewport', () => {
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
    const setViewport = vi.fn();
    try {
      renderHook(() => useCanvasTouchToolbar({
        canvasContainerRef: { current: canvas },
        reactFlowInstance: {
          getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
          setViewport,
        } as unknown as ReactFlowInstance,
        storeApi: createMindMapStore(),
        isCanvasActive: true,
        isCoarsePointer: true,
        reciteMode: false,
        associatingFromId: null,
        isDragging: false,
        focusedNodeId: 'editing',
        selectionLength: 1,
        editingNodeId: 'editing',
        editingNoteNodeId: null,
        prevFocusedNodeIdRef: { current: null },
      }));
      await waitFor(() => expect(setViewport).toHaveBeenCalledWith({ x: -32, y: -50, zoom: 1 }));
      expect(bar.style.bottom).toBe(`${inset}px`);
      viewport.height = 760;
      viewport.dispatchEvent(new Event('resize'));
      await waitFor(() => expect(bar.style.bottom).toBe('0px'));
    } finally {
      canvas.remove();
    }
  });
});
