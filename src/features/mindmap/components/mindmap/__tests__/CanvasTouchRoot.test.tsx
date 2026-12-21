import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasBottomControls } from '../CanvasBottomControls';

const { setCenter, viewport } = vi.hoisted(() => ({
  setCenter: vi.fn(),
  viewport: { width: 320, height: 580, transform: [0, 0, 1] },
}));

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  useReactFlow: () => ({ setCenter }),
  useViewportStore: (selector: (state: typeof viewport) => unknown) => selector(viewport),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const props = {
  isCoarsePointer: true,
  rootNode: { id: 'focused-branch', position: { x: 20, y: 10 }, width: 120, height: 44, data: {} },
  reciteMode: false,
  showMobileToolbar: false,
  dragMode: 'pan' as const,
  setDragMode: vi.fn(),
  onFitView: vi.fn(),
  onAddTopic: vi.fn(),
};

function touch(button: HTMLElement, type: string) {
  fireEvent(button, Object.assign(new Event(type, { bubbles: true }), {
    button: 0, pointerType: 'touch', isPrimary: true,
  }));
}

describe('touch return to root', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    viewport.transform = [0, 0, 1];
    vi.clearAllMocks();
  });

  it('shows only when the root leaves the screen or becomes too small to read', () => {
    const { rerender } = render(<CanvasBottomControls {...props} />);
    const button = () => screen.queryByRole('button', { name: 'canvas.returnToRoot' });
    expect(button()).toBeNull();
    viewport.transform = [0, 0, 0.5];
    rerender(<CanvasBottomControls {...props} />);
    expect(button()).toBeVisible();
    rerender(<CanvasBottomControls {...props} isCoarsePointer={false} />);
    expect(button()).toBeNull();
    rerender(<CanvasBottomControls {...props} presentationMode />);
    expect(button()).toBeNull();
  });

  it('uses the current branch layout even when culled, without creating a topic or fitting the whole map', () => {
    viewport.transform = [-1000, 40, 1.5];
    const { rerender } = render(<CanvasBottomControls {...props} showMobileToolbar />);
    fireEvent.click(screen.getByRole('button', { name: 'canvas.returnToRoot' }));
    expect(setCenter).toHaveBeenCalledWith(80, 32, expect.objectContaining({ zoom: 1 }));
    expect(props.onFitView).not.toHaveBeenCalled();
    expect(props.onAddTopic).not.toHaveBeenCalled();
    viewport.transform = [80, 258, 1];
    rerender(<CanvasBottomControls {...props} showMobileToolbar />);
    expect(screen.queryByRole('button', { name: 'canvas.returnToRoot' })).toBeNull();
  });

  it('offers a way back when only the edge of a topic is clipped', () => {
    viewport.transform = [-59, 0, 1];
    const { rerender } = render(<CanvasBottomControls {...props} />);
    expect(screen.getByRole('button', { name: 'canvas.returnToRoot' })).toBeVisible();
    viewport.transform = [-20, 0, 1];
    rerender(<CanvasBottomControls {...props} />);
    expect(screen.queryByRole('button', { name: 'canvas.returnToRoot' })).toBeNull();
  });

  it('keeps the pressed control through a zoom change until the native click activates it', () => {
    viewport.transform = [0, 0, 0.7];
    const { rerender } = render(<CanvasBottomControls {...props} isBranchFocused />);
    const button = screen.getByRole('button', { name: 'canvas.returnToBranch' });
    touch(button, 'pointerdown');
    viewport.transform = [0, 0, 0.84];
    rerender(<CanvasBottomControls {...props} isBranchFocused />);
    touch(button, 'pointerup');
    expect(button).toBeVisible();
    expect(setCenter).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(setCenter).toHaveBeenCalledExactlyOnceWith(80, 32, expect.objectContaining({ zoom: 1 }));
    expect(button).not.toBeInTheDocument();
  });

  it.each(['pointercancel', 'pointerup'])('respects %s without a native click', (event) => {
    vi.useFakeTimers();
    viewport.transform = [0, 0, 0.7];
    const { rerender } = render(<CanvasBottomControls {...props} />);
    const button = screen.getByRole('button', { name: 'canvas.returnToRoot' });
    touch(button, 'pointerdown');
    viewport.transform = [0, 0, 1];
    rerender(<CanvasBottomControls {...props} />);
    touch(button, event);
    act(() => vi.advanceTimersToNextFrame());
    expect(button).not.toBeInTheDocument();
    expect(setCenter).not.toHaveBeenCalled();
  });

  it('does not transfer a pending press to a new branch', () => {
    viewport.transform = [0, 0, 0.7];
    const { rerender } = render(<CanvasBottomControls {...props} />);
    const button = screen.getByRole('button', { name: 'canvas.returnToRoot' });
    touch(button, 'pointerdown');
    rerender(<CanvasBottomControls {...props} rootNode={{ ...props.rootNode, id: 'another' }} isBranchFocused />);
    expect(button).not.toBeInTheDocument();
    expect(setCenter).not.toHaveBeenCalled();
  });
});
