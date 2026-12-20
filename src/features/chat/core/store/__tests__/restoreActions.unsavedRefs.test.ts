/**
 * restoreFromBackend：加载完成前已加进内存、尚未保存的引用不被后端快照冲掉。
 *
 * 场景：工作台里对话窗口未打开时从 PDF 划词「添加到聊天」——引用先进草稿 store，
 * 窗口随后打开才真正从后端恢复；此前整体替换 pendingContextRefs，提示「已引用到对话」
 * 却在输入框里找不到。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadSessionResponseType } from '../../types';
import type { ChatStoreState, GetState, SetState } from '../types';
import { createRestoreActions } from '../restoreActions';

const existsMock = vi.fn<(resourceId: string) => Promise<boolean>>();
const getResource = vi.fn();
const fetchProcessing = vi.fn();

vi.mock('../../../components/input-bar/libraryAttachmentProcessing', () => ({
  fetchLibraryAttachmentProcessing: (attachment: unknown) => fetchProcessing(attachment),
}));

vi.mock('../../../resources', () => ({
  resourceStoreApi: {
    exists: (resourceId: string) => existsMock(resourceId),
    get: (resourceId: string) => getResource(resourceId),
    createOrReuse: vi.fn(),
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

const VALID_HASH = 'b'.repeat(64);

function ref(resourceId: string) {
  return { resourceId, hash: VALID_HASH, typeId: 'file' };
}

function buildResponse(refs: Array<{ resourceId: string }>): LoadSessionResponseType {
  return {
    session: {
      id: 'sess_parallel',
      mode: 'chat',
      persistStatus: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    messages: [],
    blocks: [],
    state: {
      pendingContextRefsJson: JSON.stringify(refs),
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  } as LoadSessionResponseType;
}

function createHarness(live: Partial<ChatStoreState> = {}) {
  let state = {
    sessionId: null,
    isDataLoaded: false,
    messageMap: new Map(),
    messageOrder: [],
    blocks: new Map(),
    attachments: [],
    pendingContextRefs: [],
    groupId: null,
    sessionStatus: 'idle',
    currentStreamingMessageId: null,
    activeBlockIds: new Set(),
    streamingVariantIds: new Set(),
    pendingBlockingInteraction: null,
    setPendingApproval: () => {},
    repairSkillState: vi.fn(),
    ...live,
  } as unknown as ChatStoreState;

  const set: SetState = (partial) => {
    const patch = typeof partial === 'function' ? partial(state) : partial;
    state = { ...state, ...patch } as ChatStoreState;
  };
  const actions = createRestoreActions(set, () => state as ReturnType<GetState>);
  return { actions, getState: () => state, set };
}

/** 冲刷微任务与 setTimeout(0) 级别的宏任务 */
async function flushAsync(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(() => {
  existsMock.mockReset();
  existsMock.mockResolvedValue(true);
  getResource.mockReset().mockResolvedValue({
    sourceId: 'att_saved', metadata: { mimeType: 'text/plain', size: 17 },
  });
  fetchProcessing.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('restoreFromBackend — 保留加载前加入的未保存引用', () => {
  it('恢复待发文件，不合并同名文件，不把固定、自动或选区引用变成附件', async () => {
    const { actions, getState } = createHarness();
    const a = { ...ref('res_aaaaa00001'), displayName: 'same.txt' };
    const b = { ...ref('res_bbbbb00002'), displayName: 'same.txt' };
    actions.restoreFromBackend(buildResponse([
      a, b, { ...a, resourceId: 'res_ccccc00003', isSticky: true },
      { ...b, resourceId: 'res_ddddd00004', autoLoaded: true },
      { ...a, resourceId: 'res_eeeee00005', typeId: 'selection' },
    ]));
    expect(getState().attachments.map((a) => a.resourceId)).toEqual([a.resourceId, b.resourceId]);
    await vi.waitFor(() => expect(getState().attachments[0]).toMatchObject({
      status: 'ready', sourceId: 'att_saved', size: 17, mimeType: 'text/plain',
    }));
    expect(getState().pendingContextRefs).toHaveLength(5);
    expect(getResource).toHaveBeenCalledTimes(2);
  });

  it('不覆盖真实上传项，PDF 沿用原注入模式和资源库进度', async () => {
    const live = {
      id: 'active-1', resourceId: 'res_aaaaa00001', name: 'live.txt', status: 'ready' as const,
      type: 'document' as const, mimeType: 'text/plain', size: 345,
    };
    const { actions, getState } = createHarness({ sessionId: 'sess_parallel', attachments: [live] });
    const pdf = { ...ref('res_bbbbb00002'), displayName: 'course.pdf', injectModes: { pdf: ['text'] } };
    const progress = { stage: 'completed', percent: 100, readyModes: ['text'], mediaType: 'pdf' };
    getResource.mockResolvedValue({ sourceId: 'file_pdf', metadata: { mimeType: 'application/pdf' } });
    fetchProcessing.mockResolvedValue({ status: 'ready', processingStatus: progress });
    actions.restoreFromBackend(buildResponse([{ ...ref(live.resourceId), displayName: live.name }, pdf]));
    await vi.waitFor(() => expect(getState().attachments[1]?.processingStatus).toEqual(progress));
    expect(getState().attachments[0]).toBe(live);
    expect(getState().attachments).toHaveLength(2);
    expect(getState().attachments[1].injectModes).toEqual(pdf.injectModes);
    expect(getResource).toHaveBeenCalledTimes(1);
  });

  it('异步补全期间移除的文件不复活，确认缺失的资源同时移除引用与附件', async () => {
    let release!: (value: unknown) => void;
    getResource.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValueOnce(null);
    const { actions, getState, set } = createHarness();
    actions.restoreFromBackend(buildResponse([
      { ...ref('res_aaaaa00001'), displayName: 'a.txt' },
      { ...ref('res_bbbbb00002'), displayName: 'missing.txt' },
    ]));
    await vi.waitFor(() => expect(getResource).toHaveBeenCalledTimes(2));
    set({ attachments: getState().attachments.slice(1), pendingContextRefs: getState().pendingContextRefs.slice(1) });
    release({ sourceId: 'att_delayed' });
    await vi.waitFor(() => expect(getState().pendingContextRefs).toHaveLength(0));
    expect(getState().attachments).toHaveLength(0);
  });

  it('已加载会话清空附件后，旧服务器快照不能重新挂上已移除文件', () => {
    const { actions, getState } = createHarness({
      sessionId: 'sess_parallel', isDataLoaded: true, pendingContextRefsDirty: true,
    });
    actions.restoreFromBackend(buildResponse([{ ...ref('res_aaaaa00001'), displayName: 'removed.txt' }]));
    expect(getState().pendingContextRefs).toEqual([]);
    expect(getState().attachments).toEqual([]);
    expect(getState().pendingContextRefsDirty).toBe(true);
  });

  it('与快照按 resourceId 合并，并保持 dirty 让其落盘', async () => {
    const { actions, getState } = createHarness({
      sessionId: 'sess_parallel',
      pendingContextRefs: [ref('res_live000001'), ref('res_both000001')],
      pendingContextRefsDirty: true,
    } as Partial<ChatStoreState>);
    actions.restoreFromBackend(buildResponse([ref('res_saved00001'), ref('res_both000001')]));

    await vi.waitFor(() => {
      expect(getState().isDataLoaded).toBe(true);
    });
    await flushAsync();

    expect(getState().pendingContextRefs.map((r) => r.resourceId)).toEqual([
      'res_saved00001',
      'res_both000001',
      'res_live000001',
    ]);
    expect(getState().pendingContextRefsDirty).toBe(true);
  });

  it('没有未保存改动（非 dirty）或属于别的会话时，以快照为准', async () => {
    const clean = createHarness({
      sessionId: 'sess_parallel',
      pendingContextRefs: [ref('res_stale00001')],
      pendingContextRefsDirty: false,
    } as Partial<ChatStoreState>);
    clean.actions.restoreFromBackend(buildResponse([ref('res_saved00001')]));
    await vi.waitFor(() => expect(clean.getState().isDataLoaded).toBe(true));
    await flushAsync();
    expect(clean.getState().pendingContextRefs.map((r) => r.resourceId)).toEqual(['res_saved00001']);
    expect(clean.getState().pendingContextRefsDirty).toBe(false);

    const other = createHarness({
      sessionId: 'sess_other',
      pendingContextRefs: [ref('res_other0001')],
      pendingContextRefsDirty: true,
    } as Partial<ChatStoreState>);
    other.actions.restoreFromBackend(buildResponse([ref('res_saved00001')]));
    await vi.waitFor(() => expect(other.getState().isDataLoaded).toBe(true));
    await flushAsync();
    expect(other.getState().pendingContextRefs.map((r) => r.resourceId)).toEqual(['res_saved00001']);
  });

  it('保留加载前已写入内存的预填输入框内容（如桌面模式作文批改「追问 AI」冷开对话窗）', async () => {
    const prefilled = '请帮我深入讲解这处作文批注：原文 have → 建议 has';
    const { actions, getState } = createHarness({
      sessionId: 'sess_parallel',
      inputValue: prefilled,
      inputValueDirty: true,
    } as Partial<ChatStoreState>);
    actions.restoreFromBackend(buildResponse([]), {
      messageMap: new Map(),
      blocks: new Map(),
      inputValue: prefilled,
      messageIds: new Set(),
      blockIds: new Set(),
      sessionStatus: 'idle',
      currentStreamingMessageId: null,
    });

    await vi.waitFor(() => expect(getState().isDataLoaded).toBe(true));
    await flushAsync();
    expect(getState().inputValue).toBe(prefilled);
    expect(getState().inputValueDirty).toBe(true);
  });
});
