import { renderHook } from '@testing-library/react';
import { KeyboardSensor, MouseSensor, TouchSensor } from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { describe, expect, it } from 'vitest';
import { useTouchFriendlyDndSensors } from '../useTouchFriendlyDndSensors';

describe('useTouchFriendlyDndSensors', () => {
  it('keeps the activators stable when the parent rerenders with unchanged settings', () => {
    const { result, rerender } = renderHook(() => useTouchFriendlyDndSensors());
    const initial = result.current;
    expect(initial).toEqual([
      { sensor: MouseSensor, options: { activationConstraint: { distance: 8 } } },
      { sensor: TouchSensor, options: { activationConstraint: { delay: 250, tolerance: 8 } } },
      { sensor: KeyboardSensor, options: { coordinateGetter: sortableKeyboardCoordinates } },
    ]);
    rerender();
    expect(result.current).toBe(initial);
  });

  it('tracks the mouse threshold independently of the caller’s options object', () => {
    const { result, rerender } = renderHook(
      (mouseDistance: number) => useTouchFriendlyDndSensors({ mouseDistance }),
      { initialProps: 5 },
    );
    const initial = result.current;
    expect(initial[0]?.options).toEqual({ activationConstraint: { distance: 5 } });
    rerender(5);
    expect(result.current).toBe(initial);
    rerender(8);
    expect(result.current[0]?.options).toEqual({ activationConstraint: { distance: 8 } });
    expect(result.current[1]).toBe(initial[1]);
    expect(result.current[2]).toBe(initial[2]);
  });
});
