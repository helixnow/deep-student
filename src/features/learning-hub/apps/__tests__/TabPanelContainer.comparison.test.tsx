import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { TabPanelContainer } from '../TabPanelContainer';
import { createTab } from '../../types/tabs';

// Node resolves the edge-light build, which omits panel registration and drag layout effects.
// Use the actual browser implementation for pointer handling and localStorage restoration.
vi.mock('react-resizable-panels', () => vi.importActual(
  process.cwd() + '/node_modules/react-resizable-panels/dist/react-resizable-panels.browser.js',
));

vi.mock('../UnifiedAppPanel', () => ({
  UnifiedAppPanel: ({ resourceId, isActive }: { resourceId: string; isActive: boolean }) =>
    <input aria-label={resourceId} disabled={!isActive} />,
}));
vi.mock('../../closeTabGate', () => ({ isTabDirty: (tab: { resourceId: string }) => tab.resourceId === 'dirty' }));

it('retains both reader instances through comparison and deactivates them behind a canvas', async () => {
  const tabs = ['a', 'b'].map(id => createTab({ resourceId: id, title: id, dstuPath: '/' + id, type: 'file' }));
  const [left, right] = tabs;
  const onPaneFocus = vi.fn();
  const pane = (active: string, compare = false, visible = true) =>
    <TabPanelContainer inlineComparison onPaneFocus={onPaneFocus} tabs={tabs} activeTabId={active}
      splitView={compare ? { rightTabId: right.tabId } : null} isSurfaceActive={visible}
      onClose={vi.fn()} onTitleChange={vi.fn()} />;
  const view = render(pane(right.tabId));
  const original = await view.findByLabelText('b') as HTMLInputElement;
  fireEvent.change(original, { target: { value: 'draft' } });
  view.rerender(pane(left.tabId));
  const other = await view.findByLabelText('a') as HTMLInputElement;
  expect(original.disabled).toBe(true);
  view.rerender(pane(left.tabId, true));
  expect(view.getByLabelText('a')).toBe(other);
  expect(view.getByLabelText('b')).toBe(original);
  expect(original.disabled).toBe(false);
  fireEvent.pointerDown(original);
  expect(onPaneFocus).toHaveBeenLastCalledWith(right.tabId);
  fireEvent.focus(other);
  expect(onPaneFocus).toHaveBeenLastCalledWith(left.tabId);
  expect(view.queryByRole('button')).toBeNull();
  view.rerender(pane(left.tabId, true, false));
  expect(other.disabled && original.disabled).toBe(true);
  view.rerender(pane(right.tabId));
  expect(view.getByLabelText('b')).toBe(original);
  expect(original.value).toBe('draft');
});

it('preserves drafts through desktop split, constrained dragging, close and layout restore', async () => {
  const tabs = ['a', 'b'].map(id => createTab({ resourceId: id, title: id, dstuPath: '/' + id, type: 'note' }));
  const [left, right] = tabs;
  const close = vi.fn();
  const pane = (active: string, split = false) =>
    <TabPanelContainer tabs={tabs} activeTabId={active} onCloseSplitView={close}
      splitView={split ? { rightTabId: right.tabId } : null} onClose={vi.fn()} onTitleChange={vi.fn()} />;
  const view = render(pane(right.tabId));
  const original = await view.findByLabelText('b') as HTMLInputElement;
  fireEvent.change(original, { target: { value: '未保存草稿' } });
  const checkDraft = () => {
    expect(view.getByLabelText('b')).toBe(original);
    expect(original.value).toBe('未保存草稿');
  };
  view.rerender(pane(left.tabId));
  checkDraft();
  expect(original.parentElement).toHaveClass('hidden');
  const other = await view.findByLabelText('a');
  view.rerender(pane(left.tabId, true));
  checkDraft();
  expect(original.disabled).toBe(false);
  expect(original.parentElement!.parentElement).toBe(other.parentElement!.parentElement);
  const grid = original.parentElement!.parentElement!;
  const handle = view.getByRole('separator');
  const group = handle.parentElement!;
  vi.spyOn(group, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 600));
  vi.spyOn(handle, 'getBoundingClientRect').mockReturnValue(new DOMRect(497, 0, 6, 600));
  const pointer = (type: string, clientX: number) => fireEvent(handle, Object.assign(
    new MouseEvent(type, { clientX, clientY: 100, bubbles: true, buttons: type === 'pointerup' ? 0 : 1 }),
    { isPrimary: true, pointerType: 'mouse' },
  ));
  pointer('pointerdown', 500);
  pointer('pointermove', 950);
  expect(grid.style.gridTemplateColumns).toBe('75fr 0.375rem 25fr');
  checkDraft();
  pointer('pointermove', 100);
  expect(grid.style.gridTemplateColumns).toBe('25fr 0.375rem 75fr');
  pointer('pointermove', 600);
  pointer('pointerup', 600);
  expect(grid.style.gridTemplateColumns).toBe('60fr 0.375rem 40fr');
  expect(view.getByLabelText('a')).toBe(other);
  checkDraft();
  fireEvent.click(view.getByRole('button'));
  expect(close).toHaveBeenCalledOnce();
  view.rerender(pane(left.tabId));
  checkDraft();
  view.rerender(pane(right.tabId));
  checkDraft();
  expect(view.queryByRole('separator')).toBeNull();
  expect(original.disabled).toBe(false);
  await waitFor(() => expect(localStorage.getItem('react-resizable-panels:learning-hub-split-view')).toContain('[60,40]'));
  view.rerender(pane(left.tabId, true));
  expect(grid.style.gridTemplateColumns).toBe('60fr 0.375rem 40fr');
  checkDraft();
});

it('keeps a dirty tab beyond the LRU limit while evicting a clean one', async () => {
  const tabs = ['dirty', 'clean', '1', '2', '3', '4', '5'].map(id =>
    createTab({ resourceId: id, title: id, dstuPath: '/' + id, type: 'note' }));
  const pane = (active: string) => <TabPanelContainer tabs={tabs} activeTabId={active}
    onClose={vi.fn()} onTitleChange={vi.fn()} />;
  const view = render(pane(tabs[0].tabId));
  const editor = await view.findByLabelText('dirty');
  for (const tab of tabs.slice(1)) view.rerender(pane(tab.tabId));
  expect(view.queryByLabelText('clean')).toBeNull();
  expect(view.getByLabelText('dirty')).toBe(editor);
  expect(editor.parentElement).toHaveClass('hidden');
});
