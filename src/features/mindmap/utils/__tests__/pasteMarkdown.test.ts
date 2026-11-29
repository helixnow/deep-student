import { describe, expect, it } from 'vitest';
import { markdownListToNodes, stripInlineMarkdown } from '../pasteMarkdown';

describe('pasteMarkdown note cleanup', () => {
  it('strips raw <br /> tags and inline markdown in heading titles while preserving LaTeX', () => {
    expect(stripInlineMarkdown('**特征值**与<br />$A\\mathbf{x} = \\lambda \\mathbf{x}$')).toEqual({
      text: '特征值与 $A\\mathbf{x} = \\lambda \\mathbf{x}$',
      bold: false,
    });
  });

  it('cleans <br /> and **bold** in continuation note lines while preserving math and fenced code blocks', () => {
    const md = [
      '# 线性代数',
      '## 1. 基本定义',
      '补充测试：<br /> 设 $A$ 为方阵，称 $\\lambda$ 为**特征值**（Eigenvalue），$\\mathbf{x}$ 为**特征向量**。',
      '$$A\\mathbf{x} = \\lambda \\mathbf{x}$$',
      '```python',
      '# keep **bold** and <br /> in code',
      '```',
    ].join('\n');

    const roots = markdownListToNodes(md);
    expect(roots).toHaveLength(1);
    const section = roots[0].children[0];
    expect(section.text).toBe('1. 基本定义');
    expect(section.note).toBeDefined();
    const prosePart = section.note!.split('```python')[0];
    expect(prosePart).not.toContain('<br');
    expect(prosePart).not.toContain('**特征值**');
    expect(prosePart).toContain('特征值（Eigenvalue）');
    expect(prosePart).toContain('$$A\\mathbf{x} = \\lambda \\mathbf{x}$$');
    expect(section.note).toContain('# keep **bold** and <br /> in code');
  });
});
