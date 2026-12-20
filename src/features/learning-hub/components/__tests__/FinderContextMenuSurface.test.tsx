import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FinderContextMenuSurface, finderMenuPosition, type FinderMenuPosition } from '../FinderContextMenuSurface';

vi.mock('@/features/workbench/core/liquidGlassLens', () => ({
  useLiquidGlassLens: () => {}, WallpaperReplica: () => null,
}));
vi.mock('@/utils/platform', () => ({ isMobilePlatform: () => true }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function LibraryRow({ onOpen }: { onOpen: () => void }) {
  const [position, setPosition] = useState<FinderMenuPosition | null>(null);
  return (
    <div onClick={onOpen}>
      <button onClick={(event) => {
        event.stopPropagation();
        setPosition(finderMenuPosition(event));
      }}>More</button>
      {position && (
        <FinderContextMenuSurface title="Review" position={position} onClose={() => setPosition(null)}>
          <button role="menuitem">Rename</button>
        </FinderContextMenuSurface>
      )}
    </div>
  );
}

it('uses the button bounds on a phone with a fine pointer, flips above it and consumes the outside tap', () => {
  vi.stubGlobal('innerWidth', 320);
  vi.stubGlobal('innerHeight', 560);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(204);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(280);
  const open = vi.fn();
  render(<LibraryRow onOpen={open} />);
  const trigger = screen.getByRole('button', { name: 'More' });
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(264, 480, 44, 44));
  fireEvent.click(trigger);
  const menu = screen.getByRole('menu', { name: 'Review' });
  expect(menu.style.maxHeight).toBe('280px');
  expect(menu.style.left).toBe('104px');
  expect(menu.style.top).toBe('194px');
  expect(menu.style.bottom).toBe('');
  fireEvent.scroll(menu);
  expect(menu).toBeInTheDocument();
  fireEvent.click(document.querySelector('.finder-menu-dismiss')!);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it('keeps the menu inside a resized visual viewport and closes on Escape', () => {
  const viewport = Object.assign(new EventTarget(), { width: 320, height: 568, offsetLeft: 0, offsetTop: 0 });
  vi.stubGlobal('visualViewport', viewport);
  render(<LibraryRow onOpen={vi.fn()} />);
  const trigger = screen.getByRole('button', { name: 'More' });
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(14, 52, 44, 44));
  fireEvent.click(trigger);
  const menu = screen.getByRole('menu');
  expect(menu.style.top).toBe('102px');
  viewport.height = 280;
  viewport.dispatchEvent(new Event('resize'));
  expect(menu.style.maxHeight).toBe('140px');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
});

it('ignores the opening touch release even when the menu flips above the finger', () => {
  const close = vi.fn();
  const rename = vi.fn();
  render(
    <FinderContextMenuSurface position={{ x: 78, y: 445 }} onClose={close}>
      <button role="menuitem" onClick={rename}>Rename</button>
    </FinderContextMenuSurface>,
  );
  const backdrop = document.querySelector('.finder-menu-dismiss')!;
  const action = screen.getByRole('menuitem');
  fireEvent.contextMenu(backdrop);
  fireEvent.click(backdrop, { detail: 1 });
  fireEvent.click(action, { detail: 1 });
  expect(close).not.toHaveBeenCalled();
  expect(rename).not.toHaveBeenCalled();
  fireEvent.pointerDown(action, { pointerType: 'touch' });
  fireEvent.click(action, { detail: 1 });
  expect(rename).toHaveBeenCalledOnce();
  fireEvent.pointerDown(backdrop, { pointerType: 'touch' });
  fireEvent.click(backdrop, { detail: 1 });
  expect(close).toHaveBeenCalledOnce();
});
