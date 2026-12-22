import React, { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FinderQuickLook } from '../FinderQuickLook';

const item = {
  name: '练习', id: 'folder_1', path: '/练习', type: 'folder' as const,
  sourceId: 'folder_1', createdAt: 1, updatedAt: 1,
};

function Preview({ open }: { open: () => void }) {
  const [visible, setVisible] = useState(false);
  return (
    <>
      <button onClick={() => setVisible(true)}>预览文件</button>
      {visible && (
        <FinderQuickLook
          item={item}
          onClose={() => setVisible(false)}
          onOpen={() => { setVisible(false); open(); }}
        />
      )}
    </>
  );
}

describe('快速预览的焦点归属', () => {
  it('取消后回到来源，打开后不会把来源窗口重新置顶', () => {
    const open = vi.fn();
    render(<Preview open={open} />);
    const source = screen.getByRole('button', { name: '预览文件' });
    source.focus();
    fireEvent.click(source);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(source).toHaveFocus();
    expect(open).not.toHaveBeenCalled();

    fireEvent.click(source);
    const buttons = within(screen.getByRole('dialog')).getAllByRole('button');
    const launch = buttons[buttons.length - 1];
    launch.focus();
    fireEvent.click(launch);
    expect(open).toHaveBeenCalledOnce();
    expect(source).not.toHaveFocus();
  });
});

it('preserves a long version suffix, switches excerpts with arrows and opens the selected excerpt with Enter', () => {
  const choose = vi.fn();
  const navigate = vi.fn();
  const open = vi.fn();
  const lesson = {
    ...item, name: 'Probability and Information Theory v3.pdf', type: 'textbook' as const,
    metadata: {
      snippetQuery: 'entropy', matchSource: 'index', contentPreview: 'Page one',
      searchLocations: [{ page: 8, snippet: 'fair entropy' }, { page: 63, snippet: 'loaded entropy' }],
    },
  };
  const view = (index: number) => (
    <FinderQuickLook item={lesson} onClose={vi.fn()} onNavigate={navigate} onOpen={open}
      locationIndex={index} onLocationChange={choose} />
  );
  const { rerender } = render(view(0));
  const panel = document.querySelector('[data-finder-quick-look]')!;
  expect(panel.querySelector('[title]')?.lastChild?.textContent).toEqual('v3.pdf');
  expect(panel).not.toHaveTextContent('Page one');
  fireEvent.keyDown(panel, { key: 'ArrowDown' });
  expect(navigate).toHaveBeenCalledWith(1);
  fireEvent.keyDown(panel, { key: 'ArrowRight' });
  expect(choose).toHaveBeenCalledWith(1);
  rerender(view(1));
  const selected = panel.querySelector('[aria-pressed="true"]')!;
  expect(selected).toHaveTextContent('loaded entropy');
  fireEvent.keyDown(selected, { key: 'Enter' });
  expect(open).toHaveBeenCalledOnce();
});

it('moves an excerpt focus to the current choice on file switch, preserving non-excerpt focus', () => {
  const show = (id: string, pages: number[], current: number) => (
    <FinderQuickLook item={{
      ...item, type: 'textbook', id,
      metadata: {
        snippetQuery: 'entropy', matchSource: 'index',
        searchLocations: pages.map(page => ({ page, snippet: 'entropy ' + page })),
      },
    }} locationIndex={current} onClose={vi.fn()} onOpen={vi.fn()} onNavigate={vi.fn()} />
  );
  const { rerender } = render(show('a', [3, 9, 15], 1));
  const activeButton = () => document.querySelector<HTMLButtonElement>('[data-location-index][aria-pressed="true"]')!;
  activeButton().focus();
  rerender(show('b', [2, 12], 0));
  expect(activeButton()).toHaveFocus();
  rerender(show('a', [3, 9, 15], 2));
  expect(activeButton()).toHaveFocus();
  rerender(show('b', [2], 0));
  expect(activeButton()).toHaveFocus();
  const close = document.querySelector<HTMLButtonElement>('[data-finder-quick-look] button')!;
  close.focus();
  rerender(show('a', [3, 9, 15], 2));
  expect(close).toHaveFocus();
});
