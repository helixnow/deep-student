import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { buildAnkiGenerationOptions } from '../../../plugins/blocks/components/ankiCardsBlockFields';
import { canLoadCitationPdfPage, MarkdownRenderer } from '../MarkdownRenderer';
import { stabilizeStreamingMarkdownTables } from '../StreamingMarkdownRenderer';
import { extractNoteTitle, suggestChatNoteTitle } from '../../message/messageItemUtils';
import { stripLeadingDuplicateTitle } from '@/shared/notes/saveTextAsNote';
import { chatCitationsToNoteMarkdown } from '@/features/notes/noteOrigin';
import { createCitationPattern } from '../../../utils/citationParser';

const getPdfPageImageDataUrlMock = vi.fn();

vi.mock('@/api/vfsRagApi', () => ({
  getPdfPageImageDataUrl: (...args: unknown[]) => getPdfPageImageDataUrlMock(...args),
}));

vi.mock('@/utils/lazyStyles', () => ({
  ensureKatexStyles: vi.fn(),
}));

describe('Chat regressions: Anki options, mindmap citations, save-as-note, and streaming table math', () => {
  beforeEach(() => {
    getPdfPageImageDataUrlMock.mockReset();
  });

  it('fills all required AnkiGenerationOptions defaults including max_cards_per_mistake', () => {
    const opts = buildAnkiGenerationOptions({ deck_name: 'Linear Algebra' }, 'Probability');
    expect(opts).toEqual({
      deck_name: 'Probability',
      note_type: 'Basic',
      enable_images: false,
      max_cards_per_source: 3,
      max_cards_per_mistake: 3,
    });

    const preserved = buildAnkiGenerationOptions({
      deck_name: 'Physics',
      note_type: 'Cloze',
      enable_images: true,
      max_cards_per_mistake: 5,
    });
    expect(preserved).toEqual({
      deck_name: 'Physics',
      note_type: 'Cloze',
      enable_images: true,
      max_cards_per_source: 5,
      max_cards_per_mistake: 5,
    });
  });

  it('forbids loading PDF page images for mindmap/note resources and degrades failed citation images to clickable badges', async () => {
    expect(canLoadCitationPdfPage({ resourceId: 'res_mm_1', pageIndex: 0, resourceType: 'mindmap' })).toBe(false);
    expect(canLoadCitationPdfPage({ resourceId: 'res_mm_1', pageIndex: 0, resourceType: 'mindmaps' })).toBe(false);
    expect(canLoadCitationPdfPage({ resourceId: 'res_note_1', pageIndex: 0, resourceType: 'note' })).toBe(false);
    expect(canLoadCitationPdfPage({ resourceId: 'mm_abc123', pageIndex: 0 })).toBe(false);
    expect(canLoadCitationPdfPage({ resourceId: 'res_pdf_1', pageIndex: 0, resourceType: 'textbook' })).toBe(true);

    // 1. Mindmap citation with :图片 must NEVER invoke getPdfPageImageDataUrl and still render a clickable badge
    const { container: mmContainer } = render(
      <MarkdownRenderer
        content="导图结论[知识库-2:图片]"
        enableCitations
        onCitationClick={vi.fn()}
        resolveCitationImage={() => ({
          resourceId: 'res_mm_1',
          pageIndex: 0,
          resourceType: 'mindmap',
          title: '概率论思维导图',
        })}
      />,
    );
    expect(getPdfPageImageDataUrlMock).not.toHaveBeenCalled();
    expect(mmContainer.querySelector('.citation-image-open')).toBeNull();
    expect(mmContainer.querySelector('[data-citation-anchor="true"]')).not.toBeNull();

    // 2. PDF page image failure must degrade cleanly to clickable badge instead of leaving 0px .citation-image-open
    getPdfPageImageDataUrlMock.mockRejectedValueOnce(new Error('page render failed'));
    const { container: pdfContainer } = render(
      <MarkdownRenderer
        content="教材结论[知识库-1:图片]"
        enableCitations
        onCitationClick={vi.fn()}
        resolveCitationImage={() => ({
          resourceId: 'res_pdf_9',
          pageIndex: 2,
          resourceType: 'textbook',
          title: '数学分析',
        })}
      />,
    );
    await waitFor(() => {
      expect(getPdfPageImageDataUrlMock).toHaveBeenCalledWith('res_pdf_9', 2);
      expect(pdfContainer.querySelector('.citation-image-open')).toBeNull();
    });
    expect(pdfContainer.querySelector('[data-citation-anchor="true"]')).not.toBeNull();
  });

  it('extracts note titles without leaving ## prefixes and strips duplicate leading markdown headings', () => {
    expect(extractNoteTitle('## 贝叶斯定理总结\n\n正文第一段')).toBe('贝叶斯定理总结');
    expect(extractNoteTitle('### **大数定律** 与中心极限定理\n内容')).toBe('大数定律 与中心极限定理');

    const stripped = stripLeadingDuplicateTitle('## 贝叶斯定理总结\n\n正文第一段', '贝叶斯定理总结');
    expect(stripped).toBe('正文第一段');

    // Non-heading plain first line must stay untouched
    expect(stripLeadingDuplicateTitle('相对论要点\n第二行', '相对论要点')).toBe('相对论要点\n第二行');
  });

  it('qualifies only generic note headings with a meaningful chat topic', () => {
    expect(extractNoteTitle('## ' + '长'.repeat(99) + '🚀标题')).toBe('长'.repeat(99) + '🚀');
    expect(extractNoteTitle('长'.repeat(59) + '🚀正文')).toBe('长'.repeat(59) + '🚀...');
    const heading = extractNoteTitle('## **核心纠正**\n\n圆轨道速度与半径有关');
    expect(suggestChatNoteTitle(heading, ' 卫星为何不掉落 ')).toBe('卫星为何不掉落 · 核心纠正');
    expect(suggestChatNoteTitle('1. Key Takeaways:', 'Orbital\nvelocity')).toBe('Orbital velocity · Key Takeaways');
    expect(suggestChatNoteTitle('总结', '轨道速度总结')).toBe('轨道速度总结');
    expect(suggestChatNoteTitle('贝叶斯定理总结', '概率论')).toBe('贝叶斯定理总结');
    expect(suggestChatNoteTitle('Summary of orbits', 'Physics')).toBe('Summary of orbits');
    for (const topic of [undefined, null, '  ', '新对话', 'New Chat', 'Untitled']) {
      expect(suggestChatNoteTitle(heading, topic)).toBe(heading);
    }
  });

  it('preserves [1] citations and appends a bottom sources list when saving chat answer as note', () => {
    const md = chatCitationsToNoteMarkdown(
      '结论一[知识库-1]，结论二[2]，详见[PDF@file_1:3]。',
      (page) => `第 ${page} 页`,
      {
        buildPdfRefHref: (sourceId, page) => `pdfref://${sourceId}#page=${page}`,
        createCitationPattern,
        referencesHeading: '参考来源',
        resolveCitation: (_typeText, index) => {
          if (index === 1) {
            return { title: '概率论讲义', resourceId: 'file_1', pageIndex: 2, resourceType: 'textbook' };
          }
          if (index === 2) {
            return { title: '概率论思维导图', resourceType: 'mindmap' };
          }
          return null;
        },
      },
    );

    expect(md).toContain('结论一[1]，结论二[2]，详见[第 3 页](pdfref://file_1#page=3)。');
    expect(md).toContain('### 参考来源');
    expect(md).toContain('- [1] 概率论讲义 · [第 3 页](pdfref://file_1#page=3)');
    expect(md).toContain('- [2] 概率论思维导图');
  });

  it('does not split streaming markdown table cells on pipes inside $E|X|$ or \\(E|X|\\)', () => {
    const streamingTable = [
      '| 统计量 | 表达式 | 说明 |',
      '| --- | --- | --- |',
      '| 绝对矩 | $E|X|$ | 一阶绝对中心矩 |',
      '| 条件期望 | \\(E(X|Y)\\) | 给定 Y 的期望 |',
    ].join('\n');

    const stabilized = stabilizeStreamingMarkdownTables(streamingTable, true);
    expect(stabilized).toContain('| 绝对矩 | $E|X|$ | 一阶绝对中心矩 |');
    expect(stabilized).toContain('| 条件期望 | \\(E(X|Y)\\) | 给定 Y 的期望 |');
  });
});
