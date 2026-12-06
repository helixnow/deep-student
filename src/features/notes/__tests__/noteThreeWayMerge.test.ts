import React, { useRef } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  hasBalancedMarkdownBlockDelimiters,
  threeWayMergeMarkdown,
} from '../noteThreeWayMerge';
import { useNoteConflict } from '../hooks/useNoteConflict';

describe('threeWayMergeMarkdown (diff3 engine)', () => {
  it('losslessly merges when mobile edits top section and desktop edits bottom section', () => {
    const base = [
      '# 概率论期末总复习',
      '原第一段：古典概型与条件概率定义。',
      '',
      '## 第二节：大数定律',
      '原第二段：切比雪夫不等式推导。',
      '',
    ].join('\n');

    const ours = [
      '# 概率论期末总复习',
      '手机端修订：补充全概率公式与贝叶斯定理易错点。',
      '',
      '## 第二节：大数定律',
      '原第二段：切比雪夫不等式推导。',
      '',
    ].join('\n');

    const theirs = [
      '# 概率论期末总复习',
      '原第一段：古典概型与条件概率定义。',
      '',
      '## 第二节：大数定律',
      '电脑端修订：补充辛钦大数定律与中心极限定理证明。',
      '',
    ].join('\n');

    const result = threeWayMergeMarkdown(base, ours, theirs);
    expect(result).toEqual({
      status: 'clean',
      merged: [
        '# 概率论期末总复习',
        '手机端修订：补充全概率公式与贝叶斯定理易错点。',
        '',
        '## 第二节：大数定律',
        '电脑端修订：补充辛钦大数定律与中心极限定理证明。',
        '',
      ].join('\n'),
      appliedOursHunks: 1,
      appliedTheirsHunks: 1,
    });
  });

  it('cleanly merges top edit with bottom append even without trailing newline', () => {
    const base = '标题\n段落一\n分隔行\n段落二';
    const ours = '新标题\n段落一\n分隔行\n段落二';
    const theirs = '标题\n段落一\n分隔行\n段落二\n新增尾行';

    const result = threeWayMergeMarkdown(base, ours, theirs);
    expect(result).toEqual({
      status: 'clean',
      merged: '新标题\n段落一\n分隔行\n段落二\n新增尾行',
      appliedOursHunks: 1,
      appliedTheirsHunks: 1,
    });
  });

  it('merges convergent identical edits on the same line without false conflict', () => {
    const base = '第一行\n错别字原句\n最后一行\n';
    const ours = '第一行\n修正后句子\n最后一行\n';
    const theirs = '第一行\n修正后句子\n最后一行\n';

    const result = threeWayMergeMarkdown(base, ours, theirs);
    expect(result).toEqual({
      status: 'clean',
      merged: '第一行\n修正后句子\n最后一行\n',
      appliedOursHunks: 1,
      appliedTheirsHunks: 1,
    });
  });

  it('reports conflict with markers when both sides modify the same or immediately adjacent lines', () => {
    const base = '前言\n竞争行\n结尾\n';
    const ours = '前言\n我的修改\n结尾\n';
    const theirs = '前言\n远端修改\n结尾\n';

    const overlapping = threeWayMergeMarkdown(base, ours, theirs);
    expect(overlapping.status).toBe('conflict');
    if (overlapping.status === 'conflict') {
      expect(overlapping.reason).toBe('overlapping_edits');
      expect(overlapping.mergedWithMarkers).toContain('<<<<<<< OURS\n我的修改\n=======\n远端修改\n>>>>>>> THEIRS');
      expect(overlapping.hunks.some((h) => h.type === 'conflict')).toBe(true);
    }

    // Adjacent lines with 0 unchanged separator lines also conservatively conflict
    const adjBase = '第一行\n第二行\n';
    const adjOurs = '第一行改\n第二行\n';
    const adjTheirs = '第一行\n第二行改\n';
    const adjacent = threeWayMergeMarkdown(adjBase, adjOurs, adjTheirs);
    expect(adjacent.status).toBe('conflict');
  });

  it('conservatively downgrades to conflict if merged output breaks fenced code or $$ math delimiters', () => {
    expect(hasBalancedMarkdownBlockDelimiters('```ts\nconst x = 1;\n```\n\n$$\na + b = c\n$$\n')).toBe(true);
    expect(hasBalancedMarkdownBlockDelimiters('```ts\nconst x = 1;\n')).toBe(false);
    expect(hasBalancedMarkdownBlockDelimiters('$$\na + b = c\n')).toBe(false);
    // `$$` inside fenced code or inline code does not count as unbalanced display math
    expect(hasBalancedMarkdownBlockDelimiters('Use `$$` inline and:\n```sh\necho $$\n```\n')).toBe(true);

    // Non-overlapping edits where one side opens a fence and the other deletes the closer -> downgrade to conflict!
    const base = '```python\nx = 1\n\ny = 2\n```\n';
    const ours = '```python\nx = 10\n\ny = 2\n```\n';
    const theirs = '```python\nx = 1\n\ny = 20\n';

    const brokenCode = threeWayMergeMarkdown(base, ours, theirs);
    expect(brokenCode.status).toBe('conflict');
    if (brokenCode.status === 'conflict') {
      expect(brokenCode.reason).toBe('unbalanced_block_delimiters');
    }

    // Unbalanced $$ math block across non-overlapping regions -> downgrade to conflict!
    const mathBase = '$$\na = 1\n\nb = 2\n$$\n';
    const mathOurs = '$$\na = 10\n\nb = 2\n$$\n';
    const mathTheirs = '$$\na = 1\n\nb = 20\n';

    const brokenMath = threeWayMergeMarkdown(mathBase, mathOurs, mathTheirs);
    expect(brokenMath.status).toBe('conflict');
    if (brokenMath.status === 'conflict') {
      expect(brokenMath.reason).toBe('unbalanced_block_delimiters');
    }
  });
});

