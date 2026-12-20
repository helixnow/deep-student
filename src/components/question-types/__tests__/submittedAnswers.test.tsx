import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MatchingAnswer } from '../MatchingAnswer';
import { OrderingAnswer } from '../OrderingAnswer';
import { TrueFalseAnswer } from '../TrueFalseAnswer';

describe('submitted answer feedback', () => {
  it('preserves both ends of the submitted pairs alongside each verdict', () => {
    render(
      <MatchingAnswer
        data={{
          left: [{ key: 'A', content: '苹果' }, { key: 'B', content: '梨' }],
          right: [{ key: '1', content: 'Apple' }, { key: '2', content: 'Pear' }],
          pairs: [{ left: 'A', right: '1' }, { left: 'B', right: '2' }],
        }}
        pairs={[{ left: 'A', right: '2' }, { left: 'B', right: '1' }]}
        submitted
        onChange={vi.fn()}
      />,
    );
    for (const [content, number] of [['苹果', '1'], ['梨', '2'], ['Apple', '2'], ['Pear', '1']]) {
      const option = screen.getByRole('button', { name: new RegExp(content) });
      expect(option).toBeDisabled();
      expect(within(option).getByText(number)).toBeVisible();
      expect(within(option).getByLabelText('错误')).toBeVisible();
    }
  });

  it('keeps the submitted order numbered separately from the reference order', () => {
    render(
      <OrderingAnswer
        data={{
          items: [{ key: 'A', content: '春' }, { key: 'B', content: '夏' }],
          correct_order: ['A', 'B'],
        }}
        order={['B', 'A']}
        submitted
        onChange={vi.fn()}
      />,
    );
    const [submitted, reference] = screen.getAllByRole('list');
    const first = within(submitted).getAllByRole('listitem')[0];
    expect(first).toHaveTextContent('夏');
    expect(within(first).getByText('1')).toBeVisible();
    expect(within(first).getByLabelText('错误')).toBeVisible();
    expect(within(reference).getAllByRole('listitem')[0]).toHaveTextContent('春');
  });

  it('renders false as a neutral label with an independent success verdict', () => {
    const onChange = vi.fn();
    render(<TrueFalseAnswer value="false" correctAnswer="false" submitted onChange={onChange} />);
    const selected = screen.getByRole('radio', { checked: true });
    expect(selected).toHaveTextContent('错误');
    expect(selected).toHaveTextContent('回答正确');
    expect(selected).toHaveClass('border-success');
    expect(selected.querySelector('.text-destructive')).toBeNull();
    fireEvent.click(selected);
    expect(onChange).not.toHaveBeenCalled();
  });
});
