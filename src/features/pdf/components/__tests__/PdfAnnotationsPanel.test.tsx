import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { copyTextToClipboard } from '@/utils/clipboardUtils';

const saveAsNoteStart = vi.fn();

vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const table: Record<string, string> = {
        'pdf:annotations.filter_placeholder': '筛选批注内容…',
        'pdf:annotations.filter_by_color': '按颜色筛选',
        'pdf:annotations.no_filter_match': '没有符合筛选条件的批注',
        'pdf:annotations.export': `导出为笔记（${opts?.num ?? 0}）`,
        'pdf:annotations.export_hint': '导出提示',
        'pdf:annotations.summary_title': `《${opts?.name ?? ''}》批注汇总`,
        'pdf:annotations.summary_title_fallback': '批注汇总',
        'pdf:annotations.locate': `定位到第 ${opts?.page ?? 1} 页`,
        'pdf:annotations.add_note': '添加批注笔记',
        'pdf:annotations.edit_note': '编辑批注笔记',
        'pdf:annotations.note_placeholder': '记录批注想法…',
        'pdf:annotations.save_note': '保存',
        'pdf:annotations.cancel_note': '取消',
        'pdf:annotations.removed_draft': '这条高亮已被删除。请在关闭文档前复制未保存的笔记。',
        'pdf:selection.copy': '复制',
        'pdf:selection.copied': '已复制',
        'pdf:selection.copy_failed': '复制失败',
        'pdf:annotations.comment_prefix': '批注：',
        'pdf:annotations.semantic_yellow': '核心结论',
        'pdf:annotations.semantic_purple': '公式数据',
        'pdf:toolbar.page': `第 ${opts?.page ?? 1} 页`,
        'pdf:toolbar.no_highlights': '暂无批注',
        'pdf:toolbar.no_highlights_hint': '在页面中划选文字即可添加高亮',
        'pdf:toolbar.delete_highlight': '删除批注',
        'pdf:selection.note_source': `—— 摘自《${opts?.name ?? ''}》第 ${opts?.page ?? 1} 页`,
        'pdf:a11y.delete': '删除',
      };
      return table[key] ?? key;
    },
  }),
}));

vi.mock('@/shared/notes', () => ({
  useSaveAsNoteFlow: () => ({
    start: saveAsNoteStart,
    isSaving: false,
    pickerProps: {
      open: false,
      onOpenChange: () => {},
      onConfirm: () => {},
      title: '选择保存目录',
      inline: false,
    },
  }),
  SaveAsNoteFolderPicker: () => null,
}));

import { PdfAnnotationsPanel } from '../PdfAnnotationsPanel';
import type { AnnotationHighlight } from '../../pdfAnnotationList';

const SAMPLE_HIGHLIGHTS: AnnotationHighlight[] = [
  {
    id: 'hl-1',
    pageIndex: 2,
    text: 'Transformer eliminates recurrence entirely.',
    color: '#fef08a',
    rects: [{ x: 0.1, y: 0.2, width: 0.5, height: 0.03 }],
    createdAt: 100,
    coordVersion: 2,
    comment: '用自注意力替代循环结构，实现并行训练。',
  },
  {
    id: 'hl-2',
    pageIndex: 4,
    text: 'Attention(Q, K, V) = softmax(QK^T / sqrt(d_k))V',
    color: '#e9d5ff',
    rects: [{ x: 0.1, y: 0.4, width: 0.6, height: 0.04 }],
    createdAt: 200,
    coordVersion: 2,
  },
];

beforeEach(() => {
  cleanup();
  saveAsNoteStart.mockReset();
  vi.mocked(copyTextToClipboard).mockReset();
});

