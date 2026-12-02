import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { protectShellVariablesFromMath } from '../protectShellVariables';
import { renderCardTemplateMath } from '@/components/anki/utils/cardFaceLatex';
import { splitFilenameForMiddleEllipsis } from '@/features/learning-hub/components/finder/FinderFileItem';
import { UndoNudge } from '@/features/flashcards/review/UndoNudge';

describe('protectShellVariablesFromMath', () => {
  it('protects awk $0 inside parentheses, quotes, and commas without katex errors', () => {
    const input = `Run awk 'index($0,"Erratum"){printf "%s\\n", $0}' and check ($0, $1) vs $2 == "ok".`;
    const protectedText = protectShellVariablesFromMath(input);
    expect(protectedText).not.toContain('($0,');
    expect(protectedText).toContain('(\\$0,');
    expect(protectedText).toContain('\\$1');
    expect(protectedText).toContain('\\$2');

    const { container } = render(<MarkdownRenderer content={input} />);
    expect(container.querySelectorAll('.katex-error')).toHaveLength(0);
  });

  it('preserves uppercase LaTeX math variables with subscripts and legitimate numeric math', () => {
    const mathInput = 'Energy $E_{max} = mc^2$, resistor $R_1$, output $V_{out}$, and $0 < x < 1$.';
    expect(protectShellVariablesFromMath(mathInput)).toBe(mathInput);
  });
});

describe('MarkdownRenderer punctuation-adjacent bold parsing', () => {
  it('renders bold wrapped around CJK quotes, guillemets, parentheses, and signs without leaking **', () => {
    const samples = [
      '**“丢包一律打回 1”只在 TCP Tahoe 体系下成立**。',
      '依据**《企业会计准则解释第 16 号》（财会〔2022〕31 号）**规定处理。',
      '**(a)** Show the force balance, **(b)(i)** find **+ y** direction.',
    ];

    for (const sample of samples) {
      const { container, unmount } = render(<MarkdownRenderer content={sample} />);
      expect(container.textContent).not.toContain('**');
      expect(container.querySelectorAll('strong').length).toBeGreaterThan(0);
      unmount();
    }
  });

  it('does not alter ** inside inline code or fenced code blocks', () => {
    const sample = 'Keep `**(a)**` literal:\n\n```txt\n**“原文”**\n```';
    const { container } = render(<MarkdownRenderer content={sample} />);
    expect(container.querySelector('code')?.textContent).toBe('**(a)**');
    expect(container.querySelector('pre')?.textContent).toContain('**“原文”**');
  });
});

describe('renderCardTemplateMath', () => {
  it('renders op-amp supply range and game theory inline card formulas without raw $', () => {
    const opAmpHtml = renderCardTemplateMath(
      '<p>双电源范围：$\\pm3\\,\\mathrm{V}\\sim\\pm20\\,\\mathrm{V}$</p>',
      'html',
    );
    expect(opAmpHtml).toContain('katex');
    expect(opAmpHtml).not.toContain('$\\pm3');

    const gameHtml = renderCardTemplateMath(
      '<p>设共有 $m$ 个局中人，且 $\\pi_{-i}(h)=0$。</p>',
      'html',
    );
    expect(gameHtml).toContain('katex');
    expect(gameHtml).not.toContain('$m$');
    expect(gameHtml).not.toContain('$\\pi_{-i}(h)=0$');
  });
});

describe('splitFilenameForMiddleEllipsis', () => {
  it('preserves trailing index and extension for long uploaded images and papers', () => {
    expect(splitFilenameForMiddleEllipsis('真人手写中学数学解析几何题_01.jpg')).toEqual({
      head: '真人手写中学数学解析几何题',
      tail: '_01.jpg',
    });
    expect(splitFilenameForMiddleEllipsis('arXiv_2206.07682v3.pdf')).toEqual({
      head: 'arXiv_2206.07682',
      tail: 'v3.pdf',
    });
    expect(splitFilenameForMiddleEllipsis('notes.pdf')).toBeNull();
  });
});

describe('UndoNudge card advance dismissal', () => {
  it('clears the previous rating pill when moving to a new card and flipping it', () => {
    const { rerender } = render(
      <UndoNudge receiptId={null} rating={null} currentCardId="card-1" ratedCardId={null} flipped={false} />,
    );

    // After rating card-1 "Good", we advance to card-2 front face: pill stays visible for immediate undo
    rerender(
      <UndoNudge receiptId="log-1" rating={3} currentCardId="card-2" ratedCardId="card-1" flipped={false} />,
    );
    expect(screen.getByTestId('fc-undo-nudge')).toBeInTheDocument();

    // Once user flips card-2 to answer it, the previous card's rating pill disappears
    rerender(
      <UndoNudge receiptId="log-1" rating={3} currentCardId="card-2" ratedCardId="card-1" flipped={true} />,
    );
    expect(screen.queryByTestId('fc-undo-nudge')).toBeNull();
  });
});
