import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  AppMenu, AppMenuCheckboxItem, AppMenuContent, AppMenuItem, AppMenuSub,
  AppMenuSubContent, AppMenuSubTrigger, AppMenuSwitchItem, AppMenuTrigger,
} from './AppMenu';

function menu(children: React.ReactNode) {
  return (
    <AppMenu>
      <AppMenuTrigger>Actions</AppMenuTrigger>
      <AppMenuContent>
        {children}
        <AppMenuItem disabled>Unavailable</AppMenuItem>
      </AppMenuContent>
    </AppMenu>
  );
}

async function open(key = 'Enter') {
  const trigger = screen.getByRole('button', { name: 'Actions' });
  trigger.focus();
  fireEvent.keyDown(trigger, { key });
  await waitFor(() => expect(screen.getByRole('menu')).toHaveClass('app-menu-open'));
  return trigger;
}

describe('AppMenu navigation across changing rows and levels', () => {
  it('opens upwards at the last enabled action and wraps in both directions', async () => {
    const user = userEvent.setup();
    render(menu(
      <>
        <AppMenuItem>First</AppMenuItem>
        <AppMenuItem hidden>Hidden</AppMenuItem>
        <AppMenuItem>Last</AppMenuItem>
      </>,
    ));
    await open('ArrowUp');
    const last = screen.getByRole('menuitem', { name: 'Last' });
    await waitFor(() => expect(last).toHaveFocus());
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'First' })).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(last).toHaveFocus();
  });

  it.each(['disabled', 'removed'])('does not activate a replacement when the focused row is %s', async (reason) => {
    const user = userEvent.setup();
    const run = vi.fn();
    const rows = (busy: boolean) => menu(
      <>
        {(!busy || reason !== 'removed') && <AppMenuItem checked disabled={busy}>Retry</AppMenuItem>}
        <AppMenuItem destructive onClick={run}>Discard</AppMenuItem>
      </>,
    );
    const view = render(rows(false));
    const trigger = await open();
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Retry' })).toHaveFocus());
    view.rerender(rows(true));
    await waitFor(() => expect(screen.getByRole('menu')).toHaveFocus());
    await user.keyboard('{Enter}');
    expect(run).not.toHaveBeenCalled();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Discard' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
  });

  it('keeps arrows and successive Escapes in the right layer while child data reloads', async () => {
    const user = userEvent.setup();
    let setLoading!: (next: boolean) => void;
    function Files() {
      const [loading, update] = React.useState(false);
      setLoading = update;
      return loading
        ? <AppMenuItem key="loading" disabled>Loading</AppMenuItem>
        : <AppMenuItem key="ready">Report</AppMenuItem>;
    }
    render(menu(
      <AppMenuSub>
        <AppMenuSubTrigger>Projects</AppMenuSubTrigger>
        <AppMenuSubContent>
          <AppMenuSub>
            <AppMenuSubTrigger>Files</AppMenuSubTrigger>
            <AppMenuSubContent><Files /></AppMenuSubContent>
          </AppMenuSub>
        </AppMenuSubContent>
      </AppMenuSub>,
    ));
    const trigger = await open();
    const projects = screen.getByRole('menuitem', { name: 'Projects' });
    await waitFor(() => expect(projects).toHaveFocus());
    await user.keyboard('{ArrowRight}');
    const files = screen.getByRole('menuitem', { name: 'Files' });
    await waitFor(() => expect(files).toHaveFocus());
    await user.keyboard('{ArrowRight}');
    const panel = screen.getByRole('menu', { name: 'Files' });
    await waitFor(() => expect(within(panel).getByRole('menuitem')).toHaveFocus());
    act(() => setLoading(true));
    await waitFor(() => expect(panel).toHaveFocus());
    await user.keyboard('{ArrowUp}{ArrowDown}{Home}{End}');
    expect(panel).toHaveFocus();
    act(() => setLoading(false));
    await user.keyboard('{ArrowDown}');
    expect(within(panel).getByRole('menuitem', { name: 'Report' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(files).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(projects).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
  });

  it('keeps keyboard input in the child after tapping a click-open trigger', async () => {
    const user = userEvent.setup();
    const unexpected = vi.fn();
    const choose = vi.fn();
    render(menu(
      <>
        <AppMenuSub openOnClick>
          <AppMenuSubTrigger>Export</AppMenuSubTrigger>
          <AppMenuSubContent>
            <AppMenuItem disabled>PDF</AppMenuItem>
            <AppMenuItem onClick={choose}>Markdown</AppMenuItem>
          </AppMenuSubContent>
        </AppMenuSub>
        <AppMenuItem destructive onClick={unexpected}>Delete</AppMenuItem>
      </>,
    ));
    await user.click(screen.getByRole('button'));
    await user.click(screen.getByRole('menuitem', { name: 'Export' }));
    await waitFor(() => expect(screen.getByRole('menu', { name: 'Export' })).toHaveFocus());
    await user.keyboard('{ArrowDown}{Enter}');
    expect(choose).toHaveBeenCalledOnce();
    expect(unexpected).not.toHaveBeenCalled();
  });

  it('disarms an open submenu when its trigger becomes disabled', async () => {
    const user = userEvent.setup();
    const run = vi.fn();
    const rows = (busy: boolean) => menu(
      <AppMenuSub>
        <AppMenuSubTrigger disabled={busy} onClick={run}>Upload</AppMenuSubTrigger>
        <AppMenuSubContent><AppMenuItem onClick={run}>Send</AppMenuItem></AppMenuSubContent>
      </AppMenuSub>,
    );
    const view = render(rows(false));
    await open();
    const upload = screen.getByRole('menuitem', { name: 'Upload' });
    await waitFor(() => expect(upload).toHaveFocus());
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Send' })).toHaveFocus());
    view.rerender(rows(true));
    expect(upload).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('menu')).toHaveFocus();
    fireEvent.click(upload);
    await user.keyboard('{Enter}');
    expect(run).not.toHaveBeenCalled();
  });

  it('does not invoke an unavailable row’s keyboard handler or a custom checkbox click', () => {
    const run = vi.fn();
    render(
      <AppMenu open>
        <AppMenuContent>
          <AppMenuCheckboxItem disabled onClick={run} onKeyDown={run}>Archived</AppMenuCheckboxItem>
          <AppMenuSwitchItem disabled onClick={run} onKeyDown={run}>Online</AppMenuSwitchItem>
        </AppMenuContent>
      </AppMenu>,
    );
    for (const control of screen.getAllByRole('menuitemcheckbox')) {
      fireEvent.keyDown(control, { key: 'Enter' });
      fireEvent.click(control);
    }
    expect(run).not.toHaveBeenCalled();
  });
});
