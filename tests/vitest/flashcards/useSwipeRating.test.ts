import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  SWIPE_RATING_MAP,
  useSwipeRating,
} from '@/features/flashcards/hooks/useSwipeRating';

function pointerEvent(overrides: Record<string, unknown> = {}): React.PointerEvent<HTMLElement> {
  const currentTarget = {
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => false),
  };
  return {
    pointerId: 1,
    pointerType: 'touch',
    button: 0,
    clientX: 0,
    clientY: 0,
    currentTarget,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  } as unknown as React.PointerEvent<HTMLElement>;
}

function swipeRight(
  handlers: ReturnType<typeof useSwipeRating>['handlers'],
): void {
  act(() => {
    handlers.onPointerDown(pointerEvent({ clientX: 0, clientY: 0 }));
    handlers.onPointerMove(pointerEvent({ clientX: 120, clientY: 0 }));
    handlers.onPointerUp(pointerEvent({ clientX: 120, clientY: 0 }));
  });
}

describe('useSwipeRating', () => {
  it('reports a rating and enters flyout past the threshold', () => {
    const onRate = vi.fn();
    const { result } = renderHook(() =>
      useSwipeRating({ enabled: true, resetKey: 'card:1', onRate }),
    );

    swipeRight(result.current.handlers);

    expect(onRate).toHaveBeenCalledWith(SWIPE_RATING_MAP.right);
    expect(result.current.state.flyout).toBe('right');
  });

  it.each(['os-scrollbar', 'os-scrollbar-handle', 'os-scrollbar-track'])(
    'does not capture scrollbar pointers or rate a card when dragging %s',
    (className) => {
      const onRate = vi.fn();
      const { result } = renderHook(() =>
        useSwipeRating({ enabled: true, resetKey: 'card:1', onRate }),
      );
      const stage = document.createElement('div');
      const scrollbar = document.createElement('div');
      scrollbar.className = 'os-scrollbar os-scrollbar-vertical';
      const target = document.createElement('div');
      target.className = className;
      scrollbar.appendChild(target);
      stage.appendChild(scrollbar);
      const capture = vi.spyOn(stage, 'setPointerCapture');
      const event = (clientY: number) => pointerEvent({
        pointerType: 'mouse', target, currentTarget: stage, clientY,
      });

      act(() => {
        result.current.handlers.onPointerDown(event(0));
        result.current.handlers.onPointerMove(event(120));
        result.current.handlers.onPointerUp(event(120));
      });

      expect(capture).not.toHaveBeenCalled();
      expect(onRate).not.toHaveBeenCalled();
      expect(result.current.state.dragging).toBe(false);
      expect(result.current.state.flyout).toBeNull();
      const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent<HTMLElement>;
      act(() => result.current.handlers.onClickCapture(click));
      expect(click.preventDefault).not.toHaveBeenCalled();

      swipeRight(result.current.handlers);
      expect(onRate).toHaveBeenCalledWith(SWIPE_RATING_MAP.right);
    },
  );

  it('leaves the next tap available after the browser cancels a scroll gesture', () => {
    const onRate = vi.fn();
    const { result } = renderHook(() => useSwipeRating({ enabled: true, resetKey: 'card', onRate }));
    const tap = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent<HTMLElement>;
    act(() => {
      const handlers = result.current.handlers;
      handlers.onPointerDown(pointerEvent());
      handlers.onPointerMove(pointerEvent({ clientY: 120 }));
      handlers.onPointerCancel(pointerEvent({ clientY: 120 }));
      handlers.onPointerDown(pointerEvent({ pointerId: 2 }));
      handlers.onPointerUp(pointerEvent({ pointerId: 2 }));
      handlers.onClickCapture(tap);
    });
    expect(onRate).not.toHaveBeenCalled();
    expect(tap.preventDefault).not.toHaveBeenCalled();
  });

  it('cancels a swipe when a second finger touches the card and accepts the next single swipe', () => {
    const onRate = vi.fn();
    const { result } = renderHook(() => useSwipeRating({ enabled: true, resetKey: 'card', onRate }));
    const handlers = result.current.handlers;
    act(() => {
      handlers.onPointerDown(pointerEvent());
      handlers.onPointerMove(pointerEvent({ clientX: 20 }));
      handlers.onPointerDown(pointerEvent({ pointerId: 2, isPrimary: false, clientX: 150 }));
      handlers.onPointerMove(pointerEvent({ clientX: 100 }));
      handlers.onPointerUp(pointerEvent({ clientX: 100 }));
      handlers.onPointerUp(pointerEvent({ pointerId: 2, clientX: 50 }));
    });
    expect(onRate).not.toHaveBeenCalled();
    expect(result.current.state.dragging).toBe(false);
    swipeRight(handlers);
    expect(onRate).toHaveBeenCalledExactlyOnceWith(3);
  });

  it('does not resume a mouse swipe after the mouse button was released off the card', () => {
    const onRate = vi.fn();
    const { result } = renderHook(() => useSwipeRating({ enabled: true, resetKey: 'card', onRate }));
    const handlers = result.current.handlers;
    const mouse = (clientX: number, buttons: number) => pointerEvent({ pointerType: 'mouse', clientX, buttons });
    act(() => {
      handlers.onPointerDown(mouse(3, 1));
      // No pointerup inside the card, because the pointer left before capture.
      handlers.onPointerMove(mouse(140, 0));
    });
    expect(result.current.state.dragging).toBe(false);
    act(() => {
      handlers.onPointerDown(mouse(145, 1));
      handlers.onPointerUp(mouse(145, 0));
    });
    expect(onRate).not.toHaveBeenCalled();
  });

  it('clears an interrupted drag when reviewing is disabled, then accepts a new pointer', () => {
    const onRate = vi.fn();
    const { result, rerender } = renderHook(({ enabled }) =>
      useSwipeRating({ enabled, resetKey: 'card', onRate }), { initialProps: { enabled: true } });
    act(() => {
      result.current.handlers.onPointerDown(pointerEvent({ pointerId: 2 }));
      result.current.handlers.onPointerMove(pointerEvent({ pointerId: 2, clientX: 120 }));
    });
    rerender({ enabled: false });
    expect(result.current.state.dragging).toBe(false);
    expect(onRate).not.toHaveBeenCalled();
    rerender({ enabled: true });
    swipeRight(result.current.handlers);
    expect(onRate).toHaveBeenCalledWith(3);
  });

  it('resets flyout when the attempt identity (resetKey) changes', () => {
    const onRate = vi.fn();
    const { result, rerender } = renderHook(
      ({ resetKey }: { resetKey: string }) =>
        useSwipeRating({ enabled: true, resetKey, onRate }),
      { initialProps: { resetKey: 'card:1:0' } },
    );

    swipeRight(result.current.handlers);
    expect(result.current.state.flyout).toBe('right');

    // 单张学习卡评分后回插：id 不变，但作答计数变化必须换出新的 resetKey，
    // 否则卡面会保持飞出/透明状态（F07）。
    act(() => {
      rerender({ resetKey: 'card:1:1' });
    });
    expect(result.current.state.flyout).toBeNull();
    expect(result.current.state.dragging).toBe(false);
  });
});
