import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchDesktop } from '../WorkbenchDesktop';
import { registerTestApp } from '../../core/__tests__/testUtils';
import { resetWindowStoreForTests, useWindowStore } from '../../core/windowStore';
import { workbenchBus } from '../../core/workbenchBus';
import { INBOX_SNAPSHOT_BUCKET_KEY, loadSpaceWorkbenchEntry, resetSpaceSnapshotsForTests } from '../../core/spaceSnapshots';
import { flushSnapshot, WORKBENCH_SNAPSHOT_KEY } from '../../core/snapshot';
import { tilingPairKey } from '../../core/tiling';
import { isWindowImmersive, resetImmersiveModeForTests } from '../../core/immersiveMode';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

const store = useWindowStore.getState;
const appId = 'layout-doc';
const taskTypeId = 'layout-task';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetWindowStoreForTests({ w: 1280, h: 758 });
  resetSpaceSnapshotsForTests();
  registerTestApp(appId, {
    instanceMode: 'multi',
    minSize: { w: 200, h: 160 },
    canSuspend: () => false,
    canClose: (key) => key !== 'draft',
    render: React.lazy(async () => ({ default: () => <input aria-label="Document" /> })),
  });
  registerTestApp(taskTypeId, {
    canSuspend: () => false,
    render: React.lazy(async () => ({ default: () => <output>Running</output> })),
  });
  workbenchBus.setEnabled(true);
});

