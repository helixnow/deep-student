import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DsDialog } from '../DsDialog';
import {
  AppMenu, AppMenuContent, AppMenuItem, AppMenuSub, AppMenuSubContent,
  AppMenuSubTrigger, AppMenuSwitchItem, AppMenuTrigger,
} from './AppMenu';

describe('AppMenu keyboard and touch actions', () => {
  it('reveals checked rows as focus enters a scrollable menu and its submenu', async () => {
    render(
      <AppMenu>
        <AppMenuTrigger>Options</AppMenuTrigger>
        <AppMenuContent maxHeight={100}>
          <AppMenuItem>First</AppMenuItem>
          <AppMenuItem checked>Selected</AppMenuItem>
          <AppMenuSub>
            <AppMenuSubTrigger>More</AppMenuSubTrigger>
            <AppMenuSubContent>
              <AppMenuItem>Second</AppMenuItem>
              <AppMenuItem checked>Active</AppMenuItem>
            </AppMenuSubContent>
          </AppMenuSub>
        </AppMenuContent>
      </AppMenu>,
    );
    fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
    const selected = screen.getByText('Selected').closest('button')!;
    selected.scrollIntoView = vi.fn();
    await waitFor(() => expect(selected).toHaveFocus());
    expect(selected.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }));
    fireEvent.keyDown(screen.getByText('More'), { key: 'ArrowRight' });
    const active = screen.getByText('Active').closest('button')!;
    active.scrollIntoView = vi.fn();
    await waitFor(() => expect(active).toHaveFocus());
    expect(active.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }));
  });

  it('exposes a nested action to arrows and activates only that action', async () => {
    const primary = vi.fn();
    const secondary = vi.fn();
    const user = userEvent.setup();
    render(
      <AppMenu>
        <AppMenuTrigger>Options</AppMenuTrigger>
        <AppMenuContent>
          <AppMenuItem onClick={primary} suffix={<button onClick={secondary}>Edit</button>}>
            Open
          </AppMenuItem>
          <AppMenuItem>Next</AppMenuItem>
        </AppMenuContent>
      </AppMenu>,
    );
    fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
    const row = screen.getByRole('menuitem', { name: /Open/ });
    await waitFor(() => expect(row).toHaveFocus());
    const edit = screen.getByRole('button', { name: 'Edit' });
    await user.keyboard('{ArrowDown}');
    expect(edit).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.click(edit);
    expect(secondary).toHaveBeenCalledTimes(2);
    expect(primary).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeVisible();
    await user.keyboard('{ArrowUp}{Enter}');
    expect(primary).toHaveBeenCalledOnce();
  });

  it('does not dismiss search or navigate rows when a composition owns Escape or arrows', () => {
    render(
      <AppMenu>
        <AppMenuTrigger>搜索</AppMenuTrigger>
        <AppMenuContent showSearch searchPlaceholder="查找操作">
          <AppMenuItem>移动</AppMenuItem>
        </AppMenuContent>
      </AppMenu>,
    );
    fireEvent.click(screen.getByRole('button'));
    const field = screen.getByRole('searchbox', { name: '查找操作' });
    field.focus();
    fireEvent.keyDown(field, { key: 'ArrowDown', isComposing: true });
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key: 'Escape', keyCode: 229 });
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps a single named checkbox control for an inline switch', () => {
    const toggle = vi.fn();
    render(
      <AppMenu open>
        <AppMenuContent>
          <AppMenuSwitchItem checked onCheckedChange={toggle}>知识库</AppMenuSwitchItem>
        </AppMenuContent>
      </AppMenu>,
    );
    const control = screen.getByRole('menuitemcheckbox', { name: '知识库', checked: true });
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(control.querySelector('.app-menu-switch')!);
    expect(toggle).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('dismisses on Tab without undoing the containing dialog’s focus loop', async () => {
    const user = userEvent.setup();
    render(
      <DsDialog open onOpenChange={vi.fn()} showClose={false}>
        <button>Previous</button>
        <AppMenu>
          <AppMenuTrigger>Options</AppMenuTrigger>
          <AppMenuContent><AppMenuItem>Rename</AppMenuItem></AppMenuContent>
        </AppMenu>
      </DsDialog>,
    );
    const trigger = await screen.findByRole('button', { name: 'Options' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('menuitem')).toHaveFocus());
    await user.tab();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'Previous' })).toHaveFocus();
  });

  it('does not revive an expanded child when reopening during the root exit transition', () => {
    vi.useFakeTimers();
    try {
      const menu = (open: boolean) => (
        <AppMenu open={open}>
          <AppMenuTrigger>Menu</AppMenuTrigger>
          <AppMenuContent>
            <AppMenuSub openOnClick>
              <AppMenuSubTrigger>Export</AppMenuSubTrigger>
              <AppMenuSubContent><AppMenuItem>PDF</AppMenuItem></AppMenuSubContent>
            </AppMenuSub>
          </AppMenuContent>
        </AppMenu>
      );
      const view = render(menu(true));
      fireEvent.click(screen.getByText('Export'));
      expect(screen.getAllByRole('menu')).toHaveLength(2);
      view.rerender(menu(false));
      expect(screen.queryByRole('menu')).toBeNull();
      view.rerender(menu(true));
      act(() => { vi.advanceTimersByTime(200); });
      expect(screen.getAllByRole('menu')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
