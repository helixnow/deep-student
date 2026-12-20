import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { GenerativeUIRenderer } from '../GenerativeUIRenderer';
import type { GenerativeUIIntent } from '../types';

const metrics = ['已复习', '新卡', '剩余'].map((title, value) => ({
  type: 'stat-card', props: { title, value },
}));
const table = {
  type: 'table',
  props: { columns: [{ key: 'title', label: '计划' }], rows: [{ title: '复习笔记' }] },
};
const intent: GenerativeUIIntent = {
  meta: { title: '学习概况', description: '今日进度' },
  blocks: [...metrics, table],
};

it('keeps document order and headings when adjacent pinned metrics flow across a row', () => {
  const { container } = render(<GenerativeUIRenderer intent={intent} showChrome={false} groupAdjacentStats />);
  expect(screen.getByRole('heading', { name: '学习概况' })).toBeVisible();
  expect(screen.getByText('今日进度')).toBeVisible();
  const flow = container.querySelector('.generative-ui-stat-flow');
  expect(Array.from(flow!.children, (item) => item.getAttribute('data-block-type')))
    .toEqual(['stat-card', 'stat-card', 'stat-card', 'table']);
  expect(screen.getByRole('cell', { name: '复习笔记' })).toBeVisible();
});

it('preserves inline chat and explicit layouts, and leaves separated metrics in the stack', () => {
  const { container, rerender } = render(<GenerativeUIRenderer intent={intent} showChrome={false} />);
  const layout = () => container.querySelector('[data-layout-mode]');
  expect(layout()).toHaveClass('grid');
  for (const mode of ['stack', 'grid'] as const) {
    rerender(<GenerativeUIRenderer intent={{ ...intent, layout: { mode } }} groupAdjacentStats />);
    expect(layout()).toHaveAttribute('data-layout-mode', mode);
    expect(layout()).toHaveClass('grid');
  }
  rerender(<GenerativeUIRenderer intent={{ blocks: [metrics[0], table, metrics[1]] }} groupAdjacentStats />);
  expect(layout()).toHaveClass('grid');
});
