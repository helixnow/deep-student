import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DsAlertDialog, DsDialog } from '@/components/ui/DsDialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { Dialog, DialogContent } from '@/components/ui/shad/Dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/shad/Select';
import { MobileHeaderProvider } from '@/components/layout/MobileHeaderContext';
import { MobileLayoutProvider } from '@/components/layout/MobileLayoutContext';
import { MobileSlidingLayout } from '@/components/layout/MobileSlidingLayout';
import { FolderPickerDialog } from '@/features/learning-hub/components/finder/FolderPickerDialog';
import { WorkbenchSidebarLayout } from '@/features/workbench/apps/system/SystemWindowShared';
import { MobileEditorToolbar } from '@/features/notes/components/MobileEditorToolbar';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { BACK_PRIORITY, installAndroidBackBridge, registerBackHandler } from '../androidBackCoordinator';

vi.mock('@/dstu', () => ({ folderApi: { getFolderTree: async () => ({ ok: true, value: [] }) } }));

const goBack = vi.fn(() => true);
const disposers: Array<() => void> = [];
beforeEach(() => {
  disposers.push(installAndroidBackBridge(), registerBackHandler(goBack, BACK_PRIORITY.navigation));
});

afterEach(() => {
  cleanup();
  disposers.splice(0).forEach(dispose => dispose());
  goBack.mockClear();
});

const back = () => act(() => { expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true); });

function Options() {
  return (
    <Select>
      <SelectTrigger aria-label="Format" />
      <SelectContent>
        <SelectItem value="1">PDF</SelectItem>
        <SelectItem value="2">Markdown</SelectItem>
      </SelectContent>
    </Select>
  );
}

it.each(['dialog', 'popover', 'card'])('keeps a parent %s open while dismissing the Select inside it', async kind => {
  const close = vi.fn();
  if (kind === 'dialog') render(<Dialog open onOpenChange={close}><DialogContent><Options /></DialogContent></Dialog>);
  if (kind === 'popover') {
    render(
      <Popover onOpenChange={open => { if (!open) close(false); }}>
        <PopoverTrigger>Format settings</PopoverTrigger>
        <PopoverContent><Options /></PopoverContent>
      </Popover>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Format settings' }));
  }
  if (kind === 'card') render(<DsDialog open onOpenChange={close}><Options /></DsDialog>);
  fireEvent.keyDown(await screen.findByRole('combobox'), { key: 'Enter' });
  await screen.findByRole('listbox');
  back();
  expect(close).not.toHaveBeenCalled();
  expect(screen.queryByRole('listbox')).toBeNull();
  back();
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
  expect(goBack).not.toHaveBeenCalled();
});

function expandNoteToolbar() {
  const edit = vi.fn();
  render(
    <MobileEditorToolbar visible commands={{
      toggleBold: edit, toggleItalic: edit, insertHeading: edit, toggleBulletList: edit,
      toggleTaskList: edit, indent: edit, outdent: edit, insertImage: edit,
      openSlash: edit, undo: edit, redo: edit,
    }} />,
  );
  const toolbar = screen.getByTestId('mobile-editor-toolbar');
  toolbar.getClientRects = () => [toolbar.getBoundingClientRect()] as unknown as DOMRectList;
  fireEvent.click(toolbar.querySelector('[data-action="insert-toggle"]')!);
  return { toolbar, edit };
}

it('closes an inline folder picker before the expanded note toolbar without editing the note', async () => {
  const { toolbar, edit } = expandNoteToolbar();
  function Editor() {
    const [choose, setChoose] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setChoose(true)}>Move</button>
        <FolderPickerDialog inline open={choose} onOpenChange={setChoose} onConfirm={edit} title="选择目录" />
      </>
    );
  }
  render(<Editor />);
  fireEvent.click(screen.getByRole('button', { name: 'Move' }));
  await screen.findByRole('tree');
  const picker = screen.getByRole('dialog', { name: '选择目录' });
  picker.getClientRects = () => [picker.getBoundingClientRect()] as unknown as DOMRectList;
  back();
  expect(screen.queryByRole('dialog', { name: '选择目录' })).toBeNull();
  expect(toolbar).toHaveAttribute('data-inserting', 'true');
  back();
  expect(toolbar).not.toHaveAttribute('data-expanded');
  expect(edit).not.toHaveBeenCalled();
  expect(goBack).not.toHaveBeenCalled();
  back();
  expect(goBack).toHaveBeenCalledOnce();
});

it.each(['touchcancel', 'touchend'])('does not commit a half swipe on %s after the system owns it', end => {
  const change = vi.fn();
  const { container } = render(
    <ContainerSizeProvider width={360}>
      <MobileLayoutProvider>
        <MobileHeaderProvider>
          <MobileSlidingLayout sidebar={<div>Files</div>} sidebarOpen={false}
            onSidebarOpenChange={change} showSidebarAppNavigation={false}>
            <div>Note</div>
          </MobileSlidingLayout>
        </MobileHeaderProvider>
      </MobileLayoutProvider>
    </ContainerSizeProvider>,
  );
  const layout = container.firstElementChild as HTMLElement;
  Object.defineProperty(layout, 'clientWidth', { value: 360 });
  fireEvent(window, new Event('resize'));
  const swipe = () => {
    fireEvent.touchStart(layout, { touches: [{ clientX: 3, clientY: 40 }] });
    fireEvent.touchMove(layout, { touches: [{ clientX: 203, clientY: 40 }] });
  };
  swipe();
  if (end === 'touchcancel') fireEvent.touchCancel(layout);
  back();
  fireEvent.touchEnd(layout, { touches: [] });
  expect(goBack).toHaveBeenCalledOnce();
  expect(change).not.toHaveBeenCalled();
  swipe();
  fireEvent.touchEnd(layout, { touches: [] });
  expect(change).toHaveBeenCalledExactlyOnceWith(true);
});

