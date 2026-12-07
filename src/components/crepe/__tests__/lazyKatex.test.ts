import { describe, expect, it, vi } from 'vitest';
import { ensureCrepeKatexLoaded, getLoadedCrepeKatex, hasMarkdownMathSyntax } from '../lazyKatex';

describe('lazyKatex on-demand loader & math syntax detector', () => {
  it('ignores plain text, escaped dollars, currency pairs, fenced code, and inline code', () => {
    expect(hasMarkdownMathSyntax('')).toBe(false);
    expect(hasMarkdownMathSyntax('# 普通学习笔记\n\n这里只有正文和列表，没有任何数学公式。')).toBe(false);
    expect(hasMarkdownMathSyntax('转义美元符号 \\$5 到 \\$10 不触发公式')).toBe(false);
    expect(hasMarkdownMathSyntax('Price range $5 to $10 and $19.99 / $29.99')).toBe(false);
    expect(hasMarkdownMathSyntax('行内代码 `$E = mc^2$` 与 `$$x^2$$` 不应加载 KaTeX')).toBe(false);
    expect(
      hasMarkdownMathSyntax(['```ts', 'const tex = "$a + b$";', '$$c + d$$', '```'].join('\n')),
    ).toBe(false);
  });

  it('detects inline math, display math, and fenced math/latex blocks accurately', () => {
    expect(hasMarkdownMathSyntax('爱因斯坦质能方程 $E = mc^2$')).toBe(true);
    expect(hasMarkdownMathSyntax('变量 $x$ 与 $y$ 满足线性关系')).toBe(true);
    expect(hasMarkdownMathSyntax('$$\n\\int_0^1 x^2 dx\n$$')).toBe(true);
    expect(hasMarkdownMathSyntax('```math\na^2 + b^2 = c^2\n```')).toBe(true);
    expect(hasMarkdownMathSyntax('```latex\n\\ce{2H2 + O2 -> 2H2O}\n```')).toBe(true);
  });

  it('keeps katex unloaded on fresh module import for plain-text notes and loads katex + mhchem on demand', async () => {
    vi.resetModules();
    const freshLazy = await import('../lazyKatex');
    expect(freshLazy.getLoadedCrepeKatex()).toBeNull();

    const katex = await ensureCrepeKatexLoaded();
    expect(getLoadedCrepeKatex()).toBe(katex);
    const chemHtml = katex.renderToString('\\ce{H2O}', { throwOnError: false });
    expect(chemHtml).toContain('katex');
  });
});
