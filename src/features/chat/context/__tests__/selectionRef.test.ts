/**
 * selectionRef / selection 定义 单元测试 — P0 选区即上下文
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/features/chat/pages/ensureActiveChatSession', () => ({
  ensureActiveChatSession: vi.fn(),
}));

vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: {
    has: vi.fn(),
    get: vi.fn(),
  },
}));

vi.mock('@/features/chat/resources', () => ({
  resourceStoreApi: {
    createOrReuse: vi.fn(),
    get: vi.fn(),
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/utils/i18n', () => ({
  t: vi.fn((_key: string, opts?: { defaultValue?: string } & Record<string, unknown>) =>
    (opts?.defaultValue ?? _key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(opts?.[name] ?? '')),
  ),
}));

import {
  selectionToChat,
  notifyAddedToChat,
  buildSelectionDisplayName,
  serializeSelectionRefData,
  MAX_SELECTION_TEXT_CHARS,
  type SelectionRefData,
} from '../selectionRef';
import { selectionDefinition, SELECTION_TYPE_ID } from '../definitions/selection';
import { selectionLinksForNote } from '../messageSelections';
import { sendImageToChat } from '../imageToChat';
import { takeChatInputFiles } from '../chatInputInbox';
import { parseSemanticAnchor, serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { ensureActiveChatSession } from '@/features/chat/pages/ensureActiveChatSession';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { resourceStoreApi } from '@/features/chat/resources';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useViewStore } from '@/stores/viewStore';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { useWindowStore } from '@/features/workbench/core/windowStore';
import { useChatPreviewOrigins } from '@/shared/selection/chatPreviewOrigin';
import { addTypedEventListener } from '@/events';
import { markChatPageReady, requestChatSessionNavigation, resetChatNavigationHandshakeForTest } from '../../navigation/pendingChatNavigation';

const mockEnsure = vi.mocked(ensureActiveChatSession);
const mockHas = vi.mocked(sessionManager.has);
const mockGet = vi.mocked(sessionManager.get);
const mockCreateOrReuse = vi.mocked(resourceStoreApi.createOrReuse);

it('opens a cited selection on readiness without delayed jumps after a manual switch', () => {
  resetChatNavigationHandshakeForTest();
  vi.useFakeTimers();
  const previous = useViewStore.getState().currentView;
  const navigate = vi.fn();
  const off = addTypedEventListener('navigate-to-session', navigate);
  try {
    useViewStore.getState().setCurrentView('learning-hub');
    notifyAddedToChat('sess_selection', '第 47 页');
    const [,,, options] = vi.mocked(showGlobalNotification).mock.calls.at(-1)!;
    options!.action!.onClick();
    expect(navigate).toHaveBeenCalledTimes(1);
    const release = markChatPageReady();
    expect(navigate).toHaveBeenCalledTimes(2);
    requestChatSessionNavigation('sess_user_choice');
    vi.advanceTimersByTime(2000);
    expect(navigate).toHaveBeenCalledTimes(3);
    expect(navigate.mock.calls.at(-1)?.[0]).toMatchObject({ sessionId: 'sess_user_choice' });
    release();
  } finally {
    off();
    useViewStore.getState().setCurrentView(previous);
    vi.useRealTimers();
    resetChatNavigationHandshakeForTest();
  }
});

describe('buildSelectionDisplayName', () => {
  it('preserves addresses in a multi-range table excerpt', () => {
    expect(buildSelectionDisplayName({
      kind: 'document', title: 'ferry.csv', locator: 'cells:A2:B2,A4:B5',
    })).toBe('ferry.csv A2:B2,A4:B5');
  });

  it('拼接 title 与 locator', () => {
    expect(buildSelectionDisplayName({
      kind: 'pdf', sourceId: 'tb_1', locator: 'page:47', title: '机器学习系统',
    })).toBe('机器学习系统 第 47 页');
  });

  it('未知定位符（导图节点 id 等）不进显示名', () => {
    expect(buildSelectionDisplayName({
      kind: 'pdf', sourceId: 'tb_1', locator: 'node_ab12', title: '导图',
    })).toBe('导图');
    expect(buildSelectionDisplayName({
      kind: 'pdf', sourceId: 'f', locator: 'slide:3', title: '课件.pptx',
    })).toBe('课件.pptx 第 3 张幻灯片');
  });

  it('无 title/locator 时回退默认名', () => {
    expect(buildSelectionDisplayName({ kind: 'message', messageId: 'm1' })).toBe('选区引用');
  });
});

describe('serializeSelectionRefData', () => {
  it('序列化为 JSON 字符串', () => {
    const data: SelectionRefData = { text: 'hello', source: { kind: 'note', sourceId: 'note_1' } };
    expect(JSON.parse(serializeSelectionRefData(data))).toEqual(data);
  });

  it('超长文本截断到上限并附加标记', () => {
    const data: SelectionRefData = {
      text: 'x'.repeat(MAX_SELECTION_TEXT_CHARS + 100),
      source: { kind: 'pdf', sourceId: 'tb_1' },
    };
    const parsed = JSON.parse(serializeSelectionRefData(data)) as SelectionRefData;
    expect(parsed.text.length).toBe(MAX_SELECTION_TEXT_CHARS + 2); // 截断 + '\n…'
    expect(parsed.text.endsWith('…')).toBe(true);
  });
});

describe('selectionDefinition.formatToBlocks', () => {
  it('输出 <selection> 标签块（含 source / source-id / locator）', () => {
    const data: SelectionRefData = {
      text: '选中文本',
      source: { kind: 'pdf', sourceId: 'tb_1', locator: 'page:47', title: '教材' },
    };
    const blocks = selectionDefinition.formatToBlocks(
      { data: serializeSelectionRefData(data), sourceId: 'tb_1' } as never,
    );
    expect(blocks).toHaveLength(1);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('<selection');
    expect(text).toContain('source="教材 page:47"');
    expect(text).toContain('source-id="tb_1"');
    expect(text).toContain('locator="page:47"');
    // PDF 选区给出可点回原页的引用标记，模型不必套用 [知识库-N]
    expect(text).toContain('cite="[PDF@tb_1:47]"');
    expect(text).toContain('选中文本');
    expect(text).toContain('</selection>');
  });

  it('data 非法时回退为空文本块而不抛错', () => {
    const blocks = selectionDefinition.formatToBlocks(
      { data: '{broken json' } as never,
    );
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as { text: string }).text).toContain('</selection>');
  });
});

describe('selectionToChat', () => {
  const addContextRef = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnsure.mockResolvedValue('sess_1');
    mockHas.mockReturnValue(true);
    mockGet.mockReturnValue({ getState: () => ({ addContextRef }) } as never);
    mockCreateOrReuse.mockResolvedValue({ resourceId: 'res_1', hash: 'h1', isNew: true } as never);
  });

  it('空文本直接失败', async () => {
    const result = await selectionToChat({ text: '  ', source: { kind: 'note' } });
    expect(result.success).toBe(false);
    expect(mockCreateOrReuse).not.toHaveBeenCalled();
  });

  it('appends an explicit prompt to the existing draft of the selected reader without changing sessions', async () => {
    const setInputValue = vi.fn();
    const state = { inputValue: 'already typed', setInputValue, addContextRef };
    mockGet.mockReturnValue({ getState: () => state } as never);
    await selectionToChat({
      text: '48', source: { kind: 'document', locator: 'cells:C6' }, draftText: 'Explain',
    });
    expect(mockEnsure).toHaveBeenCalledWith({ deferActivation: true });
    expect(setInputValue).toHaveBeenCalledWith('already typed\n\nExplain');
    const file = new File(['image'], 'excerpt.png', { type: 'image/png' });
    await sendImageToChat(file, 'p. 2', 'second', 'Check the chart');
    expect(mockEnsure).toHaveBeenCalledTimes(1);
    expect(takeChatInputFiles('second')).toEqual([file]);
    expect(setInputValue).toHaveBeenLastCalledWith('already typed\n\nCheck the chart');
  });

  it('returns to the original message window after focus moves during storage or before clicking the toast', async () => {
    const focusStack = useWindowStore.getState().focusStack;
    const previousOrigins = useChatPreviewOrigins.getState();
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(true);
    const launch = vi.spyOn(workbenchBus, 'launch').mockReturnValue(null);
    const original = vi.fn();
    const other = vi.fn();
    try {
      useChatPreviewOrigins.setState({
        first: { resourceId: 'doc', windowId: 'chat-1', sessionId: 'session', returnToChat: original },
        second: { resourceId: 'doc', windowId: 'chat-2', sessionId: 'session', returnToChat: other },
      });
      useWindowStore.setState({ focusStack: ['first'] });
      const pending = selectionToChat({
        text: 'quote', source: { kind: 'pdf', sourceId: 'doc' }, targetSessionId: 'session',
      });
      useWindowStore.setState({ focusStack: ['second'] });
      await pending;
      const options = vi.mocked(showGlobalNotification).mock.calls.at(-1)![3];
      expect(vi.mocked(showGlobalNotification).mock.calls.at(-1)?.slice(0, 3))
        .toEqual(['success', '已引用到对话', undefined]);
      options!.action!.onClick();
      expect(original).toHaveBeenCalledOnce();
      expect(other).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    } finally {
      enabled.mockRestore();
      launch.mockRestore();
      useWindowStore.setState({ focusStack });
      useChatPreviewOrigins.setState(previousOrigins, true);
    }
  });

  it('links only explicitly selected PDF pages and never highlights page headings as a quote', async () => {
    const source = {
      kind: 'pdf' as const, sourceId: 'file_pdf', title: 'Report', pagesContext: true,
      locator: 'page:2,4-5', pages: [2, 4, 5],
    };
    const snapshot = serializeSelectionRefData({ source, text: '### [PDF@file_pdf:2]\n### [PDF@file_pdf:4]' });
    const [block] = selectionDefinition.formatToBlocks({ data: snapshot } as never);
    expect(block).toMatchObject({ text: expect.stringContaining('[PDF@file_pdf:4]') });
    expect(block).not.toMatchObject({ text: expect.stringContaining('cite="[PDF@file_pdf:2]"') });
    vi.mocked(resourceStoreApi.get).mockResolvedValueOnce({ type: 'retrieval', hash: 'h', data: snapshot } as never);
    const links = await selectionLinksForNote([{ typeId: 'selection', resourceId: 'res', hash: 'h' }]);
    expect(buildSelectionDisplayName(source)).toBe('Report 第 2,4-5 页');
    expect(links.map(link => parseSemanticAnchor(link.slice(link.indexOf('ds-anchor:'), -1))))
      .toEqual([2, 4, 5].map(page => ({ kind: 'pdf', resourceId: 'file_pdf', page })));
  });

  it('keeps distinct same-page selections in a note without attaching stale or redirected links', async () => {
    const make = (x: number, sourceId = 'file_pdf') => {
      const anchorUri = serializeSemanticAnchor({
        kind: 'pdf', resourceId: sourceId, page: 2, quote: 'a(x)', rect: { x, y: 0.2, w: 0.12, h: 0.1 },
      });
      const source = { kind: 'pdf' as const, title: 'study.pdf', sourceId: 'file_pdf', locator: 'page:2', anchorUri };
      return serializeSelectionRefData({ text: 'a(x)', source });
    };
    const items = [make(0.1), make(0.5), make(0.7, 'file_other'), make(0.3)];
    const refs = items.map((_, index) => ({
      typeId: 'selection', hash: 'original', resourceId: String(index), displayName: 'Chapter [2]',
    }));
    vi.mocked(resourceStoreApi.get).mockImplementation(async id => ({
      type: 'retrieval', hash: id === '3' ? 'changed' : 'original', data: items[Number(id)],
    }) as never);
    const links = await selectionLinksForNote([...refs, refs[0]]);
    expect(links).toHaveLength(2);
    expect(links.map(link => parseSemanticAnchor(link.slice(link.indexOf('ds-anchor:'), -1))))
      .toEqual([0.1, 0.5].map(x => expect.objectContaining({ rect: { x, y: 0.2, w: 0.12, h: 0.1 } })));
    expect(links[1]).toContain('quote=a%28x%29');
    expect(links[1]).toContain('Chapter \\[2\\]');
  });

  it('keeps a message selection in the session shown by its own window', async () => {
    const result = await selectionToChat({
      text: '分屏会话的引用',
      source: { kind: 'message', messageId: 'msg_2' },
      targetSessionId: 'sess_secondary',
    });
    expect(result.success).toBe(true);
    expect(mockEnsure).not.toHaveBeenCalled();
    expect(mockGet).toHaveBeenCalledWith('sess_secondary');
    expect(addContextRef).toHaveBeenCalledTimes(1);
  });

  it('does not attach a late reference to a disposed message store or redirect it to another session', async () => {
    mockCreateOrReuse.mockImplementationOnce(async () => {
      mockHas.mockReturnValue(false);
      return { resourceId: 'res_late', hash: 'h1', isNew: true } as never;
    });
    const result = await selectionToChat({
      text: '正在关闭',
      source: { kind: 'message', messageId: 'msg_2' },
      targetSessionId: 'sess_secondary',
    });
    expect(result.success).toBe(false);
    expect(addContextRef).not.toHaveBeenCalled();
    expect(mockEnsure).not.toHaveBeenCalled();
  });

  it('无会话时失败且不创建资源', async () => {
    mockEnsure.mockResolvedValue(null);
    const result = await selectionToChat({ text: 'abc', source: { kind: 'note' } });
    expect(result.success).toBe(false);
    expect(mockCreateOrReuse).not.toHaveBeenCalled();
  });

  it('成功路径：retrieval 快照 + selection typeId 的 contextRef 入 pending', async () => {
    const result = await selectionToChat({
      text: '关键段落',
      source: { kind: 'pdf', sourceId: 'tb_1', locator: 'page:47', title: '教材' },
    });
    expect(result.success).toBe(true);

    expect(mockCreateOrReuse).toHaveBeenCalledWith(expect.objectContaining({
      type: 'retrieval',
      sourceId: 'tb_1',
    }));
    const storedData = JSON.parse(mockCreateOrReuse.mock.calls[0][0].data as string) as SelectionRefData;
    expect(storedData.source.locator).toBe('page:47');

    expect(addContextRef).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: 'res_1',
      hash: 'h1',
      typeId: SELECTION_TYPE_ID,
      displayName: '教材 第 47 页',
    }));
  });

  it('createOrReuse 失败时返回错误', async () => {
    mockCreateOrReuse.mockRejectedValue(new Error('db down'));
    const result = await selectionToChat({ text: 'abc', source: { kind: 'note', sourceId: 'note_1' } });
    expect(result.success).toBe(false);
    expect(result.error).toContain('db down');
    expect(addContextRef).not.toHaveBeenCalled();
  });
});
