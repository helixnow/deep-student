import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ArrowSquareOut, File } from '@phosphor-icons/react';
import { useChatReaderTabs } from '../useChatReaderTabs';
import { ChatReaderHeader } from '../ChatReaderPane';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function fixture() {
  const { result } = renderHook(useChatReaderTabs);
  act(() => {
    result.current.setOpenApp({ type: 'file', id: 'f1', title: 'Data.csv', sourceMessageId: 'm1' });
    result.current.setOpenApp({ type: 'file', id: 'f2', title: 'Notes.md', sourceMessageId: 'm2' });
  });
  const props = {
    reader: result.current, mobile: true, sessionId: 's1', fileIcon: File, openIcon: ArrowSquareOut,
    focus: false, readAlong: false, compare: false, notesSlot: null, onClose: vi.fn(),
    showLibrary: vi.fn(), returnToMessage: vi.fn(), openInHub: vi.fn(),
  };
  return { result, props };
}

it('uses one mobile title trigger and lists the same open tabs in a dismissible menu', () => {
  const { result, props } = fixture();
  const view = render(<ChatReaderHeader {...props} />);
  expect(view.queryByRole('tablist')).toBeNull();
  expect(view.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(view.getByRole('button', { name: /Notes\.md/ }));
  const dialog = within(view.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('button', { name: 'Data.csv' }));
  expect(result.current.openApp?.id).toBe('f1');
  expect(view.queryByRole('dialog')).toBeNull();
});

it('replaces the desktop title with the tab strip and keeps file actions distinct', () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(740);
  const { props } = fixture();
  const view = render(<ChatReaderHeader {...props} mobile={false} compare toggleFocus={vi.fn()} />);
  expect(view.getAllByRole('tablist')).toHaveLength(1);
  expect(view.getAllByRole('tab')).toHaveLength(2);
  expect(view.getAllByText('Notes.md')).toHaveLength(1);
  expect(view.queryByRole('button', { name: /^Notes\.md/ })).toBeNull();
});
