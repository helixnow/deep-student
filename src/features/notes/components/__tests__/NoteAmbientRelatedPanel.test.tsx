import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAmbientRelatedCache,
  queryAmbientRelatedNotes,
  type AmbientCandidateNote,
} from '@/shared/notes/ambientRelatedService';
import { NoteAmbientRelatedPanel } from '@/shared/notes/NoteAmbientRelatedPanel';

const SAMPLE_CANDIDATES: AmbientCandidateNote[] = [
  {
    id: 'note-self',
    title: '实对称矩阵正交对角化',
    path: '/线性代数/note-self',
    content: '实对称矩阵必可由正交矩阵对角化，不同特征值对应的特征向量正交。',
  },
  {
    id: 'note-linked',
    title: '施密特正交化',
    path: '/线性代数/第二章/note-linked',
    content: '施密特正交化可将线性无关向量组转化为标准正交基。',
  },
  {
    id: 'note-quadratic',
    title: '二次型与主轴定理',
    path: '/线性代数/第五章/note-quadratic',
    courseName: '线性代数 · 第五章',
    content: '利用正交矩阵将实二次型化为标准形的过程本质上就是特征值正交对角化。',
    updatedAt: 200,
  },
  {
    id: 'note-pca',
    title: '主成分分析 (PCA) 推导',
    path: '/机器学习/降维/note-pca',
    content: '协方差矩阵是实对称半正定矩阵，通过对角化求解最大特征值对应的主方向。',
    updatedAt: 180,
  },
  {
    id: 'note-irrelevant',
    title: '唐宋诗词格律笔记',
    path: '/大学语文/note-irrelevant',
    content: '平仄交替与粘对规则分析。',
    updatedAt: 300,
  },
];

describe('ambientRelatedService & NoteAmbientRelatedPanel', () => {
  beforeEach(() => {
    clearAmbientRelatedCache();
  });

  it('excludes self and already-linked [[wikilinks]], ranks relevant unlinked past notes, and hits LRU cache', async () => {
    const loadCandidates = vi.fn(async () => SAMPLE_CANDIDATES);

    const first = await queryAmbientRelatedNotes({
      noteId: 'note-self',
      noteTitle: '实对称矩阵正交对角化',
      activeHeading: '特征值与正交变换',
      markdown: '前置方法参见 [[施密特正交化]]，下面讨论特征值重数与正交矩阵构造。',
      loadCandidates,
    });

    expect(loadCandidates).toHaveBeenCalledTimes(1);
    expect(first.fromCache).toBe(false);

    const ids = first.items.map((item) => item.id);
    expect(ids).not.toContain('note-self');
    expect(ids).not.toContain('note-linked');
    expect(ids).not.toContain('note-irrelevant');
    expect(ids).toEqual(['note-quadratic', 'note-pca']);

    // Repeat identical query -> served from LRU cache without invoking candidate loader
    const second = await queryAmbientRelatedNotes({
      noteId: 'note-self',
      noteTitle: '实对称矩阵正交对角化',
      activeHeading: '特征值与正交变换',
      markdown: '前置方法参见 [[施密特正交化]]，下面讨论特征值重数与正交矩阵构造。',
      loadCandidates,
    });
    expect(second.fromCache).toBe(true);
    expect(loadCandidates).toHaveBeenCalledTimes(1);
  });

  it('renders open hairline list with highlighted snippets and triggers [[...]] insert and open-compare callbacks', async () => {
    const onInsertWikilink = vi.fn();
    const onOpenNote = vi.fn();

    render(
      <NoteAmbientRelatedPanel
        noteId="note-self"
        noteTitle="实对称矩阵正交对角化"
        activeHeading="特征值与正交矩阵"
        markdown="前置参见 [[施密特正交化]]，求正交矩阵使二次型标准化。"
        debounceMs={0}
        loadCandidates={() => SAMPLE_CANDIDATES}
        onInsertWikilink={onInsertWikilink}
        onOpenNote={onOpenNote}
      />,
    );

    const items = await screen.findAllByTestId('note-ambient-item');
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('二次型与主轴定理');
    expect(items[0]!.textContent).toContain('线性代数 · 第五章');
    expect(items[0]!.querySelectorAll('mark.note-ambient-mark').length).toBeGreaterThan(0);

    const insertButtons = screen.getAllByRole('button', { name: '插入双链' });
    fireEvent.click(insertButtons[0]!);
    expect(onInsertWikilink).toHaveBeenCalledWith({
      noteId: 'note-quadratic',
      title: '二次型与主轴定理',
      wikilinkMarkdown: '[[二次型与主轴定理]]',
    });

    const openButtons = screen.getAllByRole('button', { name: '打开对照' });
    fireEvent.click(openButtons[1]!);
    await waitFor(() =>
      expect(onOpenNote).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'note-pca', title: '主成分分析 (PCA) 推导' }),
      ),
    );
  });
});
