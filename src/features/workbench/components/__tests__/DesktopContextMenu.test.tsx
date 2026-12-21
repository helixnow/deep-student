import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineUiPlugin, UiKernel } from '@/ui-kernel/kernel';
import { UiKernelProvider } from '@/ui-kernel/react';
import { installOfficialUiPlugin } from '@/ui-plugins/official/install';
import menuPlugin from '@/ui-plugins/official/menu';
import { memoryRegistryAdapters } from '@/ui-plugins/testing/registries';
import { resetWindowStoreForTests, useWindowStore } from '../../core/windowStore';
import { DesktopContextMenu, useDesktopGestures } from '../DesktopContextMenu';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

let kernel: UiKernel;
const run = vi.fn();
const contribution = defineUiPlugin({
  meta: { id: 'example.desktop' },
  apply(ctx) {
    ctx.ui.contribute('app.menu', {
      id: 'sort-group', order: 35,
      value: {
        menu: 'workbench.desktop',
        items: () => [
          {
            id: 'sort', label: 'Sort', submenu: [
              { id: 'recent', label: 'Recent', radio: true, checked: true, run },
              { id: 'date', label: 'Date', radio: true, disabled: true, run },
              { id: 'name', label: 'Name', radio: true, run },
            ],
          },
          { id: 'wallpaper', label: 'Other', submenu: [{ id: 'other', label: 'Nested', run }] },
          { id: 'locked', label: 'Locked', disabled: true, submenu: [{ id: 'bad', label: 'Bad', run }] },
          { id: 'note', label: 'Note', run },
        ],
      },
    });
  },
});

beforeEach(async () => {
  resetWindowStoreForTests({ w: 1280, h: 800 });
  kernel = new UiKernel(memoryRegistryAdapters());
  await installOfficialUiPlugin(kernel, menuPlugin);
  await kernel.install(contribution);
});

afterEach(async () => {
  cleanup();
  await kernel.dispose();
  run.mockClear();
  vi.restoreAllMocks();
});

function Desktop() {
  const ref = React.useRef<HTMLDivElement>(null);
  const gestures = useDesktopGestures(ref);
  return (
    <div ref={ref} tabIndex={0} data-testid="desktop" {...gestures.desktopPress} onContextMenu={gestures.onDesktopContextMenu} onKeyDown={gestures.onDesktopKeyDown}>
      <div data-testid="desktop-child" />
      <DesktopContextMenu
        anchor={gestures.menuAnchor}
        wallpaper={{ kind: 'theme', value: 'aurora' }}
        onClose={gestures.closeMenu}
        onShowDesktop={gestures.toggleShowDesktop}
      />
    </div>
  );
}

async function open() {
  const user = userEvent.setup();
  render(<UiKernelProvider kernel={kernel}><Desktop /></UiKernelProvider>);
  const desktop = screen.getByTestId('desktop');
  desktop.focus();
  await act(async () => { fireEvent.contextMenu(desktop, { clientX: 50, clientY: 68 }); });
  const menu = screen.getByRole('menu');
  const item = (name: string) => within(menu).getByRole('menuitem', { name });
  return { user, desktop, menu, item, sort: item('Sort') };
}

// jsdom versions without PointerEvent fall back to Event and discard pointer
// type and coordinates. Exercise the actual pointer path in both environments.
function pointAt(target: Element, type: string, point: { pointerType: string; clientX: number; clientY: number }) {
  const init = { ...point, isPrimary: true, bubbles: true };
  const event = window.PointerEvent ? new PointerEvent(type, init)
    : Object.assign(new MouseEvent(type, init), { pointerType: point.pointerType, isPrimary: true });
  fireEvent(target, event);
}

