import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { MediaStudyCompanionRenderContext } from '@/features/learning-hub/apps/views/media/mediaStudyCompanion';
import type { TranscriptSegment } from '@/features/learning-hub/apps/views/media/mediaTranscriptApi';
import { handoutToMarkdown } from '@/features/media-handout/markdown';

const {
  invokeMock,
  useGenerateHandoutMock,
  openHandoutNoteMock,
  useReferenceToChatMock,
  relatedNotesMock,
  startMediaChatMock,
  showGlobalNotificationMock,
} = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  useGenerateHandoutMock: vi.fn(),
  openHandoutNoteMock: vi.fn(),
  useReferenceToChatMock: vi.fn(),
  relatedNotesMock: vi.fn(),
  startMediaChatMock: vi.fn(),
  showGlobalNotificationMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) => {
        if (options && typeof options.defaultValue === 'string') {
          return options.defaultValue.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, name: string) =>
            options[name] !== undefined && options[name] !== null ? String(options[name]) : '',
          );
        }
        return options ? `${key} ${JSON.stringify(options)}` : key;
      },
      i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
    }),
  };
});

vi.mock('@/features/media-handout', () => ({
  useGenerateHandout: useGenerateHandoutMock,
  openHandoutNote: openHandoutNoteMock,
}));

vi.mock('@/features/learning-hub/useReferenceToChat', () => ({
  useReferenceToChat: useReferenceToChatMock,
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    mediaStudioApi: {
      ...actual.mediaStudioApi,
      relatedNotes: relatedNotesMock,
    },
  };
});

vi.mock('../mediaChat', () => ({
  startMediaChat: startMediaChatMock,
}));

vi.mock('@/components/UnifiedNotification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/UnifiedNotification')>();
  return {
    ...actual,
    showGlobalNotification: showGlobalNotificationMock,
  };
});

import {
  MediaHandoutTab,
  MediaAskTab,
  buildMediaHandoutDocument,
  parseHandoutMarkdownToDocument,
} from '../components/MediaStudyTabs';

const sampleSegments: TranscriptSegment[] = [
  {
    idx: 0,
    startMs: 5_000,
    endMs: 25_000,
    text: '特征值与特征向量描述了线性变换的不变方向',
    status: 'done',
  },
  {
    idx: 1,
    startMs: 95_000,
    endMs: 115_000,
    text: '实对称矩阵必定可以正交对角化',
    status: 'done',
  },
];

function createMockContext(
  overrides: Partial<MediaStudyCompanionRenderContext> = {},
): MediaStudyCompanionRenderContext {
  return {
    resourceId: 'file_lec_03',
    kind: 'video',
    src: 'blob:video-lec-03',
    fileName: '线性代数第3讲.mp4',
    transcriptStatus: 'done',
    hasTranscript: true,
    doneSegments: 2,
    totalSegments: 2,
    segments: sampleSegments,
    chapters: [
      { seconds: 0, title: '特征值与特征向量导引' },
      { seconds: 90, title: '实对称矩阵的正交对角化' },
    ],
    currentChapterIndex: 1,
    seekTo: vi.fn(),
    getCurrentTime: () => 110,
    ...overrides,
  };
}

