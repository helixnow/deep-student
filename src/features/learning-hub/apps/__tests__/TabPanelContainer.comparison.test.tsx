import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { TabPanelContainer } from '../TabPanelContainer';
import { createTab } from '../../types/tabs';

vi.mock('../UnifiedAppPanel', () => ({
  UnifiedAppPanel: ({ resourceId, isActive }: { resourceId: string; isActive: boolean }) =>
    <input aria-label={resourceId} disabled={!isActive} />,
}));
vi.mock('../../closeTabGate', () => ({ isTabDirty: () => false }));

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
