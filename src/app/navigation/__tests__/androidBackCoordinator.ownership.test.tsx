import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { OverlayCoordinatorProvider } from '@/components/shared/OverlayCoordinator';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import {
  AppMenu, AppMenuContent, AppMenuItem, AppMenuSub, AppMenuSubContent, AppMenuSubTrigger, AppMenuTrigger,
} from '@/components/ui/app-menu/AppMenu';
import { Dialog, DialogContent } from '@/components/ui/shad/Dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { WorkbenchSidebarLayout } from '@/features/workbench/apps/system/SystemWindowShared';
import { useNavigationShortcuts } from '@/hooks/useNavigationShortcuts';
import { handleBackWithinView, registerBackHandler as registerPlatformHandler } from '@/platform/navigation/backHandlers';
import { BACK_PRIORITY, installAndroidBackBridge, registerBackHandler } from '../androidBackCoordinator';

const page = vi.fn(() => true);
const dispose: Array<() => void> = [];
const back = () => act(() => { expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true); });

beforeEach(() => {
  dispose.push(installAndroidBackBridge(), registerBackHandler(page, BACK_PRIORITY.navigation));
  // jsdom has no layout. Preserve the actual focus, window and visibility guards.
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
    return this.parentElement;
  });
});

afterEach(() => {
  cleanup();
  dispose.splice(0).forEach(fn => fn());
  page.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('shares registration order across both entry points without leaking the page fallback to shortcuts', () => {
  const order: string[] = [];
  const removeOlder = registerPlatformHandler(() => { order.push('older'); return true; });
  const removeNewer = registerBackHandler(() => { order.push('newer'); return true; });
  dispose.push(removeOlder, removeNewer);
  expect(handleBackWithinView()).toBe(true);
  removeNewer();
  back();
  removeOlder();
  expect(order).toEqual(['newer', 'older']);
  expect(handleBackWithinView()).toBe(false);
  expect(page).not.toHaveBeenCalled();
  back();
  expect(page).toHaveBeenCalledOnce();
});

function Drawer({ children }: { children: React.ReactNode }) {
  return (
    <OverlayCoordinatorProvider>
      <WorkbenchSidebarLayout sizeClass="compact" navLabel="Files" sidebar={
        <div data-wb-drawer-stay="">{children}</div>
      }>
        Editor
      </WorkbenchSidebarLayout>
    </OverlayCoordinatorProvider>
  );
}

function openDrawer() {
  const handle = document.querySelector<HTMLButtonElement>('[data-wb-sys-drawer-handle]')!;
  fireEvent.click(handle);
  return handle;
}

it('returns focus to the invoking button within a non-focusable context row on Android Back', async () => {
  render(
    <Drawer>
      <AppMenu mode="context">
        <AppMenuTrigger asChild longPress>
          <div role="option">
            <button data-long-press-target="">Study notes</button>
            <button>More</button>
          </div>
        </AppMenuTrigger>
        <AppMenuContent><AppMenuItem>Rename</AppMenuItem></AppMenuContent>
      </AppMenu>
    </Drawer>,
  );
  const handle = openDrawer();
  const button = screen.getByRole('button', { name: 'Study notes' });
  button.focus();
  fireEvent.keyDown(button, { key: 'F10', shiftKey: true });
  await waitFor(() => expect(screen.getByRole('menuitem')).toHaveFocus());
  back();
  expect(button).toHaveFocus();
  expect(handle).toHaveAttribute('aria-expanded', 'true');
  back();
  expect(handle).toHaveFocus();
  expect(page).not.toHaveBeenCalled();
});

it('restores the textarea and its backward selection when a context menu consumes Escape', async () => {
  render(
    <AppMenu mode="context">
      <AppMenuTrigger asChild><textarea aria-label="Draft" defaultValue="笔记 Draft text" /></AppMenuTrigger>
      <AppMenuContent><AppMenuItem>Copy</AppMenuItem></AppMenuContent>
    </AppMenu>,
  );
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox');
  editor.focus();
  editor.setSelectionRange(3, 8, 'backward');
  fireEvent.keyDown(editor, { key: 'F10', shiftKey: true });
  const item = screen.getByRole('menuitem');
  await waitFor(() => expect(item).toHaveFocus());
  fireEvent.keyDown(item, { key: 'Escape' });
  expect(editor).toHaveFocus();
  expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([3, 8, 'backward']);
});

it('cancels the topmost confirmation before its parent dialog on Escape', async () => {
  const close = vi.fn();
  const cancel = vi.fn();
  const discard = vi.fn();
  function Editor() {
    const [ask, setAsk] = React.useState(false);
    return (
      <OverlayCoordinatorProvider>
        <Dialog open onOpenChange={close}>
          <DialogContent>
            <button onClick={() => setAsk(true)}>Leave</button>
            <DsAlertDialog open={ask} onOpenChange={setAsk} title="Discard?" onCancel={cancel} onConfirm={discard} />
          </DialogContent>
        </Dialog>
      </OverlayCoordinatorProvider>
    );
  }
  render(<Editor />);
  const leave = await screen.findByRole('button', { name: 'Leave' });
  leave.focus();
  fireEvent.click(leave);
  fireEvent.keyDown(await screen.findByRole('alertdialog'), { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
  expect(discard).not.toHaveBeenCalled();
  back();
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
  expect(page).not.toHaveBeenCalled();
});

it('leaves the drawer open on Escape before focus moves from the trigger into the menu', () => {
  render(
    <Drawer>
      <AppMenu>
        <AppMenuTrigger>Actions</AppMenuTrigger>
        <AppMenuContent><AppMenuItem>Rename</AppMenuItem></AppMenuContent>
      </AppMenu>
    </Drawer>,
  );
  const handle = openDrawer();
  const trigger = screen.getByRole('button', { name: 'Actions' });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'Enter' });
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  fireEvent.keyDown(trigger, { key: 'Escape' });
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(handle).toHaveAttribute('aria-expanded', 'true');
  expect(trigger).toHaveFocus();
  back();
  expect(handle).toHaveFocus();
  expect(page).not.toHaveBeenCalled();
});

it.each(['Escape', 'mouse back on trigger', 'mouse back outside'])('closes only the drawer hint via %s', async key => {
  const navigate = vi.fn();
  function View() {
    useNavigationShortcuts({ onBack: navigate, onForward: vi.fn(), canGoBack: true, canGoForward: false });
    return (
      <Drawer>
        <Tooltip delayDuration={0}>
          <TooltipTrigger asChild><button>Info</button></TooltipTrigger>
          <TooltipContent>Details</TooltipContent>
        </Tooltip>
      </Drawer>
    );
  }
  render(<View />);
  const handle = openDrawer();
  const info = screen.getByRole('button', { name: 'Info' });
  info.getBoundingClientRect = () => new DOMRect(10, 28, 44, 44);
  act(() => info.focus());
  fireEvent.mouseEnter(info);
  await screen.findByRole('tooltip');
  if (key === 'Escape') {
    fireEvent.keyDown(info, { key, isComposing: true });
    expect(screen.getByRole('tooltip')).toHaveAttribute('data-state', 'open');
    fireEvent.keyDown(info, { key });
  } else {
    const target = key === 'mouse back on trigger' ? info : document.body;
    fireEvent(target, new MouseEvent('pointerdown', { button: 3, bubbles: true, cancelable: true }));
    fireEvent.mouseDown(target, { button: 3 });
  }
  expect(document.querySelector('[role="tooltip"][data-state="open"]')).toBeNull();
  expect(handle).toHaveAttribute('aria-expanded', 'true');
  expect(info).toHaveFocus();
  expect(navigate).not.toHaveBeenCalled();
  back();
  expect(handle).toHaveFocus();
  expect(page).not.toHaveBeenCalled();
});

it.each(['Escape', 'Back'])('preserves the selected text and focus when a formatting popover closes via %s', key => {
  render(
    <OverlayCoordinatorProvider>
      <textarea aria-label="Draft" defaultValue="笔记 Draft text" />
      <Popover>
        <PopoverTrigger onMouseDown={e => e.preventDefault()}>Format</PopoverTrigger>
        <PopoverContent>Styles</PopoverContent>
      </Popover>
    </OverlayCoordinatorProvider>,
  );
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox');
  editor.focus();
  editor.setSelectionRange(3, 8, 'backward');
  const trigger = screen.getByRole('button', { name: 'Format' });
  fireEvent.mouseDown(trigger);
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  if (key === 'Back') back();
  else fireEvent.keyDown(editor, { key });
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(editor).toHaveFocus();
  expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([3, 8, 'backward']);
  expect(page).not.toHaveBeenCalled();
});

it.each(['Escape', 'mouse back'])('dismisses only the nested menu once on %s before focus moves', key => {
  const popover = vi.fn();
  const menu = vi.fn();
  const navigate = vi.fn();
  function Editor() {
    useNavigationShortcuts({ onBack: navigate, onForward: vi.fn(), canGoBack: true, canGoForward: false });
    return (
      <OverlayCoordinatorProvider>
        <Popover onOpenChange={popover}>
          <PopoverTrigger>Format</PopoverTrigger>
          <PopoverContent>
            <AppMenu onOpenChange={menu}>
              <AppMenuTrigger>Options</AppMenuTrigger>
              <AppMenuContent><AppMenuItem>Rename</AppMenuItem></AppMenuContent>
            </AppMenu>
          </PopoverContent>
        </Popover>
      </OverlayCoordinatorProvider>
    );
  }
  render(<Editor />);
  const format = screen.getByRole('button', { name: 'Format' });
  fireEvent.click(format);
  const options = screen.getByRole('button', { name: 'Options' });
  options.focus();
  fireEvent.keyDown(options, { key: 'Enter' });
  if (key === 'Escape') fireEvent.keyDown(options, { key });
  else fireEvent.mouseDown(document.body, { button: 3 });
  expect(menu.mock.calls).toEqual([[true], [false]]);
  expect(popover.mock.calls).toEqual([[true]]);
  expect(options).toHaveFocus();
  back();
  expect(popover.mock.calls).toEqual([[true], [false]]);
  expect(format).toHaveFocus();
  expect(navigate).not.toHaveBeenCalled();
  expect(page).not.toHaveBeenCalled();
});

it.each(['Back', 'Escape'])('ignores a background window’s portaled popover on %s', key => {
  const changed = vi.fn();
  const view = (focused: boolean) => (
    <>
      <div data-wb-window="" data-focused={focused || undefined}>
        <Popover onOpenChange={changed}>
          <PopoverTrigger>Format</PopoverTrigger>
          <PopoverContent>Styles</PopoverContent>
        </Popover>
      </div>
      <div data-wb-window="" data-focused={!focused || undefined}><textarea aria-label="Other window" /></div>
    </>
  );
  const app = render(view(true));
  fireEvent.click(screen.getByRole('button', { name: 'Format' }));
  expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'open');
  app.rerender(view(false));
  const editor = screen.getByRole('textbox');
  editor.focus();
  if (key === 'Back') back();
  else fireEvent.keyDown(editor, { key });
  expect(changed.mock.calls).toEqual([[true]]);
  expect(page).toHaveBeenCalledTimes(key === 'Back' ? 1 : 0);
  expect(editor).toHaveFocus();
  app.rerender(view(true));
  back();
  expect(changed.mock.calls).toEqual([[true], [false]]);
});

it.each(['root', 'submenu'])('keeps focus and Escape in the foreground editor during a background %s opening', level => {
  vi.useFakeTimers();
  const changed = vi.fn();
  const app = render(
    <>
      <div data-wb-window="A" data-focused="true">
        <AppMenu onOpenChange={changed}>
          <AppMenuTrigger>Actions</AppMenuTrigger>
          <AppMenuContent>
            <AppMenuSub>
              <AppMenuSubTrigger>Move</AppMenuSubTrigger>
              <AppMenuSubContent><AppMenuItem>Folder</AppMenuItem></AppMenuSubContent>
            </AppMenuSub>
          </AppMenuContent>
        </AppMenu>
      </div>
      <div data-wb-window="B"><textarea aria-label="Draft" /></div>
    </>,
  );
  const finishEntry = () => {
    act(() => { vi.advanceTimersByTime(50); }); // Two animation frames.
    act(() => { vi.advanceTimersByTime(50); }); // Deferred menu focus.
  };
  fireEvent.keyDown(screen.getByRole('button', { name: 'Actions' }), { key: 'Enter' });
  if (level === 'submenu') {
    finishEntry();
    const move = screen.getByRole('menuitem', { name: 'Move' });
    expect(move).toHaveFocus();
    fireEvent.keyDown(move, { key: 'ArrowRight' });
  }
  app.container.querySelector('[data-wb-window="A"]')!.removeAttribute('data-focused');
  app.container.querySelector('[data-wb-window="B"]')!.setAttribute('data-focused', 'true');
  const field = screen.getByRole('textbox');
  field.focus();
  finishEntry();
  expect(field).toHaveFocus();
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(changed.mock.calls).toEqual([[true]]);
  expect(field).toHaveFocus();
});

it.each(['Escape', 'Back'])('processes both layers exactly once when %s arrives first in a single task', async first => {
  const menu = vi.fn();
  render(
    <Drawer>
      <AppMenu onOpenChange={menu}>
        <AppMenuTrigger>Actions</AppMenuTrigger>
        <AppMenuContent><AppMenuItem>Rename</AppMenuItem></AppMenuContent>
      </AppMenu>
    </Drawer>,
  );
  const handle = openDrawer();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Actions' }), { key: 'Enter' });
  await waitFor(() => expect(screen.getByRole('menuitem')).toHaveFocus());
  const escape = () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true,
  }));
  act(() => {
    if (first === 'Escape') escape();
    expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true);
    if (first === 'Back') escape();
  });
  expect(menu.mock.calls).toEqual([[true], [false]]);
  expect(handle).toHaveAttribute('aria-expanded', 'false');
  expect(handle).toHaveFocus();
  expect(page).not.toHaveBeenCalled();
});