describe('desktop context menu input', () => {
  it('opens only for a stationary hold on blank space and respects native contextmenu', async () => {
    vi.useFakeTimers();
    try {
      render(<UiKernelProvider kernel={kernel}><Desktop /></UiKernelProvider>);
      const desktop = screen.getByTestId('desktop');
      const hold = { clientX: 40, clientY: 85, pointerType: 'touch', isPrimary: true };
      const elapse = () => act(async () => { await vi.advanceTimersByTimeAsync(501); });
      pointAt(screen.getByTestId('desktop-child'), 'pointerdown', hold);
      await elapse();
      expect(screen.queryByRole('menu')).toBeNull();
      pointAt(desktop, 'pointerdown', hold);
      pointAt(desktop, 'pointermove', { ...hold, clientY: 132 });
      await elapse();
      expect(screen.queryByRole('menu')).toBeNull();
      pointAt(desktop, 'pointerdown', hold);
      await elapse();
      const menu = screen.getByRole('menu');
      expect(menu.style.left).toBe('40px');
      fireEvent.contextMenu(desktop, { clientX: 1, clientY: 1 });
      pointAt(desktop, 'pointerup', hold);
      expect(screen.getByRole('menu')).toBe(menu);
      expect(menu.style.left).toBe('40px');
      expect(run).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['left', 'right'])('preserves a diagonal pointer path to a submenu on the %s', async side => {
    const { item, sort } = await open();
    const x = side === 'right' ? 240 : 0;
    const point = { pointerType: 'mouse', clientX: 200, clientY: 100 };
    pointAt(sort, 'pointerover', point);
    const sub = screen.getByRole('menu', { name: 'Sort' });
    vi.spyOn(sub, 'getBoundingClientRect').mockReturnValue(new DOMRect(x, 75, 160, 185));
    pointAt(sort, 'pointermove', point);
    pointAt(item('Other'), 'pointerover', { ...point, clientX: side === 'right' ? 222 : 178, clientY: 125 });
    expect(sort).toHaveAttribute('aria-expanded', 'true');
    pointAt(within(sub).getByText('Recent'), 'pointerover', { ...point, clientX: x + 80, clientY: 165 });
    expect(sort).toHaveAttribute('aria-expanded', 'true');
    pointAt(item('Note'), 'pointerover', { ...point, clientY: 260 });
    expect(sort).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the hover preview on first click and collapses on a second click, even after leaving and returning', async () => {
    const { user, sort } = await open();
    await user.hover(sort);
    const sub = screen.getByRole('menu', { name: 'Sort' });
    expect(sort).not.toHaveFocus();
    await user.click(sort);
    expect(sub).toBeInTheDocument();
    await user.hover(within(sub).getByText('Recent'));
    await user.click(sort);
    expect(sub).not.toBeInTheDocument();
    expect(sort).toHaveAttribute('aria-expanded', 'false');
    expect(sort).toHaveFocus();
    await user.click(sort);
    expect(sort).toHaveAttribute('aria-expanded', 'true');
    expect(run).not.toHaveBeenCalled();
  });

  it('preserves a separate toggle when crossing between two parents with the same public id', async () => {
    const { user, item } = await open();
    const official = item('桌面壁纸');
    const other = item('Other');
    await user.click(official);
    await user.hover(other);
    await user.click(other);
    expect(official).toHaveAttribute('aria-expanded', 'false');
    expect(other).toHaveAttribute('aria-expanded', 'true');
    await user.click(other);
    expect(other).toHaveAttribute('aria-expanded', 'false');
    await user.hover(official);
    await user.hover(item('Note'));
    expect(official).toHaveAttribute('aria-expanded', 'false');
  });

  it('treats rapid taps as a toggle, without running a child or closing the desktop menu', async () => {
    const { user, sort, menu } = await open();
    for (const expanded of [true, false, true, false]) {
      await user.pointer({ target: sort, keys: '[TouchA]' });
      expect(sort).toHaveAttribute('aria-expanded', String(expanded));
    }
    expect(menu).toHaveAttribute('data-phase', 'open');
    expect(run).not.toHaveBeenCalled();
  });

  it('does not expose children by hovering a disabled parent', async () => {
    const { user, item, sort } = await open();
    await user.hover(sort);
    const locked = item('Locked');
    await user.hover(locked);
    expect(locked).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Bad')).toBeNull();
    expect(sort).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps keyboard navigation in the menu when the pointer replaces a focused submenu', async () => {
    const { user, item, sort, desktop } = await open();
    sort.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByText('Recent').closest('button')).toHaveFocus();
    const other = item('Other');
    await user.hover(other);
    expect(other).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByText('Nested').closest('button')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(other).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(desktop).toHaveFocus();
  });

  it('cancels an open contribution on unload without reopening it when the same plugin returns', async () => {
    const { user, menu, sort } = await open();
    sort.focus();
    await user.keyboard('{ArrowRight}{End}');
    expect(screen.getByText('Name').closest('button')).toHaveFocus();
    await act(async () => { await kernel.unload('example.desktop'); });
    expect(screen.queryByRole('menu', { name: 'Sort' })).toBeNull();
    expect(menu.contains(document.activeElement)).toBe(true);
    await act(async () => { await kernel.install(contribution); });
    expect(screen.getByRole('menuitem', { name: 'Sort' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Name')).toBeNull();
  });

  it('keeps keyboard control when minimizing the only window disables the focused action', async () => {
    const id = useWindowStore.getState().openWindow({ typeId: 'example', title: 'Notes' });
    const { user, menu, item } = await open();
    const arrange = item('整理窗口');
    arrange.focus();
    act(() => useWindowStore.getState().minimizeWindow(id));
    expect(arrange).toBeDisabled();
    expect(arrange).not.toHaveFocus();
    expect(menu.contains(document.activeElement)).toBe(true);
    await user.keyboard('{End}');
    expect(item('桌面设置…')).toHaveFocus();
  });

  it.each(['ArrowLeft', 'Escape'])('closes only the active level with %s after a pointer click', async (key) => {
    const { user, menu, sort, desktop } = await open();
    await user.click(sort);
    await user.keyboard(`{${key}}`);
    expect(sort).toHaveAttribute('aria-expanded', 'false');
    expect(menu).toHaveAttribute('data-phase', 'open');
    expect(sort).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(desktop).toHaveFocus();
  });
});

describe('desktop context menu placement', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves the full parent row tappable if neither side of a narrow viewport fits the submenu', async () => {
    vi.stubGlobal('innerWidth', 360);
    vi.stubGlobal('innerHeight', 640);
    const { sort } = await open();
    const parent = new DOMRect(38, 340, 224, 44);
    vi.spyOn(sort, 'getBoundingClientRect').mockReturnValue(parent);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(210);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(420);
    fireEvent.click(sort);
    const sub = screen.getByRole('menu', { name: 'Sort' });
    expect(parseFloat(sub.style.top)).toBeGreaterThanOrEqual(8);
    expect(parseFloat(sub.style.top) + parseFloat(sub.style.maxHeight)).toBeLessThanOrEqual(parent.top);
    fireEvent.click(sort);
    expect(sub).not.toBeInTheDocument();
  });

  it('follows the same parent when an earlier contribution shifts it without resizing the desktop', async () => {
    const { sort, user } = await open();
    const rect = vi.spyOn(sort, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 220, 212, 44));
    sort.focus();
    await user.keyboard('{ArrowRight}');
    const sub = screen.getByRole('menu', { name: 'Sort' });
    const initialTop = parseFloat(sub.style.top);
    rect.mockReturnValue(new DOMRect(100, 264, 212, 44));
    await act(async () => {
      await kernel.install(defineUiPlugin({
        meta: { id: 'example.before' },
        apply(ctx) {
          ctx.ui.contribute('app.menu', {
            id: 'more', order: 5, value: { menu: 'workbench.desktop', items: () => [{ id: 'sort', label: 'Inserted', run }] },
          });
        },
      }));
    });
    expect(parseFloat(sub.style.top)).toBe(initialTop + 44);
    expect(screen.getByText('Recent').closest('button')).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(sort).toHaveFocus();
  });

  it('caps a short work area to the visible viewport and tracks viewport panning', async () => {
    const vv = Object.assign(new EventTarget(), { width: 320, height: 218, offsetLeft: 52, offsetTop: 76 });
    vi.stubGlobal('visualViewport', vv);
    const { menu } = await open();
    expect(parseFloat(menu.style.left)).toBeGreaterThanOrEqual(60);
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(84);
    expect(parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(202);
    vv.offsetTop = 160;
    act(() => { vv.dispatchEvent(new Event('scroll')); });
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(168);
  });
});
