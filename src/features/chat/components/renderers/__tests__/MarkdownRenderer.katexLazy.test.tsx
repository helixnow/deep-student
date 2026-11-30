import React from 'react';
import { render, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ensureKatexStylesMock = vi.fn();
const scheduleKatexIdlePrefetchMock = vi.fn();
const ensureKatexLoadedMock = vi.fn(() => Promise.resolve({ renderToString: () => '<span>x</span>' }));
const getLoadedKatexMock = vi.fn(() => null);

vi.mock('@/utils/lazyStyles', () => ({
  ensureKatexStyles: () => ensureKatexStylesMock(),
}));

vi.mock('../lazyKatex', () => ({
  getLoadedKatex: () => getLoadedKatexMock(),
  ensureKatexLoaded: () => ensureKatexLoadedMock(),
  scheduleKatexIdlePrefetch: () => scheduleKatexIdlePrefetchMock(),
}));

import { MarkdownRenderer, hasLikelyMathSyntax } from '../MarkdownRenderer';

describe('MarkdownRenderer KaTeX lazy gating', () => {
  beforeEach(() => {
    ensureKatexStylesMock.mockClear();
    scheduleKatexIdlePrefetchMock.mockClear();
    ensureKatexLoadedMock.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('detects math syntax accurately without false positives on plain prose', () => {
    expect(hasLikelyMathSyntax('这是一段普通的中文学习总结，包含 **加粗** 与 `code`')).toBe(false);
    expect(hasLikelyMathSyntax('Plain English paragraph with 100% accuracy and C:\\Users\\test')).toBe(false);
    expect(hasLikelyMathSyntax('行内公式 $E = mc^2$')).toBe(true);
    expect(hasLikelyMathSyntax('块级 \\[\\int_0^1 x^2 dx\\]')).toBe(true);
    expect(hasLikelyMathSyntax('裸括号 (\\lambda = \\frac{h}{p})')).toBe(true);
  });

  it('does NOT load KaTeX styles or prefetch KaTeX JS for plain-text Markdown', () => {
    const { rerender } = render(
      <MarkdownRenderer content="你好！今天我们来梳理操作系统进程调度的三个核心指标。" />,
    );
    expect(ensureKatexStylesMock).not.toHaveBeenCalled();
    expect(scheduleKatexIdlePrefetchMock).not.toHaveBeenCalled();

    rerender(
      <MarkdownRenderer content="接下来看周转时间公式：$T_{turnaround} = T_{completion} - T_{arrival}$" />,
    );
    expect(ensureKatexStylesMock).toHaveBeenCalled();
    expect(scheduleKatexIdlePrefetchMock).toHaveBeenCalledTimes(1);
  });
});
