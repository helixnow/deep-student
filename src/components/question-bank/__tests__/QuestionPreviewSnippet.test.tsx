import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { QuestionPreviewSnippet } from '../QuestionPreviewSnippet';

afterEach(cleanup);

const context = 'The observatory kept a record of the tides at two ports. '.repeat(8);
const prompt = 'Observation (B-12): Which port flooded first?';
const text = `${context}\n\n${prompt}`;

describe('QuestionPreviewSnippet', () => {
  it('surfaces the full final question paragraph, including its label, in compact rows', () => {
    const { container, rerender } = render(<QuestionPreviewSnippet text={text} />);
    expect(container.textContent).toBe(prompt);
    expect(container.firstChild).toHaveClass('whitespace-normal', 'line-clamp-2');

    const other = '乙、哪个港口的\r\n潮差更大？';
    rerender(<QuestionPreviewSnippet text={`${context}\r\n  \r\n${other}\r\n`} />);
    expect(container.textContent).toBe(other);
  });

  it.each([
    '图一\n\n比较哪两组数据？',
    `What changed?\n\n${context}`,
    `What changed?\n\n${context}\n\nWhy?`,
    `${context}\n\nAppendix: hourly readings.`,
    `${context}\nWhich port?`,
  ])('keeps the original text of short, question-first or ambiguous content (%#)', (input) => {
    const { container } = render(<QuestionPreviewSnippet text={input} />);
    expect(container.textContent).toBe(input);
  });

  it('prefers the question for shared hits and restores it for tag-only hits and cleared search', () => {
    const { container, rerender } = render(<QuestionPreviewSnippet text={text} query="PORT" />);
    expect(container.querySelector('mark')?.textContent).toBe('port');
    expect(container.textContent).toContain('port flooded');
    expect(container.textContent?.indexOf('port')).toBeLessThan(16);
    rerender(<QuestionPreviewSnippet text={text} query="Observation (B-12)" />);
    expect(container.querySelector('mark')?.textContent).toBe('Observation (B-12)');
    expect(container.textContent).toBe(prompt);
    rerender(<QuestionPreviewSnippet text={text} query="history-tag" />);
    expect(container.textContent).toBe(prompt);
    rerender(<QuestionPreviewSnippet text={text} query="tides" />);
    expect(container.querySelector('mark')?.textContent).toBe('tides');
    expect(container.textContent?.indexOf('tides')).toBeLessThan(16);
    rerender(<QuestionPreviewSnippet text={text} />);
    expect(container.textContent).toBe(prompt);
  });

  it('brings a distant literal match into view without interpreting markup as HTML', () => {
    const { container } = render(
      <QuestionPreviewSnippet text={`${context}**a+b** <img src=x>\n\n${prompt}`} query="a+b" />,
    );
    expect(container.querySelector('mark')?.textContent).toBe('a+b');
    expect(container.textContent?.indexOf('a+b')).toBeLessThan(16);
    expect(container.querySelector('img')).toBeNull();
  });

  it('leaves repeated matches and literal metacharacters in a short stem intact', () => {
    const { container } = render(<QuestionPreviewSnippet text="**C++** and c++" query=" C++ " />);
    expect(container.textContent).toBe('C++ and c++');
    expect(container.querySelectorAll('mark')).toHaveLength(2);
  });

  it('keeps formatting and escaping in the question when the filter matched only metadata', () => {
    const { container } = render(
      <QuestionPreviewSnippet text={`${context}\n\n**Compare** $x$ and $y$ <i>?`} query="external" />,
    );
    expect(container.querySelector('strong')?.textContent).toBe('Compare');
    expect(container.querySelectorAll('.katex')).toHaveLength(2);
    expect(container.querySelector('i')).toBeNull();
    expect(container.textContent).not.toContain('observatory');
  });
});
