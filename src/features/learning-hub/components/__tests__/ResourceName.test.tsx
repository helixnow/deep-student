import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { FinderFileItem } from '../finder/FinderFileItem';
import { TabBar } from '../TabBar';
import { ResourceName } from '../ResourceName';

it.each([
  ['期末复习_v2.pdf', '_v2.pdf'],
  ['Calculus assignment-v3-final.pdf', '-v3-final.pdf'],
  ['Calculus assignment-v4-final.pdf', '-v4-final.pdf'],
  ['论文修订版测量数据 2026_v2-终稿', '_v2-终稿'],
  ['Probability and Information Theory 📚🧑‍🎓e\u0301稿.pdf', '📚🧑‍🎓e\u0301稿.pdf'],
])('keeps the distinguishing suffix of %s intact without changing the underlying name', (name, suffix) => {
  const { container } = render(<ResourceName name={name} />);
  const tail = screen.getByText(suffix);
  expect(tail.previousElementSibling?.textContent).toBe(name.slice(0, -suffix.length));
  expect(container.textContent).toBe(name);
});

it('keeps the accessible tab name and switches to the matching file after a rename', () => {
  const onSwitch = vi.fn();
  const file = (id: string, title: string) => ({
    tabId: id, resourceId: id, dstuPath: '/' + id, type: 'file' as const, title, openedAt: 1,
  });
  const first = file('a', 'Calculus assignment-v1-final.pdf');
  const bar = (title: string) => (
    <TabBar tabs={[first, file('b', title)]} activeTabId="a" onSwitch={onSwitch} onClose={vi.fn()} />
  );
  const { rerender } = render(bar('notes.pdf'));
  expect(screen.getByText('notes.pdf')).toBeVisible();
  const second = 'Calculus assignment-v2-final.pdf';
  rerender(bar(second));
  expect(within(screen.getByRole('tab', { name: first.title })).getByText('-v1-final.pdf')).toBeVisible();
  const target = screen.getByRole('tab', { name: second });
  fireEvent.click(within(target).getByText('-v2-final.pdf'));
  expect(onSwitch).toHaveBeenCalledWith('b');
  expect(target).toHaveAttribute('title', '/b');
});

it('edits the original file stem even when the visible label is localized or abbreviated', () => {
  const original = 'original_v3.pdf';
  const displayName = '学期总结_v3.pdf';
  const onEditConfirm = vi.fn();
  const item = {
    name: original, type: 'file' as const, id: 'a', sourceId: 'a', path: '/a', createdAt: 1, updatedAt: 2,
  };
  const row = (editing: boolean) => (
    <FinderFileItem
      item={item} viewMode="list" isSelected={false} isEditing={editing} displayName={displayName}
      onSelect={vi.fn()} onOpen={vi.fn()} onEditConfirm={onEditConfirm}
    />
  );
  const { rerender } = render(row(false));
  expect(screen.getByText('_v3.pdf').parentElement?.textContent).toBe(displayName);
  rerender(row(true));
  const input = screen.getByRole('textbox') as HTMLInputElement;
  expect(input).toHaveValue(original);
  expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe('original_v3');
  fireEvent.change(input, { target: { value: 'original_v4.pdf' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onEditConfirm).toHaveBeenCalledExactlyOnceWith('original_v4.pdf');
});
