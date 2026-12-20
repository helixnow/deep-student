import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useWindowStore } from '../../core/windowStore';
import { appRegistry } from '../../core/appRegistry';
import { makeWin } from '../../core/__tests__/testUtils';
import { TilingDivider } from '../TilingDivider';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k }),
  };
});

describe('TilingDivider stacking & foreground occlusion (S5-05)', () => {
  beforeEach(() => {
    act(() => {
      useWindowStore.setState({
        windows: {},
        focusStack: [],
        tilingRatios: {},
        desktopSize: { w: 1200, h: 800 },
        transientPhases: {},
      });
    });
  });

  it('tracks pairMaxZ and enables pointer events when tiled pair is not occluded', () => {
    const left = makeWin({ id: 'left', displayMode: 'tiled-left', zIndex: 10 });
    const right = makeWin({ id: 'right', displayMode: 'tiled-right', zIndex: 14 });
    const lowerFloating = makeWin({ id: 'bg', displayMode: 'floating', zIndex: 8 });
    act(() => {
      useWindowStore.setState({
        windows: { left, right, bg: lowerFloating },
        focusStack: ['bg', 'left', 'right'],
      });
    });

    const { container } = render(<TilingDivider leftId="left" rightId="right" margin={8} />);
    const divider = container.querySelector('[data-wb-tiling-divider]') as HTMLElement;
    expect(divider).toBeTruthy();
    expect(divider.style.zIndex).toBe('14');
    expect(divider.style.pointerEvents).toBe('auto');
    expect(divider).not.toHaveAttribute('aria-hidden');
    expect(divider).toHaveAttribute('tabindex', '0');
  });

  it('keeps the exposed portion below a floating window between the two tiles', () => {
    const left = makeWin({ id: 'left', displayMode: 'tiled-left', zIndex: 10 });
    const right = makeWin({ id: 'right', displayMode: 'tiled-right', zIndex: 12 });
    const middle = makeWin({ id: 'middle', displayMode: 'floating', zIndex: 11,
      frame: { x: 460, y: 100, w: 300, h: 440 } });
    useWindowStore.setState({ windows: { left, right, middle } });
    render(<TilingDivider leftId="left" rightId="right" margin={8} />);
    const divider = screen.getByRole('separator');
    expect(Number(divider.style.zIndex)).toBeLessThan(middle.zIndex);
    expect(divider.style.pointerEvents).toBe('auto');
    expect(divider).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('wb-tiling-restore-button')).toBeDisabled();
    expect(screen.getByTestId('wb-tiling-restore-button')).toHaveAttribute('tabindex', '-1');
    act(() => useWindowStore.setState({ windows: { left, right, middle: { ...middle, minimized: true } } }));
    expect(divider.style.zIndex).toBe('12');
    expect(screen.getByTestId('wb-tiling-restore-button')).toBeEnabled();
  });

  it('drops pointer events and marks aria-hidden when a non-minimized foreground window has higher zIndex', () => {
    const left = makeWin({ id: 'left', displayMode: 'tiled-left', zIndex: 10 });
    const right = makeWin({ id: 'right', displayMode: 'tiled-right', zIndex: 12 });
    const modal = makeWin({ id: 'modal', displayMode: 'floating', zIndex: 25, frame: { x: 0, y: 0, w: 1200, h: 800 } });
    act(() => {
      useWindowStore.setState({
        windows: { left, right, modal },
        focusStack: ['left', 'right', 'modal'],
      });
    });

    const { container } = render(<TilingDivider leftId="left" rightId="right" margin={8} />);
    const divider = container.querySelector('[data-wb-tiling-divider]') as HTMLElement;
    expect(divider.style.zIndex).toBe('12');
    expect(Number(divider.style.zIndex)).toBeLessThan(modal.zIndex);
    expect(divider.style.pointerEvents).toBe('none');
    expect(divider).toHaveAttribute('aria-hidden', 'true');
    expect(divider).toHaveAttribute('tabindex', '-1');

    // Minimizing the foreground window restores divider interactivity
    act(() => {
      useWindowStore.setState({
        windows: { left, right, modal: { ...modal, minimized: true } },
        focusStack: ['left', 'right'],
      });
    });
    expect(divider.style.pointerEvents).toBe('auto');
    expect(divider).not.toHaveAttribute('aria-hidden');
  });

  it('keeps the exposed divider usable above a background maximized window and beside a partial float', () => {
    const left = makeWin({ id: 'left', displayMode: 'tiled-left', zIndex: 12 });
    const right = makeWin({ id: 'right', displayMode: 'tiled-right', zIndex: 13 });
    const bg = makeWin({ id: 'bg', displayMode: 'maximized', zIndex: 11 });
    const front = makeWin({ id: 'front', displayMode: 'floating', zIndex: 14 });
    useWindowStore.setState({ windows: { left, right, bg, front } });
    render(<TilingDivider leftId="left" rightId="right" margin={8} />);
    expect(screen.getByRole('separator')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('wb-tiling-restore-button')).toBeEnabled();
    act(() => useWindowStore.setState({ windows: { left, right, bg: { ...bg, zIndex: 15 } } }));
    expect(screen.getByTestId('wb-tiling-restore-button')).toBeDisabled();
  });

  it('disables pointer events when a non-minimized window is maximized over the tiled pair', () => {
    const left = makeWin({ id: 'left', displayMode: 'tiled-left', zIndex: 18 });
    const right = makeWin({ id: 'right', displayMode: 'tiled-right', zIndex: 20 });
    const maxed = makeWin({ id: 'maxed', displayMode: 'maximized', zIndex: 19 });
    act(() => {
      useWindowStore.setState({
        windows: { left, right, maxed },
        focusStack: ['left', 'maxed', 'right'],
      });
    });

    const { container } = render(<TilingDivider leftId="left" rightId="right" margin={8} />);
    const divider = container.querySelector('[data-wb-tiling-divider]') as HTMLElement;
    expect(divider.style.pointerEvents).toBe('none');
    expect(divider).toHaveAttribute('aria-hidden', 'true');
  });

  it('S4-12: supports Shift+Arrow keyboard resize, visible split indicator, and restore-floating action', () => {
    const left = makeWin({ id: 'left', displayMode: 'tiled-left', zIndex: 12 });
    const right = makeWin({ id: 'right', displayMode: 'tiled-right', zIndex: 14 });
    act(() => {
      useWindowStore.setState({
        windows: { left, right },
        focusStack: ['left', 'right'],
        tilingRatios: { 'left:right': 0.5 },
      });
    });

    const { container } = render(<TilingDivider leftId="left" rightId="right" margin={8} />);
    const divider = container.querySelector('[data-wb-tiling-divider]') as HTMLElement;
    expect(screen.getByTestId('wb-tiling-split-indicator')).toHaveTextContent('50%');

    fireEvent.keyDown(divider, { key: 'ArrowRight', shiftKey: true });
    expect(useWindowStore.getState().tilingRatios['left:right']).toBeCloseTo(0.58, 2);
    expect(divider).toHaveAttribute('aria-valuenow', '58');

    fireEvent.click(screen.getByTestId('wb-tiling-restore-button'));
    const state = useWindowStore.getState();
    expect(state.windows.left.displayMode).toBe('floating');
    expect(state.windows.right.displayMode).toBe('floating');
  });

  it('aligns divider position and percentage with minSize-constrained frames at 1000x800', () => {
    const spy = vi.spyOn(appRegistry, 'get').mockImplementation((typeId: string) => {
      if (typeId === 'test-left-480') {
        return { minSize: { w: 480, h: 420 } } as ReturnType<typeof appRegistry.get>;
      }
      if (typeId === 'test-right-640') {
        return { minSize: { w: 640, h: 460 } } as ReturnType<typeof appRegistry.get>;
      }
      return undefined;
    });
    try {
      const left = makeWin({ id: 'left', typeId: 'test-left-480', displayMode: 'tiled-left', zIndex: 12 });
      const right = makeWin({ id: 'right', typeId: 'test-right-640', displayMode: 'tiled-right', zIndex: 14 });
      act(() => {
        useWindowStore.setState({
          desktopSize: { w: 1000, h: 800 },
          windows: { left, right },
          focusStack: ['left', 'right'],
          tilingRatios: { 'left:right': 0.52 },
        });
      });

      const { container } = render(<TilingDivider leftId="left" rightId="right" margin={8} />);
      const divider = container.querySelector('[data-wb-tiling-divider]') as HTMLElement;
      // availW=976, leftFrame.w=488, centerX=8+488+4=500 -> left=496px, 50% (not 52%)
      expect(divider.style.left).toBe('496px');
      expect(divider).toHaveAttribute('aria-valuenow', '50');
      expect(screen.getByTestId('wb-tiling-split-indicator')).toHaveTextContent('50%');

      // Keyboard Shift+ArrowRight clamps to feasible upper bound (488 / 976 = 0.5)
      fireEvent.keyDown(divider, { key: 'ArrowRight', shiftKey: true });
      expect(useWindowStore.getState().tilingRatios['left:right']).toBeCloseTo(0.5, 5);
    } finally {
      spy.mockRestore();
    }
  });

  it('updates both aria-valuenow and visible split badge on ArrowLeft/ArrowRight after mount DOM sync and pointer drag', () => {
    const left = makeWin({ id: 'left', displayMode: 'tiled-left', zIndex: 12 });
    const right = makeWin({ id: 'right', displayMode: 'tiled-right', zIndex: 14 });
    act(() => {
      useWindowStore.setState({
        desktopSize: { w: 1200, h: 800 },
        windows: { left, right },
        focusStack: ['left', 'right'],
        tilingRatios: { 'left:right': 0.5 },
      });
    });

    const { container } = render(<TilingDivider leftId="left" rightId="right" margin={8} />);
    const divider = container.querySelector('[data-wb-tiling-divider]') as HTMLElement;
    const indicator = screen.getByTestId('wb-tiling-split-indicator');

    expect(divider).toHaveAttribute('aria-valuenow', '50');
    expect(indicator).toHaveTextContent('50%');

    // Immediately after mount (rebindPair wrote to DOM in useLayoutEffect), keyboard ArrowLeft
    // must update both aria-valuenow and the visible badge text.
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    expect(divider).toHaveAttribute('aria-valuenow', '48');
    expect(indicator).toHaveTextContent('48%');

    // Simulate a pointer drag that mutates the badge DOM directly during drag/settle.
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(performance.now() + 500);
      return 1;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    try {
      act(() => {
        const downEvent = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 576 });
        Object.assign(downEvent, { pointerId: 1 });
        divider.dispatchEvent(downEvent);
        const moveEvent = new MouseEvent('pointermove', { bubbles: true, clientX: 660 });
        Object.assign(moveEvent, { pointerId: 1 });
        window.dispatchEvent(moveEvent);
        const upEvent = new MouseEvent('pointerup', { bubbles: true, clientX: 660 });
        Object.assign(upEvent, { pointerId: 1 });
        window.dispatchEvent(upEvent);
      });
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }

    const draggedPct = Number(divider.getAttribute('aria-valuenow'));
    expect(draggedPct).toBeGreaterThan(50);
    expect(indicator).toHaveTextContent(`${draggedPct}%`);

    // Keyboard ArrowLeft after pointer drag must still update BOTH aria-valuenow and the visible badge.
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    const afterArrowPct = Number(divider.getAttribute('aria-valuenow'));
    expect(afterArrowPct).toBeLessThan(draggedPct);
    expect(indicator).toHaveTextContent(`${afterArrowPct}%`);
  });
});
