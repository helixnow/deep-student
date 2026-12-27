import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { FinderQuickLook } from '../FinderQuickLook';

it('keeps the full path selectable and resets the scrolling body only for a different resource', () => {
  const name = 'Probability and Information Theory-v2-final.csv';
  const path = '/学习资料/课程实验/🧑‍🎓/' + name;
  const view = (id: string, where: string) => (
    <FinderQuickLook
      item={{ id, name, path: where, type: 'file', sourceId: id, createdAt: 1, updatedAt: 1 }}
      onClose={vi.fn()} onOpen={vi.fn()}
    />
  );
  const { rerender } = render(view('a', '/a'));
  const viewport = screen.getByRole('region');
  expect(viewport).toHaveAttribute('tabindex', '0');
  expect(within(viewport).queryByRole('button')).toBeNull();
  expect(screen.getByText('-v2-final.csv').parentElement?.textContent).toBe(name);
  viewport.focus();
  viewport.scrollTop = 80;
  rerender(view('a', path));
  expect(viewport.scrollTop).toBe(80);
  const value = within(viewport).getByText(path);
  expect(value.closest('[data-selectable="true"]')).not.toBeNull();
  expect(value).not.toHaveClass('truncate');
  rerender(view('b', ''));
  expect(viewport.scrollTop).toBe(0);
  expect(viewport).toHaveFocus();
  expect(within(viewport).getByText('/b')).toBeVisible();
  expect(screen.queryByText(path)).not.toBeInTheDocument();
});