describe('MediaStudyTabs — HandoutReaderView & ContextualMiniChat integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'handout_llm_complete') {
        return '本段的核心结论是：实对称矩阵一定可以正交对角化，且不同特征值对应的特征向量彼此正交 [01:35]。';
      }
      return null;
    });
    useGenerateHandoutMock.mockReturnValue({
      running: false,
      progress: null,
      result: null,
      start: vi.fn(),
      cancel: vi.fn(),
    });
    useReferenceToChatMock.mockReturnValue({
      referenceToChat: vi.fn().mockResolvedValue({ success: true }),
    });
    relatedNotesMock.mockResolvedValue([
      { id: 'note-handout-1', title: '线性代数第3讲 · 课堂讲义', updatedAt: Date.now() },
    ]);
    startMediaChatMock.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1. builds a structured HandoutDocument from course title, chapters, and transcript segments', () => {
    const ctx = createMockContext();
    const doc = buildMediaHandoutDocument(ctx);

    expect(doc.title).toBe('线性代数第3讲 · 精读讲义');
    expect(doc.sections).toHaveLength(2);
    expect(doc.sections[0].heading).toBe('特征值与特征向量导引');
    expect(doc.sections[1].heading).toBe('实对称矩阵的正交对角化');
    expect(doc.sections[0].blocks.some((b) => b.type === 'callout')).toBe(true);
    expect(doc.sections[0].blocks.some((b) => b.type === 'checkpoint')).toBe(true);
  });

  it('reopens a long lecture with its generated table and ignores unrelated or invalid anchors', () => {
    const markdown = handoutToMarkdown({
      resourceId: 'file_current', lang: 'en', title: 'Long lecture', summary: 'Review',
      sections: [{
        heading: 'Examples', startSec: 5405,
        blocks: [{ type: 'table', header: ['A', 'B'], rows: [['甲 | 乙', '3']] }],
      }],
    });
    const parsed = parseHandoutMarkdownToDocument([
      markdown,
      '## Other course', '[媒体@file_other:01:00]',
      '## Invalid', '[媒体@file_current:01:99]',
      '## Review [媒体 @res_current:1:31:30]',
    ].join('\n'), 'Lecture', ['file_current', 'res_current']);
    expect(parsed?.sections.map(section => section.anchorSeconds)).toEqual([5405, undefined, undefined, 5490]);
    expect(parsed?.sections[3].heading).toBe('Review');
    expect(parsed?.sections[0].blocks).toContainEqual({
      type: 'table', header: ['A', 'B'], rows: [['甲 | 乙', '3']],
    });
  });

  it('ignores a stale related-notes response when the tab reopens and allows retry after failure', async () => {
    let finish!: (notes: unknown[]) => void;
    relatedNotesMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ id: 'current', title: 'Current handout', updatedAt: 1 }]);
    const ctx = createMockContext();
    const view = render(<MediaHandoutTab ctx={ctx} visible />);
    view.rerender(<MediaHandoutTab ctx={ctx} visible={false} />);
    view.rerender(<MediaHandoutTab ctx={ctx} visible />);
    expect(await screen.findByRole('alert')).toHaveTextContent('mediaStudio:handout.listFailed');
    expect(screen.queryByText('mediaStudio:handout.empty')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    await screen.findByText('Current handout');
    await act(async () => finish([{ id: 'stale', title: 'Stale handout', updatedAt: 1 }]));
    expect(screen.queryByText('Stale handout')).toBeNull();
    fireEvent.click(screen.getByText('Current handout'));
    expect(openHandoutNoteMock).toHaveBeenCalledWith('current');
  });

  it('2. toggles inline HandoutReaderView in MediaHandoutTab and renders chapters & interactive checkpoints', async () => {
    const ctx = createMockContext();
    render(<MediaHandoutTab ctx={ctx} visible={true} />);

    const toggleBtn = screen.getByTestId('toggle-inline-handout-reader');
    expect(toggleBtn).toBeTruthy();
    expect(screen.queryByTestId('handout-reader-view')).toBeNull();

    // 展开内联印刷级讲义阅读器
    fireEvent.click(toggleBtn);
    expect(screen.getByTestId('handout-reader-view')).toBeTruthy();
    expect(screen.getByText('线性代数第3讲 · 精读讲义')).toBeTruthy();

    // 校验随堂自测判题交互
    const checkpointCard = screen.getByTestId('handout-checkpoint-media-cp-1');
    expect(checkpointCard).toBeTruthy();
    const optionButtons = checkpointCard.querySelectorAll('button');
    expect(optionButtons.length).toBeGreaterThanOrEqual(3);

    fireEvent.click(optionButtons[0]);
    expect(screen.getByText('回答正确')).toBeTruthy();
    expect(screen.getByTestId('checkpoint-explanation-media-cp-1')).toBeTruthy();
  });

  it('3. links HandoutReaderView "转存至笔记" action to openHandoutNote when a handout note exists', async () => {
    useGenerateHandoutMock.mockReturnValue({
      running: false,
      progress: null,
      result: {
        noteId: 'note-generated-99',
        title: '生成的讲义',
        sectionCount: 2,
        figureCount: 0,
        framesDegraded: false,
      },
      start: vi.fn(),
      cancel: vi.fn(),
    });

    const ctx = createMockContext();
    render(<MediaHandoutTab ctx={ctx} visible={true} />);

    fireEvent.click(screen.getByTestId('toggle-inline-handout-reader'));
    const saveToNoteBtn = screen.getByText('转存至笔记');
    fireEvent.click(saveToNoteBtn);

    expect(openHandoutNoteMock).toHaveBeenCalledWith('note-generated-99');
  });

  it('4. preserves existing MediaHandoutTab generate button, chapter list seek, and related notes list', async () => {
    const ctx = createMockContext();
    render(<MediaHandoutTab ctx={ctx} visible={true} />);

    // 保留 data-media-handout-generate 与 data-media-chapters
    expect(document.querySelector('[data-media-handout-generate]')).toBeTruthy();
    expect(document.querySelector('[data-media-chapters]')).toBeTruthy();

    // 点击章节跳转时间轴
    fireEvent.click(screen.getByText('实对称矩阵的正交对角化'));
    expect(ctx.seekTo).toHaveBeenCalledWith(90);

    // 等待关联笔记加载并点击打开
    await waitFor(() => {
      expect(screen.getByText('线性代数第3讲 · 课堂讲义')).toBeTruthy();
    });
    fireEvent.click(screen.getByText('线性代数第3讲 · 课堂讲义'));
    expect(openHandoutNoteMock).toHaveBeenCalledWith('note-handout-1');
  });

  it('5. mounts ContextualMiniChat in MediaAskTab bound to the current video timestamp anchor', () => {
    const ctx = createMockContext({ getCurrentTime: () => 110 });
    render(<MediaAskTab ctx={ctx} meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }} />);

    expect(screen.getByTestId('contextual-mini-chat')).toBeTruthy();
    const anchorPill = screen.getByTestId('mini-chat-anchor-pill');
    expect(anchorPill.textContent).toContain('视频时间点');
    expect(anchorPill.textContent).toContain('01:50 · 线性代数第3讲');
  });

  it('6. supports asking in ContextualMiniChat and promoting to main chat via startMediaChat with video anchor', async () => {
    const ctx = createMockContext({ getCurrentTime: () => 110 });
    render(<MediaAskTab ctx={ctx} meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }} />);

    // 点击伴读小窗内的预设指令「解释当前片段」
    fireEvent.click(screen.getByText('解释当前片段'));

    // 点击「迁入主会话」
    fireEvent.click(screen.getByTestId('promote-to-main-chat-btn'));

    await waitFor(() => {
      expect(startMediaChatMock).toHaveBeenCalledTimes(1);
    });
    expect(startMediaChatMock).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: 'file_lec_03',
        name: '线性代数第3讲.mp4',
        prompt: expect.stringContaining('[媒体@file_lec_03:01:50]'),
      }),
    );
  });

  it('7. unifies Ask tab around MediaCompanionQaCard without duplicated start-chat or quick-prompt cards below', async () => {
    const ctx = createMockContext({ getCurrentTime: () => 110 });
    render(<MediaAskTab ctx={ctx} meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }} />);

    expect(document.querySelector('[data-media-ask]')).toBeNull();
    expect(document.querySelector('[data-media-ask-moment]')).toBeNull();

    // Promoting with no messages sends the recent-moment prompt to main chat via the unified card header action
    fireEvent.click(screen.getByTestId('promote-to-main-chat-btn'));

    await waitFor(() => {
      expect(startMediaChatMock).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceId: 'file_lec_03',
          prompt: expect.stringContaining('mediaStudio:ask.prompt.moment'),
        }),
      );
    });
  });

  it('8. triggers handout generation and does NOT fake "已转存至笔记" when no handout note exists yet', async () => {
    const generateSpy = vi.fn();
    useGenerateHandoutMock.mockReturnValue({
      running: false,
      progress: null,
      result: null,
      start: generateSpy,
      cancel: vi.fn(),
    });
    relatedNotesMock.mockResolvedValue([]);

    const ctx = createMockContext();
    render(<MediaHandoutTab ctx={ctx} visible={true} />);

    await waitFor(() => {
      expect(relatedNotesMock).toHaveBeenCalledWith('file_lec_03');
    });

    fireEvent.click(screen.getByTestId('toggle-inline-handout-reader'));
    const saveBtn = screen.getByRole('button', { name: '转存至笔记' });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(generateSpy).toHaveBeenCalledTimes(1);
    });
    expect(openHandoutNoteMock).not.toHaveBeenCalled();
    expect(showGlobalNotificationMock).toHaveBeenCalledWith(
      'info',
      expect.stringContaining('正在生成讲义笔记'),
    );
    expect(saveBtn).toHaveAttribute('data-saved', 'false');
    expect(screen.queryByText('已转存至笔记')).toBeNull();
  });

  it('9. answers questions via real LLM completion with clickable timestamp citations and shows explicit unconfigured notice only when no model is configured', async () => {
    const seekTo = vi.fn();
    const ctx = createMockContext({ getCurrentTime: () => 110, seekTo });
    const { unmount } = render(
      <MediaAskTab ctx={ctx} meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }} />,
    );

    const input = screen.getByRole('textbox', { name: '伴读提问输入框' });
    fireEvent.change(input, { target: { value: '这一段讲的核心结论是什么？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送伴读提问' }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'handout_llm_complete',
        expect.objectContaining({
          jsonMode: false,
          prompt: expect.stringContaining('这一段讲的核心结论是什么？'),
        }),
      );
    });

    const msgList = screen.getByTestId('mini-chat-message-list');
    await waitFor(() => {
      expect(msgList.textContent).toContain('实对称矩阵一定可以正交对角化');
    });
    // Must not tell a configured user to migrate to main chat
    expect(msgList.textContent).not.toContain('迁入主会话');

    // Clickable 01:35 citation with Play SVG icon seeks the player directly to 95s
    const citationBtn = screen.getByRole('button', { name: '跳转到 01:35' });
    expect(citationBtn.querySelector('svg')).toBeTruthy();
    expect(citationBtn.textContent).toContain('01:35');
    fireEvent.click(citationBtn);
    expect(seekTo).toHaveBeenCalledWith(95);

    unmount();

    // When no LLM model / API key is configured, show explicit unconfigured notice + settings button
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'handout_llm_complete') {
        throw { error_type: 'Configuration', message: '对话模型未配置', details: null };
      }
      return null;
    });
    render(
      <MediaAskTab ctx={ctx} meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '解释当前片段' }));
    const notice = await screen.findByTestId('media-qa-unconfigured-notice');
    expect(notice.textContent).toContain('未配置 AI 模型，已为您定位相关字幕片段');
    expect(notice.textContent).not.toContain('迁入主会话');
    expect(screen.getByTestId('media-qa-open-settings-btn')).toBeInTheDocument();
  });

  it('10. refreshes ContextualMiniChat video_timestamp anchor in real time while MediaAskTab is visible', () => {
    vi.useFakeTimers();
    let currentTime = 110;
    const ctx = createMockContext({ getCurrentTime: () => currentTime });

    render(
      <MediaAskTab
        ctx={ctx}
        meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }}
        visible={true}
      />,
    );

    expect(screen.getByTestId('mini-chat-anchor-pill').textContent).toContain('01:50');

    currentTime = 125;
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(screen.getByTestId('mini-chat-anchor-pill').textContent).toContain('02:05');
  });

  it('11. uses the handout barrel, local companion card and @/utils/cn without importing chat', () => {
    const sourcePath = path.resolve(__dirname, '../components/MediaStudyTabs.tsx');
    const code = fs.readFileSync(sourcePath, 'utf-8');

    expect(code).toContain("from '@/utils/cn'");
    expect(code).not.toContain("from '@/lib/utils'");
    expect(code).toContain("from '@/features/learning-hub'");
    expect(code).toContain("from './MediaCompanionQaCard'");
    expect(code).not.toContain('@/features/chat');
    expect(code).not.toContain('@/features/learning-hub/components/HandoutReaderView');
    expect(code).not.toContain('@/features/chat/components/ContextualMiniChat');
  });

  it('12. [S3-11 & S3-17] strips duplicate chapter prefixes in parseHandoutMarkdownToDocument and places ContextualMiniChat first in MediaAskTab with visible input & re-expand on tab activation', () => {
    const parsedDoc = parseHandoutMarkdownToDocument(
      [
        '# 线性代数精讲',
        '## 一、一、特征值导引',
        '[媒体@file_lec_03:01:30] 特征方程求解要点',
        '## 二、二、实对称矩阵正交对角化',
        '- 不同特征值的特征向量正交',
      ].join('\n'),
      '线性代数第3讲',
    );
    expect(parsedDoc).not.toBeNull();
    expect(parsedDoc?.sections[0].heading).toBe('特征值导引');
    expect(parsedDoc?.sections[1].heading).toBe('实对称矩阵正交对角化');

    const ctx = createMockContext({ getCurrentTime: () => 110 });
    const { rerender } = render(
      <MediaAskTab
        ctx={ctx}
        meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }}
        visible={true}
      />,
    );

    const miniChat = screen.getByTestId('contextual-mini-chat');
    expect(miniChat).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '伴读提问输入框' })).toBeVisible();
    expect(screen.getByRole('button', { name: '发送伴读提问' })).toBeVisible();

    // Minimizing then switching tab away and back re-expands ContextualMiniChat so input is never hidden
    fireEvent.click(screen.getByRole('button', { name: '最小化伴读小窗' }));
    expect(screen.getByTestId('contextual-mini-chat-pill')).toBeInTheDocument();

    rerender(
      <MediaAskTab
        ctx={ctx}
        meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }}
        visible={false}
      />,
    );
    rerender(
      <MediaAskTab
        ctx={ctx}
        meta={{ name: '线性代数第3讲.mp4', mimeType: 'video/mp4' }}
        visible={true}
      />,
    );
    expect(screen.getByTestId('contextual-mini-chat')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '伴读提问输入框' })).toBeVisible();
  });
});
