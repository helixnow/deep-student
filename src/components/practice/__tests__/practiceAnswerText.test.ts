import { describe, expect, it } from 'vitest';
import { formatAnswerMathMarkdown } from '../practiceAnswerText';

describe('formatAnswerMathMarkdown pure formula vs mixed prose/Markdown handling', () => {
  it('wraps pure bare LaTeX formulas cleanly in $...$', () => {
    expect(formatAnswerMathMarkdown('\\frac{1}{2}')).toBe('$\\frac{1}{2}$');
    expect(formatAnswerMathMarkdown('x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}')).toBe(
      '$x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}$',
    );
    expect(formatAnswerMathMarkdown('1. \\frac{1}{2} / 0.5\n2. \\sqrt{2}')).toBe(
      '1. $\\frac{1}{2}$ / 0.5\n2. $\\sqrt{2}$',
    );
  });

  it('does NOT wrap mixed Chinese + Markdown bold + percent lines into a single $...$', () => {
    const input = '因为 **结果** 为 \\frac{1}{2}，即 50%';
    const output = formatAnswerMathMarkdown(input);
    expect(output).toBe('因为 **结果** 为 $\\frac{1}{2}$，即 50%');
    expect(output.startsWith('$')).toBe(false);
    expect(output).toContain('**结果**');
    expect(output).toContain('50%');
  });

  it('keeps unescaped % outside math delimiters when adjacent to a formula', () => {
    expect(formatAnswerMathMarkdown('比率为 \\frac{3}{4} = 75%')).toBe('比率为 $\\frac{3}{4}$ = 75%');
  });

  it('wraps chained bare LaTeX fragments inline while preserving surrounding Markdown bold and Chinese', () => {
    expect(formatAnswerMathMarkdown('**均值不等式**：\\frac{a+b}{2} \\geq \\sqrt{ab}')).toBe(
      '**均值不等式**：$\\frac{a+b}{2} \\geq \\sqrt{ab}$',
    );
    expect(formatAnswerMathMarkdown('**注意**：\\frac{1}{2} **不是** 50%')).toBe(
      '**注意**：$\\frac{1}{2}$ **不是** 50%',
    );
  });

  it('keeps already delimited LaTeX and plain text untouched', () => {
    expect(formatAnswerMathMarkdown('\\(a^2 + b^2 = c^2\\)')).toBe('$a^2 + b^2 = c^2$');
    expect(formatAnswerMathMarkdown('正确')).toBe('正确');
  });
});