describe('PdfAnnotationsPanel academic comments and semantic color tags', () => {
  const props = { fileName: 'Attention.pdf', resourcePath: '/论文/tb_attn',
    onSelectHighlight: vi.fn(), onRemoveHighlight: vi.fn(), onUpdateHighlightComment: vi.fn() };

  it('keeps typed text accessible when another window deletes the last highlight', async () => {
    const onUpdateHighlightComment = vi.fn();
    const reader = { ...props, onUpdateHighlightComment };
    const note = '还在输入 📝\n' + 'LongUnbrokenLine'.repeat(32);
    const { rerender } = render(<PdfAnnotationsPanel {...reader} highlights={[SAMPLE_HIGHLIGHTS[0]!]} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑批注笔记' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: note } });
    rerender(<PdfAnnotationsPanel {...reader} highlights={[]} />);

    const draft = screen.getByRole('textbox', { name: /高亮已被删除/ });
    expect(draft).toHaveAttribute('readonly');
    expect(draft).toHaveValue(note);
    expect(screen.queryByText('暂无批注')).toBeNull();
    const copy = screen.getByRole('button', { name: '复制' });
    vi.mocked(copyTextToClipboard).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(true);
    fireEvent.click(copy);
    expect(await screen.findByText('复制失败')).toBeInTheDocument();
    expect(draft).toHaveValue(note);
    fireEvent.click(copy);
    expect(await screen.findByText('已复制')).toBeInTheDocument();
    expect(copyTextToClipboard).toHaveBeenCalledWith(note);
    expect(onUpdateHighlightComment).not.toHaveBeenCalled();

    rerender(<PdfAnnotationsPanel {...reader} resourcePath="/论文/tb_other" highlights={[]} />);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText('暂无批注')).toBeInTheDocument();
  });

  it('keeps deleted drafts out of filtering and export, preferring the newest typed text', () => {
    const failed = new Map([['hl-1', '保存未完成'], ['hl-2', '仍有原文'], ['hl-3', '已清空']]);
    const drafts = new Map([['hl-1', '继续输入'], ['hl-3', '']]);
    const { container } = render(<PdfAnnotationsPanel {...props} highlights={[SAMPLE_HIGHLIGHTS[1]!]}
      commentDrafts={drafts} failedComments={failed} />);
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.getByRole('textbox')).toHaveValue('继续输入');
    expect(screen.queryByDisplayValue('已清空')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'no match' } });
    expect(screen.getByRole('textbox')).toHaveValue('继续输入');
    fireEvent.click(within(container).getByRole('button', { name: 'pdf:annotations.clear_filters' }));
    fireEvent.click(screen.getByRole('button', { name: '导出为笔记（1）' }));
    expect(saveAsNoteStart.mock.calls[0]![0].content).not.toContain('继续输入');
    expect(saveAsNoteStart.mock.calls[0]![0].content).not.toContain('保存未完成');
  });

  it('preserves each unsaved comment across switches and reopens a failed draft beside the previous comment', () => {
    render(<PdfAnnotationsPanel {...props} highlights={SAMPLE_HIGHLIGHTS} failedComments={new Map([['hl-1', '失败的修改']])} />);
    fireEvent.click(screen.getByRole('button', { name: 'pdf:annotations.reopen_draft' }));
    expect(screen.getByText(SAMPLE_HIGHLIGHTS[0]!.comment!)).toBeTruthy();
    fireEvent.change(screen.getByDisplayValue('失败的修改'), { target: { value: '重写第一条' } });
    fireEvent.click(screen.getByRole('button', { name: '添加批注笔记' }));
    fireEvent.change(screen.getByPlaceholderText('记录批注想法…'), { target: { value: '第二条' } });
    fireEvent.click(screen.getByRole('button', { name: '编辑批注笔记' }));
    expect(screen.getByDisplayValue('重写第一条')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '添加批注笔记' }));
    expect(screen.getByDisplayValue('第二条')).toBeTruthy();
  });

  it('keeps unfinished text during an outline visit and drops it only on explicit cancellation', () => {
    const drafts = new Map<string, string>();
    const panel = <PdfAnnotationsPanel {...props} highlights={SAMPLE_HIGHLIGHTS} commentDrafts={drafts} />;
    const { rerender } = render(panel);
    const start = () => fireEvent.click(screen.getByRole('button', { name: '添加批注笔记' }));
    start();
    fireEvent.change(screen.getByPlaceholderText('记录批注想法…'), { target: { value: '还没写完' } });
    rerender(<div>大纲</div>);
    rerender(panel);
    start();
    expect(screen.getByDisplayValue('还没写完')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(drafts.size).toBe(0);
    expect(props.onUpdateHighlightComment).not.toHaveBeenCalled();
  });

  it('removes a stale filter when the final highlight of that color disappears', () => {
    const { rerender } = render(<PdfAnnotationsPanel {...props} highlights={SAMPLE_HIGHLIGHTS} />);
    fireEvent.click(screen.getByRole('button', { name: '核心结论' }));
    expect(screen.queryByText(SAMPLE_HIGHLIGHTS[1]!.text)).toBeNull();
    rerender(<PdfAnnotationsPanel {...props} highlights={[SAMPLE_HIGHLIGHTS[1]!]} />);
    expect(screen.getByText(SAMPLE_HIGHLIGHTS[1]!.text)).toBeTruthy();
  });

  it('provides a keyboard-focusable page target separate from edit and delete', () => {
    const onSelectHighlight = vi.fn();
    render(<PdfAnnotationsPanel {...props} highlights={SAMPLE_HIGHLIGHTS} onSelectHighlight={onSelectHighlight} />);
    const locate = screen.getByRole('button', { name: /定位到第 2 页 · Transformer/ });
    locate.focus();
    expect(locate).toHaveFocus();
    fireEvent.click(locate);
    expect(onSelectHighlight).toHaveBeenCalledExactlyOnceWith(SAMPLE_HIGHLIGHTS[0]);
  });

  it('renders semantic color chips, displays comments, and filters by comment text', () => {
    render(
      <PdfAnnotationsPanel
        highlights={SAMPLE_HIGHLIGHTS}
        fileName="Attention.pdf"
        resourcePath="/论文/tb_attn"
        onSelectHighlight={vi.fn()}
        onRemoveHighlight={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: '核心结论' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '公式数据' })).toBeTruthy();
    expect(screen.getByText('用自注意力替代循环结构，实现并行训练。')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('筛选批注内容…'), {
      target: { value: '并行训练' },
    });
    expect(screen.getByText('Transformer eliminates recurrence entirely.')).toBeTruthy();
    expect(screen.queryByText('Attention(Q, K, V) = softmax(QK^T / sqrt(d_k))V')).toBeNull();
  });

  it('supports inline note editing via button or Ctrl+Enter without triggering page jump', () => {
    const onSelect = vi.fn();
    const onUpdateComment = vi.fn();
    render(
      <PdfAnnotationsPanel
        highlights={SAMPLE_HIGHLIGHTS}
        fileName="Attention.pdf"
        resourcePath="/论文/tb_attn"
        onSelectHighlight={onSelect}
        onRemoveHighlight={vi.fn()}
        onUpdateHighlightComment={onUpdateComment}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '添加批注笔记' }));
    const textarea = screen.getByPlaceholderText('记录批注想法…');
    fireEvent.change(textarea, { target: { value: '  缩放因子 sqrt(d_k) 防止梯度消失  ' } });
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });

    expect(onUpdateComment).toHaveBeenCalledWith('hl-2', '缩放因子 sqrt(d_k) 防止梯度消失');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('locates the source from the comment text, keeping edits behind the pencil', () => {
    const onSelect = vi.fn();
    render(<PdfAnnotationsPanel {...props} highlights={SAMPLE_HIGHLIGHTS} onSelectHighlight={onSelect} />);
    fireEvent.click(screen.getByText(SAMPLE_HIGHLIGHTS[0]!.comment!));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(SAMPLE_HIGHLIGHTS[0]);
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '编辑批注笔记' }));
    expect(screen.getByRole('textbox')).toHaveValue(SAMPLE_HIGHLIGHTS[0]!.comment);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('exports highlight comments alongside quotes and positional backlinks', () => {
    render(
      <PdfAnnotationsPanel
        highlights={SAMPLE_HIGHLIGHTS}
        fileName="Attention.pdf"
        resourcePath="/论文/tb_attn"
        onSelectHighlight={vi.fn()}
        onRemoveHighlight={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '导出为笔记（2）' }));
    expect(saveAsNoteStart).toHaveBeenCalledTimes(1);
    const payload = saveAsNoteStart.mock.calls[0]![0] as { content: string; title: string };
    expect(payload.title).toBe('《Attention.pdf》批注汇总');
    expect(payload.content).toContain('**批注：** 用自注意力替代循环结构，实现并行训练。');
    expect(payload.content).toContain('ds-anchor://v1/pdf/tb_attn?page=2&rect=');
  });
});