describe('useNoteConflict three-way merge integration & wikilink back-stack closure', () => {
  it('exposes conflictMergedCandidate when baseContent is available and applies merged resolution cleanly', () => {
    const base = '# 笔记\n上段原文\n\n下段原文\n';
    const mine = '# 笔记\n上段本地修改\n\n下段原文\n';
    const server = '# 笔记\n上段原文\n\n下段云端修改\n';

    const onApplyMerged = vi.fn();
    const restoreMine = vi.fn();

    const { result } = renderHook(() => {
      const noteIdRef = useRef<string | null>('note-1');
      const contentRef = useRef<string>(mine);
      const isUnmountedRef = useRef<boolean>(false);
      const baseMapRef = useRef(new Map([['note-1', base]]));
      return useNoteConflict({
        noteId: 'note-1',
        noteIdRef,
        contentRef,
        isUnmountedRef,
        baseContentRef: baseMapRef,
        onApplyMerged,
      });
    });

    act(() => {
      window.dispatchEvent(
        new CustomEvent('notes:content-conflict', {
          detail: {
            noteId: 'note-1',
            restoreMine,
            serverContent: server,
          },
        }),
      );
    });

    expect(result.current.conflictMergeResult?.status).toBe('clean');
    expect(result.current.conflictMergedCandidate).toBe('# 笔记\n上段本地修改\n\n下段云端修改\n');

    act(() => {
      result.current.resolveConflict('merged', result.current.conflictAction!);
    });

    expect(onApplyMerged).toHaveBeenCalledWith('# 笔记\n上段本地修改\n\n下段云端修改\n', 'note-1');
    expect(restoreMine).not.toHaveBeenCalled();
    expect(result.current.conflictAction).toBeNull();
  });

  it('intercepts Android back button for wikilink candidatePicker and createConfirm overlays in LIFO order', async () => {
    const { handleAndroidBack } = await import('@/app/navigation/androidBackCoordinator');
    const {
      closeWikilinkCandidatePicker,
      openWikilinkCandidatePicker,
    } = await import('@/components/crepe/plugins/wikilink/candidatePicker');
    const {
      closeWikilinkCreateConfirm,
      isWikilinkCreateConfirmOpenFor,
      openWikilinkCreateConfirm,
    } = await import('@/components/crepe/plugins/wikilink/createConfirm');

    const anchor = document.createElement('span');
    document.body.appendChild(anchor);
    try {
      // 1. CreateConfirm back interception
      openWikilinkCreateConfirm({
        anchor,
        title: '待建双链笔记',
        onConfirm: vi.fn(),
      });
      expect(isWikilinkCreateConfirmOpenFor(anchor)).toBe(true);
      expect(handleAndroidBack()).toBe(true);
      expect(isWikilinkCreateConfirmOpenFor(anchor)).toBe(false);
      expect(handleAndroidBack()).toBe(false);

      // 2. CandidatePicker back interception
      openWikilinkCandidatePicker({
        anchor,
        target: '同名笔记',
        candidateIds: ['note_a', 'note_b'],
        getNotes: () => [
          { id: 'note_a', title: '同名笔记', path: '/A/note_a' },
          { id: 'note_b', title: '同名笔记', path: '/B/note_b' },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelector('.crepe-wikilink-candidates:not([style*="display: none"])')).toBeTruthy();
      expect(handleAndroidBack()).toBe(true);
      expect(document.querySelector('.crepe-wikilink-candidates:not([style*="display: none"])')).toBeNull();
      expect(handleAndroidBack()).toBe(false);
    } finally {
      closeWikilinkCreateConfirm();
      closeWikilinkCandidatePicker();
      anchor.remove();
    }
  });
});
