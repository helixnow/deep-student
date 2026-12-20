import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MarkdownRenderer, preprocessContent } from '../MarkdownRenderer';
import { protectShellVariablesFromMath } from '../protectShellVariables';
import { imageDefinition } from '@/features/chat/context/definitions/image';
import type { Resource } from '@/features/chat/context/types';
import { renderCardTemplateMath } from '@/components/anki/utils/cardFaceLatex';
import { splitFilenameForMiddleEllipsis } from '@/features/learning-hub/components/finder/FinderFileItem';
import { UndoNudge } from '@/features/flashcards/review/UndoNudge';
import { sanitizeAttachmentDisplayLabel } from '@/features/chat/components/ContextRefsDisplay';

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

  it('protects shell positional variables in command invocations such as pdftotext "$1"', () => {
    const input = 'Run pdftotext "$1" - and export $HOME/$PATH for "$2".';
    const protectedText = protectShellVariablesFromMath(input);
    expect(protectedText).toContain('"\\$1"');
    expect(protectedText).toContain('"\\$2"');
    expect(protectedText).toContain('\\$HOME');
    expect(protectedText).toContain('\\$PATH');
  });

  it('preserves uppercase LaTeX math variables with subscripts and legitimate numeric math', () => {
    const mathInput = 'Energy $E_{max} = mc^2$, resistor $R_1$, output $V_{out}$, and $0 < x < 1$.';
    expect(protectShellVariablesFromMath(mathInput)).toBe(mathInput);
  });

  it('preserves decimal/unit inline formulas and matrix transpose expressions', async () => {
    const samples = [
      'Length $0.40\\ \\mathrm{m}$, concentration $0.500\\ \\mathrm{M}$, range $3.7\\sim 4.0$, volume $4\\ \\mathrm{mL}$.',
      'Positive semidefinite $AA^T$, $AA^T\\succeq 0$, attention $QK^T$ and $QK^T / \\sqrt{d_k}$.',
    ];
    for (const sample of samples) {
      expect(protectShellVariablesFromMath(sample)).toBe(sample);
      const { container, unmount } = render(<MarkdownRenderer content={sample} />);
      await waitFor(() => {
        expect(container.querySelectorAll('.katex').length).toBeGreaterThan(0);
      });
      expect(container.querySelectorAll('.katex-error')).toHaveLength(0);
      unmount();
    }
  });
});

describe('MarkdownRenderer escaped internal reference brackets', () => {
  it('restores escaped internal citation brackets instead of converting them into display math', () => {
    const input = '结论见 \\[PDF@file_Yo3-z-uI7I:90\\]、\\[媒体@res_1:15\\] 和 \\[知识库-2\\]，而公式为 \\[x^2 + y^2 = z^2\\]。';
    const processed = preprocessContent(input);
    expect(processed).toContain('[PDF@file_Yo3-z-uI7I:90]');
    expect(processed).toContain('[媒体@res_1:15]');
    expect(processed).toContain('[知识库-2]');
    expect(processed).not.toContain('$$PDF@file_Yo3-z-uI7I:90$$');
    expect(processed).toContain('$$x^2 + y^2 = z^2$$');

    const { container } = render(<MarkdownRenderer content="来源：\\[PDF@file_Yo3-z-uI7I:90\\]" />);
    expect(container.querySelectorAll('.katex')).toHaveLength(0);
    expect(container.querySelectorAll('.katex-error')).toHaveLength(0);
  });
});

describe('imageDefinition multimodalBlocks fallback', () => {
  it('falls back to resolved.multimodalBlocks image block when resolved.content is empty', () => {
    const resource: Resource = {
      id: 'res_img_1',
      hash: 'hash_img_1',
      type: 'image',
      sourceId: 'att_img_1',
      data: '',
      refCount: 1,
      createdAt: 1,
      metadata: { name: 'geometry.png', mimeType: 'image/png' },
      _resolvedResources: [
        {
          sourceId: 'att_img_1',
          resourceHash: 'hash_img_1',
          type: 'image',
          name: 'geometry.png',
          path: '/geometry.png',
          content: '',
          found: true,
          metadata: { name: 'geometry.png', mimeType: 'image/png' },
          multimodalBlocks: [
            { type: 'image', mediaType: 'image/jpeg', base64: 'iVBORw0KGgo=' },
          ],
        },
      ],
    };

    const blocks = imageDefinition.formatToBlocks(resource, { isMultimodal: true });
    expect(blocks).toEqual([
      { type: 'image', mediaType: 'image/jpeg', base64: 'iVBORw0KGgo=' },
    ]);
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
  it('keeps delimited revisions and complete trailing characters in note names', () => {
    expect(splitFilenameForMiddleEllipsis('计算机组成原理复习笔记2026-终稿')?.tail).toBe('-终稿');
    expect(splitFilenameForMiddleEllipsis('计算机组成原理复习笔记2026📚🧑‍🎓初稿')?.tail).toBe('📚🧑‍🎓初稿');
  });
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

describe('sanitizeAttachmentDisplayLabel', () => {
  it('strips internal resource IDs and host absolute paths from attachment labels', () => {
    expect(sanitizeAttachmentDisplayLabel('file_Yo3-z-uI7I', '文件')).toBe('文件');
    expect(sanitizeAttachmentDisplayLabel('res_abc123456', '笔记')).toBe('笔记');
    expect(sanitizeAttachmentDisplayLabel('att_987654321', '图片')).toBe('图片');
    expect(sanitizeAttachmentDisplayLabel('/tmp/uploads/linear-algebra.pdf', '文件')).toBe('linear-algebra.pdf');
    expect(sanitizeAttachmentDisplayLabel('C:\\Users\\alice\\docs\\chapter1.pdf', '文件')).toBe('chapter1.pdf');
    expect(sanitizeAttachmentDisplayLabel('高数笔记 (file_Yo3-z-uI7I)', '笔记')).toBe('高数笔记');
  });
});
