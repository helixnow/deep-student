import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ReviewHeatmap } from '../components/ReviewHeatmap';
import { formatLogicalDateKey } from '../store/localDate';

it('uses the logical study day and keeps an explicit selection after rollover', () => {
  const key = formatLogicalDateKey(new Date(2028, 2, 1, 1, 5), 4);
  const counts = new Map([['2028-02-29', 12]]);
  const ui = render(<ReviewHeatmap dayCounts={counts} logicalTodayKey={key} />);
  const active = () => ui.container.querySelector('[data-date][tabindex="0"]')!;
  expect(active()).toHaveAttribute('data-date', '2028-02-29');
  expect(active()).toHaveAttribute('data-level', '4');
  fireEvent.keyDown(active(), { key: 'ArrowUp' });
  ui.rerender(<ReviewHeatmap dayCounts={counts} logicalTodayKey="2028-03-01" />);
  expect(active()).toHaveAttribute('data-date', '2028-02-28');
  expect(ui.container.querySelector('[data-date="2028-03-01"]')).toBeInTheDocument();
});
