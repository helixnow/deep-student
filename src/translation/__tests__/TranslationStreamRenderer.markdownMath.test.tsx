import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/ui/MathText', () => ({
  MathText: ({ tex, text, display }: { tex?: string; text?: string; display?: boolean }) => (
    <span data-testid={display ? 'mock-math-display' : 'mock-math-inline'}>
      {tex ?? text}
    </span>
  ),
}));

import { TranslationStreamRenderer } from '../TranslationStreamRenderer';
import { ComparisonView } from '@/components/translation/ComparisonView';

describe('TranslationStreamRenderer inline Markdown + KaTeX rendering', () => {
  afterEach(cleanup);

  it('renders **bold**, *italic*, `code`, and ~~strike~~ cleanly alongside inline and display KaTeX', () => {
    const content = [
      '**特征值**揭示了线性变换的本质：$A\\mathbf{v} = \\lambda\\mathbf{v}$。',
      '同时支持 *斜体*、~~删除线~~ 与 `eigen_value` 代码，以及 **含公式 $E = mc^2$ 的加粗**。',
      '$$\\sum_{i=1}^n x_i * y_i$$',
    ].join('\n\n');

    const { container } = render(
      <TranslationStreamRenderer content={content} isStreaming={false} showStats={false} />,
    );

    const strongEls = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongEls).toContain('特征值');
    expect(strongEls).toContain('含公式 E = mc^2 的加粗');

    const emEl = container.querySelector('em');
    expect(emEl?.textContent).toBe('斜体');

    const delEl = container.querySelector('del');
    expect(delEl?.textContent).toBe('删除线');

    const codeEl = container.querySelector('code');
    expect(codeEl?.textContent).toBe('eigen_value');

    const inlineMaths = screen.getAllByTestId('mock-math-inline').map((el) => el.textContent);
    expect(inlineMaths).toEqual(['A\\mathbf{v} = \\lambda\\mathbf{v}', 'E = mc^2']);

    const displayMath = screen.getByTestId('mock-math-display');
    expect(displayMath.textContent).toBe('\\sum_{i=1}^n x_i * y_i');

    // No raw ** delimiters leak into rendered text
    expect(container.textContent).not.toContain('**');
  });

  it('does not mangle asterisks inside math, dollar signs inside code, or plain arithmetic/currency', () => {
    const content = '公式 $a * b + c * d$，环境变量 `$PATH`，算式 3 * 4 = 12，价格 $5 和 $10。';

    const { container } = render(
      <TranslationStreamRenderer content={content} isStreaming={false} showStats={false} />,
    );

    const inlineMaths = screen.getAllByTestId('mock-math-inline');
    expect(inlineMaths).toHaveLength(1);
    expect(inlineMaths[0]?.textContent).toBe('a * b + c * d');

    const codeEl = container.querySelector('code');
    expect(codeEl?.textContent).toBe('$PATH');

    expect(container.querySelectorAll('em')).toHaveLength(0);
    expect(container.textContent).toContain('3 * 4 = 12');
    expect(container.textContent).toContain('$5 和 $10');
  });

  it('keeps completed paragraphs formatted during streaming and formats the tail once streaming finishes', () => {
    const content = '**第一段**完成。\n\n**第二段**正在输出';

    const { container, rerender } = render(
      <TranslationStreamRenderer content={content} isStreaming={true} showStats={false} />,
    );

    // Completed first paragraph renders <strong>, live tail stays raw during streaming
    const streamingStrongs = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(streamingStrongs).toEqual(['第一段']);
    expect(container.textContent).toContain('**第二段**正在输出');

    rerender(
      <TranslationStreamRenderer content={content} isStreaming={false} showStats={false} />,
    );

    const finalStrongs = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(finalStrongs).toEqual(['第一段', '第二段']);
    expect(container.textContent).not.toContain('**');
  });

  it('renders inline **bold**, *italic*, and `code` in ComparisonView (段落对照) without raw asterisks', () => {
    const { container } = render(
      <ComparisonView
        sourceText="This has **bold terms**, *italic nuance*, and `inline_code`."
        translatedText="这里包含**加粗术语**、*斜体语气*与 `inline_code`。"
        srcLang="en"
        tgtLang="zh-CN"
        isTranslating={false}
      />,
    );

    const strongTexts = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongTexts).toEqual(['bold terms', '加粗术语']);

    const emTexts = Array.from(container.querySelectorAll('em')).map((el) => el.textContent);
    expect(emTexts).toEqual(['italic nuance', '斜体语气']);

    const codeTexts = Array.from(container.querySelectorAll('code')).map((el) => el.textContent);
    expect(codeTexts).toEqual(['inline_code', 'inline_code']);

    expect(container.textContent).not.toContain('**');
  });
});