it('lets the focused compact drawer clear a local edit before closing, leaving the other window alone', () => {
  const changed = vi.fn();
  function Drawer({ name, focused }: { name: string; focused: boolean }) {
    const [query, setQuery] = useState('未保存 / Draft');
    return (
      <div data-wb-window="" data-focused={focused || undefined}>
        <WorkbenchSidebarLayout sizeClass="compact" navLabel={name}
          onDrawerOpenChange={open => changed(name, open)}
          sidebar={<input aria-label={name} value={query} onChange={e => setQuery(e.target.value)}
            data-wb-drawer-escape={query ? '' : undefined}
            onKeyDown={e => {
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setQuery(''); }
            }} />}>
          <div>{name}</div>
        </WorkbenchSidebarLayout>
      </div>
    );
  }
  const { container } = render(<><Drawer name="cached" focused={false} /><Drawer name="active" focused /></>);
  const handles = container.querySelectorAll('.wb-sys-drawer-handle');
  handles.forEach(handle => fireEvent.click(handle));
  changed.mockClear();
  const field = screen.getByRole('textbox', { name: 'active' });
  field.focus();
  back();
  expect(field).toHaveValue('');
  expect(changed).not.toHaveBeenCalled();
  back();
  expect(changed).toHaveBeenCalledExactlyOnceWith('active', false);
  expect(handles[1]).toHaveFocus();
  expect(screen.getByRole('textbox', { name: 'cached' })).toHaveValue('未保存 / Draft');
  expect(goBack).not.toHaveBeenCalled();
  back();
  expect(goBack).toHaveBeenCalledOnce();
});

it('closes a compact drawer above an earlier panel and below its Select and unsaved prompt', async () => {
  const { toolbar, edit } = expandNoteToolbar();
  const cancel = vi.fn();
  const discard = vi.fn();
  function Drawer() {
    const [open, setOpen] = useState(false);
    const [confirm, setConfirm] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>Show files</button>
        <WorkbenchSidebarLayout sizeClass="compact" navLabel="Files" hideDrawerHandle
          drawerOpen={open} onDrawerOpenChange={value => setOpen(value)}
          sidebar={<div data-wb-drawer-stay>
            <Options />
            <button type="button" onClick={() => setConfirm(true)}>Leave</button>
            <DsAlertDialog open={confirm} onOpenChange={setConfirm} title="Discard?"
              onCancel={cancel} onConfirm={discard} />
          </div>}>
          <div>Note</div>
        </WorkbenchSidebarLayout>
      </>
    );
  }
  const view = render(<Drawer />);
  const show = screen.getByRole('button', { name: 'Show files' });
  show.focus();
  fireEvent.click(show);
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  await screen.findByRole('listbox');
  back();
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Files' })).toBeInTheDocument();
  const leave = screen.getByRole('button', { name: 'Leave' });
  leave.focus();
  fireEvent.click(leave);
  view.rerender(<Drawer />);
  back();
  expect(cancel).toHaveBeenCalledOnce();
  expect(discard).not.toHaveBeenCalled();
  expect(leave).toHaveFocus();
  expect(screen.getByRole('dialog', { name: 'Files' })).toBeInTheDocument();
  back();
  expect(show).toHaveFocus();
  expect(toolbar).toHaveAttribute('data-inserting', 'true');
  back();
  expect(toolbar).not.toHaveAttribute('data-expanded');
  expect(edit).not.toHaveBeenCalled();
  expect(goBack).not.toHaveBeenCalled();
});

it('routes Escape and system back to the currently focused window after switching drawers', () => {
  const changed = vi.fn();
  function Windows({ front }: { front: string }) {
    return <>{['A', 'B'].map(name => (
      <div key={name} data-wb-window="" data-focused={front === name || undefined}>
        <WorkbenchSidebarLayout sizeClass="compact" navLabel={name}
          onDrawerOpenChange={open => changed(name, open)} sidebar={<span>{name}</span>}>
          <div>Content</div>
        </WorkbenchSidebarLayout>
      </div>
    ))}</>;
  }
  const view = render(<Windows front="A" />);
  const handles = view.container.querySelectorAll<HTMLElement>('[data-wb-sys-drawer-handle]');
  fireEvent.click(handles[0]);
  view.rerender(<Windows front="B" />);
  fireEvent.click(handles[1]);
  changed.mockClear();
  fireEvent.keyDown(screen.getByRole('dialog', { name: 'B' }), { key: 'Escape' });
  expect(changed).toHaveBeenCalledExactlyOnceWith('B', false);
  expect(handles[1]).toHaveFocus();
  view.rerender(<Windows front="A" />);
  screen.getByRole('dialog', { name: 'A' }).focus();
  back();
  expect(changed.mock.calls).toEqual([['B', false], ['A', false]]);
  expect(handles[0]).toHaveFocus();
  expect(goBack).not.toHaveBeenCalled();
});

it('does not fall through the dialog to page history while its button hint is open', async () => {
  const close = vi.fn();
  render(
    <DsDialog open onOpenChange={close}>
      <Tooltip delayDuration={0}>
        <TooltipTrigger asChild><button type="button">Details</button></TooltipTrigger>
        <TooltipContent>Details help</TooltipContent>
      </Tooltip>
    </DsDialog>,
  );
  const trigger = screen.getByRole('button', { name: 'Details' });
  trigger.getBoundingClientRect = () => new DOMRect(30, 80, 40, 40);
  fireEvent.mouseEnter(trigger);
  await screen.findByRole('tooltip');
  back();
  expect(goBack).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(document.querySelector('[role="tooltip"][data-state="open"]')).toBeNull();
  back();
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
});
