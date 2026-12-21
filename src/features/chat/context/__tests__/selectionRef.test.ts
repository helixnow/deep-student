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
import { ensureActiveChatSession } from '@/features/chat/pages/ensureActiveChatSession';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { resourceStoreApi } from '@/features/chat/resources';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useViewStore } from '@/stores/viewStore';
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
