import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuSub,
  AppMenuSubContent,
  AppMenuSubLevelProvider,
  AppMenuSubTrigger,
  AppMenuTrigger,
} from './AppMenu';

function renderSubmenu(openOnClick = false) {
  render(
    <AppMenu open>
      <AppMenuTrigger asChild>
        <button type="button">Root trigger</button>
      </AppMenuTrigger>
      <AppMenuContent>
        <AppMenuItem>Before</AppMenuItem>
        <AppMenuSub openOnClick={openOnClick}>
          <AppMenuSubTrigger>More</AppMenuSubTrigger>
          <AppMenuSubContent>
            <AppMenuItem>Alpha</AppMenuItem>
            <AppMenuItem>Beta</AppMenuItem>
          </AppMenuSubContent>
        </AppMenuSub>
        <AppMenuItem>After</AppMenuItem>
      </AppMenuContent>
    </AppMenu>,
  );

  return screen.getByRole('menuitem', { name: 'More' });
}

describe('AppMenu submenu keyboard contract', () => {
  it.each(['{Enter}', ' '])('%s opens a native dropdown trigger without the synthesized click closing it', async (key) => {
    const user = userEvent.setup();
    const Harness = () => {
      const [open, setOpen] = React.useState(false);
      return (
        <AppMenu open={open} onOpenChange={setOpen}>
          <AppMenuTrigger asChild>
            <button type="button">Actions</button>
          </AppMenuTrigger>
          <AppMenuContent>
            <AppMenuItem>First action</AppMenuItem>
          </AppMenuContent>
        </AppMenu>
      );
    };
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();

    await user.keyboard(key);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    // APG 契约（11aefd899 起）：键盘打开直接聚焦当前选中项（无选中则第一项），
    // 不再先落菜单容器；指针打开才保持焦点在菜单壳。
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'First action' })).toHaveFocus());
    // 方向键从首项继续漫游（单项菜单循环回自身）
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'First action' })).toHaveFocus();
  });

  it.each(['Enter', ' ', 'ArrowRight'])('%s opens the default hover submenu and focuses its first item', async (key) => {
    const trigger = renderSubmenu();
    trigger.focus();

    fireEvent.keyDown(trigger, { key });

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus());
  });

  it('does not reset root menu focus when a controlled parent rerenders', async () => {
    const renderMenu = (version: number) => (
      <AppMenu open className={`version-${version}`}>
        <AppMenuTrigger asChild>
          <button type="button">Actions</button>
        </AppMenuTrigger>
        <AppMenuContent>
          <AppMenuItem>First action</AppMenuItem>
          <AppMenuItem>Second action</AppMenuItem>
        </AppMenuContent>
      </AppMenu>
    );
    const view = render(renderMenu(1));
    await screen.findByRole('menuitem', { name: 'First action' });
    const second = screen.getByRole('menuitem', { name: 'Second action' });
    // 打开后焦点先落在菜单容器上；随后模拟用户把焦点移到某个菜单项
    await waitFor(() => expect(screen.getByRole('menu')).toHaveFocus());
    second.focus();

    view.rerender(renderMenu(2));
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });

    expect(second).toHaveFocus();
  });

  it('does not reset submenu focus when its parent rerenders', async () => {
    const renderMenu = (version: number) => (
      <div data-version={version}>
        <AppMenu open>
          <AppMenuTrigger asChild>
            <button type="button">Root trigger</button>
          </AppMenuTrigger>
          <AppMenuContent>
            <AppMenuSub>
              <AppMenuSubTrigger>More</AppMenuSubTrigger>
              <AppMenuSubContent>
                <AppMenuItem>Alpha</AppMenuItem>
                <AppMenuItem>Beta</AppMenuItem>
              </AppMenuSubContent>
            </AppMenuSub>
          </AppMenuContent>
        </AppMenu>
      </div>
    );
    const view = render(renderMenu(1));
    const trigger = screen.getByRole('menuitem', { name: 'More' });
    fireEvent.keyDown(trigger, { key: 'ArrowRight' });
    const alpha = await screen.findByRole('menuitem', { name: 'Alpha' });
    const beta = screen.getByRole('menuitem', { name: 'Beta' });
    await waitFor(() => expect(alpha).toHaveFocus());
    beta.focus();

    view.rerender(renderMenu(2));
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    });

    expect(beta).toHaveFocus();
  });

  it('supports roving focus and returns to the trigger with ArrowLeft or Escape', async () => {
    const trigger = renderSubmenu();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowRight' });

    const alpha = await screen.findByRole('menuitem', { name: 'Alpha' });
    const submenu = alpha.closest('[role="menu"]');
    expect(submenu).not.toBeNull();
    const beta = within(submenu as HTMLElement).getByRole('menuitem', { name: 'Beta' });
    await waitFor(() => expect(alpha).toHaveFocus());

    fireEvent.keyDown(alpha, { key: 'ArrowDown' });
    expect(beta).toHaveFocus();
    fireEvent.keyDown(beta, { key: 'Home' });
    expect(alpha).toHaveFocus();
    fireEvent.keyDown(alpha, { key: 'End' });
    expect(beta).toHaveFocus();
    fireEvent.keyDown(beta, { key: 'ArrowUp' });
    expect(alpha).toHaveFocus();

    fireEvent.keyDown(alpha, { key: 'ArrowLeft' });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menuitem', { name: 'Alpha' })).not.toBeInTheDocument();

    fireEvent.keyDown(trigger, { key: 'Enter' });
    const reopenedAlpha = await screen.findByRole('menuitem', { name: 'Alpha' });
    await waitFor(() => expect(reopenedAlpha).toHaveFocus());
    fireEvent.keyDown(reopenedAlpha, { key: 'Escape' });

    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getAllByRole('menu')).toHaveLength(1);
  });

  it('lets a second Escape reach the root after leaving a submenu', async () => {
    const onOpenChange = vi.fn();
    render(
      <AppMenu open onOpenChange={onOpenChange}>
        <AppMenuContent>
          <AppMenuSub>
            <AppMenuSubTrigger>Group</AppMenuSubTrigger>
            <AppMenuSubContent><AppMenuItem>Action</AppMenuItem></AppMenuSubContent>
          </AppMenuSub>
        </AppMenuContent>
      </AppMenu>,
    );
    const trigger = screen.getByRole('menuitem', { name: 'Group' });
    fireEvent.keyDown(trigger, { key: 'ArrowRight' });
    const action = await screen.findByRole('menuitem', { name: 'Action' });
    await waitFor(() => expect(action).toHaveFocus());
    fireEvent.keyDown(action, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('preserves caret navigation and focus between fields inside a positioned submenu', async () => {
    render(
      <AppMenuSubLevelProvider>
        <AppMenuSub>
          <AppMenuSubTrigger>Link</AppMenuSubTrigger>
          <AppMenuSubContent style={{ width: 240 }}>
            <input aria-label="Text" />
            <input aria-label="Address" />
          </AppMenuSubContent>
        </AppMenuSub>
      </AppMenuSubLevelProvider>,
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Link' }));
    expect(screen.getByRole('menu')).toHaveStyle({ position: 'fixed', width: '240px' });
    const text = screen.getByRole('textbox', { name: 'Text' });
    const address = screen.getByRole('textbox', { name: 'Address' });
    text.focus();
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      expect(fireEvent.keyDown(text, { key })).toBe(true);
    }
    address.focus();
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 150)); });
    expect(address).toHaveFocus();
    fireEvent.keyDown(address, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('skips briefly crossed submenus and switches siblings immediately on click', () => {
    vi.useFakeTimers();
    try {
      render(
        <AppMenuSubLevelProvider hoverDelay={220}>
          {['Convert', 'Layout'].map((name) => (
            <AppMenuSub key={name}>
              <AppMenuSubTrigger>{name}</AppMenuSubTrigger>
              <AppMenuSubContent><AppMenuItem>{name} action</AppMenuItem></AppMenuSubContent>
            </AppMenuSub>
          ))}
        </AppMenuSubLevelProvider>,
      );
      const convert = screen.getByRole('menuitem', { name: 'Convert' });
      const layout = screen.getByRole('menuitem', { name: 'Layout' });
      fireEvent.mouseEnter(convert);
      act(() => { vi.advanceTimersByTime(100); });
      fireEvent.mouseLeave(convert);
      act(() => { vi.advanceTimersByTime(300); });
      expect(screen.queryByRole('menu')).toBeNull();
      fireEvent.mouseEnter(convert);
      act(() => { vi.advanceTimersByTime(220); });
      expect(convert).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(layout);
      expect(convert).toHaveAttribute('aria-expanded', 'false');
      expect(layout).toHaveAttribute('aria-expanded', 'true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps keyboard entry available for click-open submenus', async () => {
    const trigger = renderSubmenu(true);
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowRight' });

    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Alpha' })).toHaveFocus());
  });

  it('opens the default submenu by click for a coarse pointer', () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const trigger = renderSubmenu();
      fireEvent.click(trigger);

      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('menuitem', { name: 'Alpha' })).toBeInTheDocument();
    } finally {
      cleanup();
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('cancels a pending focus handoff when the submenu closes immediately', async () => {
    const trigger = renderSubmenu();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowRight' });
    expect(screen.getByRole('menuitem', { name: 'Alpha' })).toBeInTheDocument();

    fireEvent.keyDown(trigger, { key: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByRole('menuitem', { name: 'Alpha' })).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });
  });
});