afterEach(() => {
  cleanup();
  workbenchBus.setEnabled(false);
  resetImmersiveModeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function desktop() {
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 790);
  const view = await act(async () => render(<WorkbenchDesktop />));
  const root = view.container.querySelector<HTMLElement>('[data-wb-desktop]')!;
  return { ...view, root, user: userEvent.setup() };
}

function keyOnFocus(key: string, extra: KeyboardEventInit = {}) {
  return fireEvent.keyDown(document.activeElement!, { key, ...extra });
}

describe('workbench layout menus', () => {
  it.each(['ContextMenu', 'pointer'])('focuses the first desktop menu after opening via %s and traps Escape in its submenu', async (entry) => {
    const { root } = await desktop();
    root.focus();
    if (entry === 'pointer') fireEvent.contextMenu(root, { clientX: 425, clientY: 278 });
    else keyOnFocus('ContextMenu');
    const menu = root.querySelector<HTMLElement>('[data-wb-desk-menu]')!;
    expect(menu.contains(document.activeElement)).toBe(true);
    keyOnFocus('Home');
    expect(document.activeElement).toHaveTextContent('新建对话');
    const parent = within(menu).getByText('桌面壁纸').closest('button')!;
    parent.focus();
    keyOnFocus('ArrowRight');
    const sub = screen.getByRole('menu', { name: '桌面壁纸' });
    expect(sub.contains(document.activeElement)).toBe(true);
    keyOnFocus('Escape');
    expect(parent).toHaveFocus();
    expect(parent).toHaveAttribute('aria-expanded', 'false');
    keyOnFocus('Escape');
    expect(root).toHaveFocus();
    expect(menu).toHaveAttribute('data-phase', 'closing');
    keyOnFocus('F10', { shiftKey: true });
    expect(root.querySelector('[data-wb-desk-menu]')?.contains(document.activeElement)).toBe(true);
  });

  it('moves into a hovered submenu on keyboard entry and returns from it on Escape', async () => {
    const { root, user } = await desktop();
    fireEvent.contextMenu(root, { clientX: 50, clientY: 100 });
    const parent = screen.getByText('桌面壁纸').closest('button')!;
    parent.focus();
    fireEvent.pointerEnter(parent);
    expect(parent).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toHaveAttribute('role', 'menuitemradio');
    await user.keyboard('{Escape}');
    expect(parent).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toHaveAttribute('role', 'menuitemradio');
  });

  it('keeps an opened desktop submenu on the first touch', async () => {
    const { root, user } = await desktop();
    fireEvent.contextMenu(root, { clientX: 32, clientY: 32 });
    const parent = screen.getByText('桌面壁纸').closest('button')!;
    await user.pointer({ target: parent, keys: '[TouchA]' });
    expect(parent).toHaveAttribute('aria-expanded', 'true');
  });

  it('restores the current trigger after cycling adjacent status menus and hides closing controls', async () => {
    const { user } = await desktop();
    const brand = screen.getByTestId('wb-menubar-brand');
    const app = screen.getByTestId('wb-menubar-appmenu');
    await user.click(brand);
    expect(screen.getByTestId('wb-menubar-brand-rename')).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('wb-menubar-app-all-apps')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(app).toHaveFocus();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('cancels rename in place before closing the brand menu', async () => {
    const { user } = await desktop();
    const brand = screen.getByTestId('wb-menubar-brand');
    await user.click(brand);
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('wb-menubar-brand-rename-input')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('wb-menubar-brand-rename')).toHaveFocus();
    expect(brand).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Escape}');
    expect(brand).toHaveFocus();
  });

  it.each(['scroll', 'resize'])('keeps parent focus when %s dismisses its submenu', async (operation) => {
    const { root, user } = await desktop();
    fireEvent.contextMenu(root, { clientX: 48, clientY: 89 });
    const parent = screen.getByText('桌面壁纸').closest('button')!;
    parent.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toHaveAttribute('role', 'menuitemradio');
    if (operation === 'scroll') fireEvent.scroll(parent.closest('[data-wb-desk-menu]')!);
    else resize(844, 218);
    expect(parent).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('accepts navigation immediately after opening the control center and scrolls when wrapping', async () => {
    await desktop();
    const trigger = screen.getByTestId('wb-menubar-center');
    trigger.focus();
    fireEvent.click(trigger);
    const first = screen.getByTestId('wb-cc-tile-dock-autohide');
    expect(first).toHaveFocus();
    const last = screen.getByTestId('wb-menubar-module-tasks');
    const focus = vi.spyOn(last, 'focus');
    keyOnFocus('Tab', { shiftKey: true });
    expect(last).toHaveFocus();
    expect(focus).not.toHaveBeenCalledWith({ preventScroll: true });
    keyOnFocus('Tab');
    expect(first).toHaveFocus();
  });

  it('leaves the native slider keys alone in the control center', async () => {
    const { user } = await desktop();
    const center = screen.getByTestId('wb-menubar-center');
    await user.click(center);
    const slider = screen.getByTestId('wb-cc-clarity-slider');
    await waitFor(() => expect(screen.getByTestId('wb-menubar-flyout').contains(document.activeElement)).toBe(true));
    slider.focus();
    for (const key of ['Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft']) {
      expect(keyOnFocus(key)).toBe(true);
      expect(slider).toHaveFocus();
    }
    await user.keyboard('{Escape}');
    expect(center).toHaveFocus();
    expect(screen.getByTestId('wb-menubar-flyout')).toHaveAttribute('inert');
  });
});

function shell(id: string) {
  return document.querySelector<HTMLElement>(`[data-wb-window-id="${id}"]`)!;
}

function pointer(target: EventTarget, type: string, clientX: number) {
  const event = Object.assign(new MouseEvent(type, { clientX, bubbles: true, cancelable: true }), {
    pointerId: 7, pointerType: 'mouse',
  });
  act(() => { target.dispatchEvent(event); });
}

async function split(rightFloating = false) {
  const view = await desktop();
  let left!: string;
  let right!: string;
  await act(async () => {
    left = workbenchBus.launch({ typeId: appId, instanceKey: 'A', reason: 'api' })!;
    right = workbenchBus.launch({ typeId: appId, instanceKey: 'B', reason: 'api' })!;
    store().batchSetDisplayModes!([{ id: left, mode: 'tiled-left' }, { id: right, mode: rightFloating ? 'floating' : 'tiled-right' }]);
  });
  const divider = view.root.querySelector<HTMLElement>('[data-wb-tiling-divider]')!;
  return { ...view, left, right, divider, pair: tilingPairKey(left, right) };
}

function resize(w: number, h: number) {
  vi.stubGlobal('innerWidth', w);
  vi.stubGlobal('innerHeight', h + 32);
  fireEvent(window, new Event('resize'));
  act(() => store().setDesktopSize({ w, h }));
}

describe('workbench split layout', () => {
  it('uses the final release position before the next animation frame and ignores sub-threshold jitter', async () => {
    const { left, divider, pair } = await split();
    const initial = shell(left).style.width;
    pointer(divider, 'pointerdown', 640);
    pointer(window, 'pointermove', 643);
    pointer(window, 'pointerup', 643);
    expect(shell(left).style.width).toBe(initial);
    expect(store().tilingRatios[pair]).toBeUndefined();
    pointer(divider, 'pointerdown', 640);
    pointer(window, 'pointermove', 735);
    pointer(window, 'pointerup', 768);
    expect(store().tilingRatios[pair]).toBeCloseTo(0.6);
    expect(divider).toHaveAttribute('aria-valuenow', '60');
  });

  it('cancels a captured drag when rotating instead of committing coordinates from the old desktop', async () => {
    const { left, right, divider, pair } = await split();
    act(() => store().setTilingRatio(pair, 0.58));
    pointer(divider, 'pointerdown', 740);
    pointer(window, 'pointermove', 850);
    resize(360, 630);
    pointer(window, 'pointerup', 850);
    expect(store().tilingRatios[pair]).toBeCloseTo(0.58);
    expect(shell(left).style.pointerEvents).toBe('auto');
    expect(shell(right).style.pointerEvents).toBe('auto');
    expect(divider).toHaveAttribute('aria-valuenow', '50');
    resize(1280, 758);
    expect(divider).toHaveAttribute('aria-valuenow', '58');
  });

  it('never writes stale tiled geometry over a new floating window when tearing down a drag', async () => {
    const { left, divider, pair } = await split();
    const restore = store().windows[left].restoreFrame!;
    pointer(divider, 'pointerdown', 640);
    pointer(window, 'pointermove', 830);
    act(() => store().setDisplayMode(left, 'floating'));
    pointer(window, 'pointerup', 830);
    expect(shell(left).style.width).toBe(`${restore.w}px`);
    expect(shell(left).style.left).toBe(`${restore.x}px`);
    expect(store().tilingRatios[pair]).toBeUndefined();
  });

  it('keeps a minimized peer non-interactive while breaking a captured split', async () => {
    const { right, divider } = await split();
    pointer(divider, 'pointerdown', 640);
    pointer(window, 'pointermove', 810);
    act(() => store().minimizeWindow(right));
    expect(shell(right).style.pointerEvents).toBe('none');
    expect(shell(right)).toHaveAttribute('data-minimized', 'true');
  });

  it('restores the active window focus after removing the separator with its own button', async () => {
    const { right, user } = await split();
    const restore = screen.getByTestId('wb-tiling-restore-button');
    restore.focus();
    await user.keyboard('{Enter}');
    expect(store().windows[right].displayMode).toBe('floating');
    expect(shell(right).contains(document.activeElement)).toBe(true);
  });

  it('keeps keyboard adjustments out of the current pointer transaction', async () => {
    const { divider, pair } = await split();
    divider.focus();
    pointer(divider, 'pointerdown', 640);
    pointer(window, 'pointermove', 719);
    keyOnFocus('ArrowRight', { shiftKey: true });
    expect(store().tilingRatios[pair]).toBeUndefined();
    keyOnFocus('Escape');
    expect(divider).toHaveAttribute('aria-valuenow', '50');
  });

  it('restores both panes and their ratio after resize, flush, unmount and fresh hydration', async () => {
    const { left, right, divider, pair, unmount } = await split();
    divider.focus();
    keyOnFocus('ArrowRight', { shiftKey: true });
    keyOnFocus('ArrowRight', { repeat: true });
    expect(divider).toHaveAttribute('aria-valuenow', '60');
    for (const [w, h] of [[360, 620], [430, 760], [844, 218], [1280, 758]]) {
      resize(w, h);
      const start = parseFloat(shell(left).style.left);
      const boundary = start + parseFloat(shell(left).style.width);
      const next = parseFloat(shell(right).style.left);
      expect(boundary + 8).toBe(next);
      expect(next + parseFloat(shell(right).style.width) + 8).toBe(w);
      expect(parseFloat(shell(right).style.height) + 16).toBe(h);
      expect(divider).toHaveAttribute('aria-valuenow', w === 360 ? '50' : w === 430 ? '51' : '60');
    }
    await flushSnapshot();
    expect(JSON.parse(localStorage.getItem(WORKBENCH_SNAPSHOT_KEY)!).tilingRatios[pair]).toBeCloseTo(0.6);
    expect((await loadSpaceWorkbenchEntry(INBOX_SNAPSHOT_BUCKET_KEY))?.snapshot.tilingRatios[pair]).toBeCloseTo(0.6);
    unmount();
    resetWindowStoreForTests({ w: 1280, h: 758 });
    resetSpaceSnapshotsForTests();
    localStorage.setItem('desktop.workbenchRestoreSession', 'true');
    const next = await desktop();
    expect(store().focusStack).toEqual([left, right]);
    expect(next.root.querySelector('[data-wb-tiling-divider]')).toHaveAttribute('aria-valuenow', '60');
    expect(shell(left)).toHaveAttribute('data-display-mode', 'tiled-left');
    expect(shell(right)).toHaveAttribute('data-display-mode', 'tiled-right');
  });
});

describe('workbench layout commands', () => {
  it.each(['floating', 'immersive'])('applies the green-button command once from %s even on key repeat', async (entry) => {
    const { left, right, user } = await split(true);
    const zoom = shell(right).querySelector<HTMLElement>('.wb-traffic-zoom')!;
    if (entry === 'immersive') {
      fireEvent.click(zoom);
      expect(isWindowImmersive(right)).toBe(true);
      zoom.focus();
      await user.keyboard('{ArrowDown}{Escape}');
      expect(isWindowImmersive(right)).toBe(true);
      expect(zoom).toHaveFocus();
    }
    shell(right).querySelector<HTMLElement>('.wb-traffic-min')!.focus();
    await user.tab();
    expect(zoom).toHaveFocus();
    await user.keyboard('{ArrowDown}{ArrowRight}{Enter}');
    expect(isWindowImmersive(right)).toBe(false);
    expect(store().windows[right].displayMode).toBe('tiled-right');
    expect(store().desktopSize.w).toBe(1280);
    expect(shell(right).style.width).toBe('628px');
    expect(shell(left).style.width).toBe('628px');
    expect(zoom).toHaveFocus();
    expect(keyOnFocus('Enter', { repeat: true })).toBe(false);
    expect(store().windows[right].displayMode).toBe('tiled-right');
  });

  it('changes left/right into top/bottom through Option and returns through the window menu', async () => {
    const { root, left, right, user } = await split();
    const fields = [left, right].map((id) => within(shell(id)).getByLabelText('Document'));
    fireEvent.change(fields[0], { target: { value: 'Chapter A' } });
    fireEvent.change(fields[1], { target: { value: '章节 B' } });
    for (const id of [left, right]) {
      await act(async () => store().focusWindow(id));
      const zoom = shell(id).querySelector<HTMLElement>('.wb-traffic-zoom')!;
      zoom.focus();
      keyOnFocus('ArrowDown', { altKey: true });
      keyOnFocus(id === left ? 'ArrowUp' : 'ArrowDown', { altKey: true });
      keyOnFocus('Enter', { altKey: true });
      fireEvent.keyUp(zoom, { key: 'Alt' });
      expect(zoom).toHaveFocus();
    }
    expect(store().windows[left].displayMode).toBe('tiled-top');
    expect(store().windows[right].displayMode).toBe('tiled-bottom');
    expect(root.querySelector('[data-wb-tiling-divider]')).toBeNull();
    resize(844, 218);
    expect(shell(left).style.height).toBe('97px');
    expect(shell(right).style.top).toBe('113px');
    expect(shell(right).style.width).toBe('828px');
    resize(1280, 758);
    for (const id of [left, right]) {
      await act(async () => store().focusWindow(id));
      await user.click(screen.getByTestId('wb-menubar-windowmenu'));
      await user.click(screen.getByTestId(id === left ? 'wb-menubar-window-tile-left' : 'wb-menubar-window-tile-right'));
    }
    expect(root.querySelector('[data-wb-tiling-divider]')).toHaveAttribute('aria-valuenow', '50');
    expect(within(shell(left)).getByLabelText('Document')).toHaveValue('Chapter A');
    expect(within(shell(right)).getByLabelText('Document')).toHaveValue('章节 B');
  });

  it('does not move a split when pressing an arrow on the restore button', async () => {
    const { pair } = await split();
    screen.getByTestId('wb-tiling-restore-button').focus();
    keyOnFocus('ArrowLeft');
    expect(store().tilingRatios[pair]).toBeUndefined();
  });

  it('does not select a tile with a repeated activation key', async () => {
    const { right } = await split();
    const zoom = shell(right).querySelector<HTMLElement>('.wb-traffic-zoom')!;
    zoom.focus();
    keyOnFocus('ArrowDown');
    keyOnFocus('Enter', { repeat: true });
    expect(zoom).toHaveAttribute('aria-expanded', 'true');
    expect(store().windows[right].displayMode).toBe('tiled-right');
  });

  it('uses the foremost four windows for the desktop tile command even in a single clock tick', async () => {
    const { root, user } = await desktop();
    const ids: string[] = [];
    const now = vi.spyOn(Date, 'now').mockReturnValue(100000);
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        ids.push(workbenchBus.launch({ typeId: appId, instanceKey: String(i), reason: 'api' })!);
      }
    });
    now.mockRestore();
    fireEvent.contextMenu(root, { clientX: 12, clientY: 12 });
    await user.click(screen.getByText('平铺全部窗口'));
    expect(ids.map((id) => store().windows[id].displayMode))
      .toEqual(['floating', 'tiled-br', 'tiled-bl', 'tiled-tr', 'tiled-tl']);
  });

  it('leaves an already closing window out of a second tiling command', async () => {
    const { left, right, root } = await split();
    await act(async () => {
      fireEvent.click(shell(right).querySelector('.wb-traffic-close')!);
    });
    expect(store().transientPhases[right]).toBe('closing');
    fireEvent.contextMenu(root, { clientX: 12, clientY: 12 });
    fireEvent.click(screen.getByText('平铺全部窗口'));
    expect(store().windows[left].displayMode).toBe('maximized');
    expect(store().transientPhases[right]).toBe('closing');
  });

  it('keeps the surviving pane at its own geometry after losing a peer while dragging at 60%', async () => {
    const { left, right, divider, pair } = await split();
    act(() => store().setTilingRatio(pair, 0.6));
    pointer(divider, 'pointerdown', 766);
    pointer(window, 'pointermove', 830);
    act(() => store().minimizeWindow(right));
    expect(shell(left).style.width).toBe('628px');
    expect(store().tilingRatios[pair]).toBeCloseTo(0.6);
    act(() => store().focusWindow(right));
    expect(shell(left).style.width).toBe('754px');
  });

  it('keeps guarded drafts and background projections through closing all windows of one app', async () => {
    const { left, right, user } = await split();
    let draft!: string;
    let task!: string;
    const projection = { typeId: taskTypeId, instanceKey: 'running', title: 'Running', background: true };
    await act(async () => {
      draft = workbenchBus.launch({ typeId: appId, instanceKey: 'draft', reason: 'api' })!;
      task = workbenchBus.project(projection)!;
    });
    const input = await within(shell(draft)).findByLabelText('Document');
    fireEvent.change(input, { target: { value: '未提交的草稿' } });
    resize(360, 640);
    resize(844, 254);
    await user.click(screen.getByTestId('wb-menubar-appmenu'));
    await user.click(screen.getByTestId('wb-menubar-app-close-all'));
    for (const id of [left, right]) {
      if (shell(id)) fireEvent.animationEnd(shell(id));
    }
    await waitFor(() => expect(Object.keys(store().windows).sort()).toEqual([draft, task].sort()));
    expect(workbenchBus.project(projection)).toBe(task);
    expect(store().focusStack.at(-1)).toBe(draft);
    expect(within(shell(draft)).getByLabelText('Document')).toBe(input);
    expect(input).toHaveValue('未提交的草稿');
  });

  it('closes the current and last app windows from the status menu without stale focus or a separator', async () => {
    const { left, right, root, user } = await split();
    const trigger = screen.getByTestId('wb-menubar-appmenu');
    for (const id of [right, left]) {
      expect(store().focusStack.at(-1)).toBe(id);
      await user.click(trigger);
      await user.keyboard('{ArrowDown}{Enter}');
      if (shell(id)) fireEvent.animationEnd(shell(id));
      await waitFor(() => expect(store().windows[id]).toBeUndefined());
      expect(root.querySelector('[data-wb-tiling-divider]')).toBeNull();
    }
    expect(store().focusStack).toEqual([]);
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('wb-menubar-app-all-apps')).toHaveFocus();
  });

  it.each(['center', 'clock'])('returns focus to %s after cycling from another status menu', async (to) => {
    const { user } = await desktop();
    const trigger = screen.getByTestId('wb-menubar-' + to);
    await user.click(screen.getByTestId(to === 'center' ? 'wb-menubar-windowmenu' : 'wb-menubar-brand'));
    await user.keyboard(to === 'center' ? '{ArrowRight}' : '{ArrowLeft}');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(keyOnFocus('Enter', { repeat: true })).toBe(false);
  });
});
