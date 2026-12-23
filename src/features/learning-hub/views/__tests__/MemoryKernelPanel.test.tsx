import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryKernelPanel } from '../MemoryKernelPanel';
import { MemoryView } from '../MemoryView';
import * as platform from '@/utils/platform';
import * as memoryApi from '@/api/memoryApi';
import * as domain from '../memoryDomainRefresh';
import * as core from '@tauri-apps/api/core';

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

const mockView: memoryApi.MemoryInspectionView = {
  providerId: 'dstu.memory.local',
  privacyMode: false,
  hardRules: {
    version: 1,
    updated_at: '2026-11-23T12:00:00Z',
    rules: [
      {
        id: 'rule_1',
        instruction: '每次回答结尾附 1 道变式自测题',
        scope: 'global',
        origin: 'user_explicit',
        pinned: true,
        createdAt: '2026-11-23T12:00:00Z',
        updatedAt: '2026-11-23T12:00:00Z',
      },
    ],
  },
  learnerProfile: {
    version: 2,
    updated_at: '2026-11-23T12:00:00Z',
    weak_points: [
      {
        subject: '线性代数',
        knowledge_point: '特征值分解',
        error_pattern: '特征向量方向常算反',
        evidence_count: 3,
      },
    ],
    preferences: { others: [] },
    goals: [{ goal: '考研数学一 130+', deadline: '2026-12-20' }],
    recent_status: '刷真题冲刺期',
  },
  profileHistory: [
    {
      version: 2,
      updated_at: '2026-11-23T12:00:00Z',
      weak_points: [],
      preferences: { others: [] },
      goals: [],
    },
    {
      version: 1,
      updated_at: '2026-11-22T12:00:00Z',
      weak_points: [],
      preferences: { others: [] },
      goals: [],
    },
  ],
  renderedKernelPreview: '<memory_kernel>\n## 互动硬性规则\n- [必遵] 每次回答结尾附 1 道变式自测题\n</memory_kernel>',
  budgets: {
    rulesChars: 42,
    rulesMaxChars: 1500,
    profileChars: 120,
    profileMaxChars: 2500,
  },
};

describe('MemoryKernelPanel & MemoryView toolbar', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders learner-friendly preferences, weak areas, goals, and snapshot preview without budget bars or engineering jargon', async () => {
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue(mockView);
    const mutateSpy = vi.spyOn(memoryApi, 'mutateMemoryKernel').mockResolvedValue(mockView);

    const { container } = render(<MemoryKernelPanel />);

    expect(await screen.findByText('每次回答结尾附 1 道变式自测题')).toBeTruthy();
    expect(screen.getByText('学习偏好与目标')).toBeTruthy();
    expect(screen.getByText('回答偏好与常驻要求')).toBeTruthy();
    expect(screen.getByText(/新对话按适用范围带入偏好/)).toBeTruthy();
    expect(screen.getByText('特征值分解')).toBeTruthy();
    expect(screen.getByText('线性代数')).toBeTruthy();
    expect(screen.getByText('考研数学一 130+')).toBeTruthy();

    // Removed jarring budget progress bars & prompt-engineering jargon
    expect(screen.queryByText('42/1500')).toBeNull();
    expect(screen.queryByText('120/2500')).toBeNull();
    expect(screen.queryByText(/100% 强制遵循/)).toBeNull();
    expect(screen.queryByText(/长期记忆内核/)).toBeNull();
    expect(screen.queryByText(/<memory_kernel>/)).toBeNull();

    // Open expandable injected content preview; raw <memory_kernel> inside <pre> remains untouched
    fireEvent.click(screen.getByText('预览注入内容'));
    expect(screen.getByText('新对话首轮预览 · 全局通用')).toBeTruthy();
    expect(screen.getByText(/设为常驻也不会扩大适用范围/)).toBeTruthy();
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toContain('<memory_kernel>');
    expect(pre?.textContent).toContain('每次回答结尾附 1 道变式自测题');

    // Add a new preference rule
    const input = screen.getByPlaceholderText(/新增回答偏好/);
    fireEvent.change(input, { target: { value: '先提示思路，不直接给答案' } });
    fireEvent.click(screen.getByText('添加规则'));

    await waitFor(() => {
      expect(mutateSpy).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'upsert_rule',
        input: expect.objectContaining({ instruction: '先提示思路，不直接给答案', scope: 'global', pinned: true }),
      }));
    });
  });

  it('formats mastery evidence and resolves recent question titles when expanded', async () => {
    const invoke = vi.spyOn(core, 'invoke').mockImplementation(async (command, args) => {
      if (command === 'qbank_get_question' && (args as { questionId: string }).questionId === 'q_1') {
        return { content: '求矩阵的特征值' };
      }
      return null;
    });
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue({
      ...mockView,
      learnerProfile: { ...mockView.learnerProfile, weak_points: [{
        ...mockView.learnerProfile.weak_points[0], source: 'mastery',
        error_pattern: '[mastery] score=0.42 total=4 wrongs=3; concept=特征值分解; recent wrongs: q_1@2026-12-05, q_old@2026-12-03',
      }] },
    });
    render(<MemoryKernelPanel />);
    const details = await screen.findByRole('button', { name: '最近错题' });
    expect(screen.getByText('掌握度 42% · 作答 4 次，答错 3 次')).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith('qbank_get_question', expect.anything());
    fireEvent.click(details);
    expect(await screen.findByText('求矩阵的特征值')).toBeTruthy();
    expect(screen.getByText('暂时无法查看原题')).toBeTruthy();
    expect(screen.queryByText(/\[mastery\]|q_old/)).toBeNull();
    expect(details).toHaveAttribute('aria-expanded', 'true');
  });

  it('defaults to a single-line collapsed summary strip when no custom rules or study goals exist, and expands on click', async () => {
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue({
      ...mockView,
      hardRules: { ...mockView.hardRules, rules: [] },
      learnerProfile: { ...mockView.learnerProfile, goals: [], weak_points: [] },
      profileHistory: [],
    });

    render(<MemoryKernelPanel />);

    expect(await screen.findByText(/设置回答方式、当前目标与薄弱环节/)).toBeTruthy();
    expect(screen.queryByPlaceholderText(/新增回答偏好/)).toBeNull();

    fireEvent.click(screen.getByTestId('memory-kernel-expand-add'));
    expect(await screen.findByPlaceholderText(/新增回答偏好/)).toBeTruthy();
  });

  it('always displays 历史 (0) in disabled state with explanatory tooltip when profileHistory is empty', async () => {
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue({
      ...mockView,
      profileHistory: [],
    });

    render(<MemoryKernelPanel />);

    const historyButton = await screen.findByRole('button', { name: /历史 \(0\)/ });
    expect(historyButton).toBeTruthy();
    expect((historyButton as HTMLButtonElement).disabled).toBe(true);
    expect(historyButton.getAttribute('title')).toBe('每次画像变化会自动保留最近 10 个版本，支持一键回滚');
  });

  it('shows a 5-second undo banner on rule delete and restores the rule when 撤销 is clicked', async () => {
    const viewWithoutRule: memoryApi.MemoryInspectionView = {
      ...mockView,
      hardRules: {
        ...mockView.hardRules,
        rules: [],
      },
    };
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue(mockView);
    const mutateSpy = vi
      .spyOn(memoryApi, 'mutateMemoryKernel')
      .mockResolvedValueOnce(viewWithoutRule)
      .mockResolvedValueOnce(mockView);
    const invalidateSpy = vi.spyOn(memoryApi, 'invalidateMemoryKernelAttributionCache');

    render(<MemoryKernelPanel />);

    expect(await screen.findByText('每次回答结尾附 1 道变式自测题')).toBeTruthy();

    fireEvent.click(screen.getByTitle('删除规则'));

    await waitFor(() => {
      expect(mutateSpy).toHaveBeenCalledWith({
        kind: 'remove_rule',
        idOrInstruction: 'rule_1',
      });
    });

    expect(await screen.findByText('已删除规则「每次回答结尾附 1 道变式自测题」')).toBeTruthy();
    const undoButton = screen.getByTestId('memory-kernel-undo-rule');
    expect(undoButton.textContent).toContain('撤销');

    fireEvent.click(undoButton);

    await waitFor(() => {
      expect(mutateSpy).toHaveBeenCalledWith({
        kind: 'upsert_rule',
        input: {
          instruction: '每次回答结尾附 1 道变式自测题',
          scope: 'global',
          origin: 'user_explicit',
          pinned: true,
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('memory-kernel-undo-rule')).toBeNull();
    });
    expect(screen.getByText('每次回答结尾附 1 道变式自测题')).toBeTruthy();
    expect(invalidateSpy).toHaveBeenCalledWith(viewWithoutRule);
    expect(invalidateSpy).toHaveBeenCalledWith(mockView);
  });

  it('auto-dismisses the rule undo banner after 5 seconds', async () => {
    const viewWithoutRule: memoryApi.MemoryInspectionView = {
      ...mockView,
      hardRules: {
        ...mockView.hardRules,
        rules: [],
      },
    };
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue(mockView);
    vi.spyOn(memoryApi, 'mutateMemoryKernel').mockResolvedValue(viewWithoutRule);

    render(<MemoryKernelPanel />);
    expect(await screen.findByText('每次回答结尾附 1 道变式自测题')).toBeTruthy();

    vi.useFakeTimers();
    fireEvent.click(screen.getByTitle('删除规则'));

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('memory-kernel-undo-rule')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByTestId('memory-kernel-undo-rule')).toBeNull();
  });

  it('excludes reserved paths and hidden descendants in search as well as in the list', async () => {
    vi.spyOn(memoryApi, 'getMemoryConfig').mockResolvedValue({
      memoryRootFolderId: 'folder-mem-1', memoryRootFolderTitle: '记忆',
      autoExtractFrequency: 'balanced', autoCreateSubfolders: false, defaultCategory: '', privacyMode: false,
    });
    vi.spyOn(memoryApi, 'listMemory').mockResolvedValue([]);
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue(mockView);
    vi.spyOn(memoryApi, 'searchMemory').mockResolvedValue(
      ['课程', '__system__', '课程/__system__', '__system__/内部'].map((folderPath, index) => ({
        noteId: String(index), noteTitle: '笔记标题' + index, folderPath, chunkText: '摘要' + index, score: 1,
      })),
    );
    render(<MemoryView />);
    const input = await screen.findByRole('searchbox');
    fireEvent.change(input, { target: { value: '笔记' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText('笔记标题0');
    expect(screen.queryByText(/笔记标题[123]|摘要[123]/)).not.toBeInTheDocument();
  });

  it('binds results to the submitted query and drops late responses after cancellation', async () => {
    vi.spyOn(memoryApi, 'getMemoryConfig').mockResolvedValue({
      memoryRootFolderId: 'folder-mem-1', memoryRootFolderTitle: '记忆',
      autoExtractFrequency: 'balanced', autoCreateSubfolders: false, defaultCategory: '', privacyMode: false,
    });
    vi.spyOn(memoryApi, 'listMemory').mockResolvedValue([]);
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue(mockView);
    const first = [{ noteId: 'a', noteTitle: '甲资料', folderPath: '', chunkText: '结果', score: 1 }];
    let finish!: (value: typeof first) => void;
    const search = vi.spyOn(memoryApi, 'searchMemory')
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce([]);
    render(<MemoryView />);
    const input = await screen.findByRole('searchbox');
    const enter = (text: string) => {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: 'Enter' });
    };
    enter('甲');
    const summary = await screen.findByTestId('memory-search-summary');
    fireEvent.change(input, { target: { value: '乙' } });
    expect(summary).toHaveTextContent('甲');
    expect(summary).not.toHaveTextContent('乙');
    enter('乙');
    fireEvent.keyDown(input, { key: 'Escape' });
    await act(async () => finish(first));
    expect(input).toHaveValue('');
    expect(screen.queryByTestId('memory-search-summary')).toBeNull();
    enter('丙');
    const retry = await screen.findByRole('button', { name: '重试' });
    fireEvent.change(input, { target: { value: '丁' } });
    fireEvent.click(retry);
    expect(search).toHaveBeenLastCalledWith('丙', 20);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
  });

  it.each([
    { first: true, last: true },
    { first: false, last: true },
    { first: false, last: false },
  ])('advances by raw rows across hidden memory folders %o', async ({ first, last }) => {
    vi.spyOn(memoryApi, 'getMemoryConfig').mockResolvedValue({
      memoryRootFolderId: 'mem', memoryRootFolderTitle: '记忆',
      autoExtractFrequency: 'balanced', autoCreateSubfolders: false, defaultCategory: '', privacyMode: false,
    });
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue(mockView);
    const rows: memoryApi.MemoryListItem[] = Array.from({ length: 204 }, (_, i) => ({
      id: `note_${i}`, title: `标题${i}`, updatedAt: '2026-01-01', hits: 0, isImportant: false, isStale: false,
      memoryType: 'fact', memoryPurpose: 'memorized',
      folderPath: (first && i === 0) || (last && i === 203) ? '课程'
        : i < 102 ? '__system__' : i < 151 ? '__system__/内部' : '课程/__system__',
    }));
    const list = vi.spyOn(memoryApi, 'listMemory')
      .mockImplementation(async (_, limit = 100, offset = 0) => rows.slice(offset, offset + limit));
    render(<MemoryView />);
    if (first) {
      fireEvent.click(await screen.findByRole('button', { name: '加载更多' }));
      expect(screen.getAllByText('标题0')).toHaveLength(1);
    }
    expect(await screen.findByText(last ? '标题203' : '暂无记忆')).toBeInTheDocument();
    expect(list.mock.calls.map((args) => args[2])).toEqual([0, 100, 200]);
    expect(screen.queryAllByText(/^标题\d+$/)).toHaveLength(Number(first) + Number(last));
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
  });

  it('keeps a pending search on same-root refresh and discards it after switching roots', async () => {
    let root = 'A';
    vi.spyOn(memoryApi, 'getMemoryConfig').mockImplementation(async () => ({
      memoryRootFolderId: root, memoryRootFolderTitle: root,
      autoExtractFrequency: 'balanced', autoCreateSubfolders: false, defaultCategory: '', privacyMode: false,
    }));
    vi.spyOn(memoryApi, 'listMemory').mockResolvedValue([]);
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue(mockView);
    const results = [{ noteId: 'a', noteTitle: '目录甲资料', folderPath: '', chunkText: '结果', score: 1 }];
    let finish!: (value: typeof results) => void;
    vi.spyOn(memoryApi, 'searchMemory').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<MemoryView />);
    const input = await screen.findByRole('searchbox');
    fireEvent.change(input, { target: { value: '甲' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const refresh = () => act(async () => { window.dispatchEvent(new Event('memory-config-changed')); });
    await refresh();
    expect(input).toHaveValue('甲');
    root = 'B';
    await refresh();
    await act(async () => finish(results));
    expect(input).toHaveValue('');
    expect(screen.queryByText('目录甲资料')).toBeNull();
    expect(screen.queryByTestId('memory-search-summary')).toBeNull();
  });

  it('touch: memory rows keep the confirmed delete action in expanded details only', async () => {
    vi.spyOn(platform, 'isMobilePlatform').mockReturnValue(true);
    vi.spyOn(memoryApi, 'getMemoryConfig').mockResolvedValue({
      memoryRootFolderId: 'mem', memoryRootFolderTitle: '记忆',
      autoExtractFrequency: 'balanced', autoCreateSubfolders: false, defaultCategory: '', privacyMode: false,
    });
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue(mockView);
    const record = { title: '复习计划', updatedAt: '2026-01-01', folderPath: '课程' };
    vi.spyOn(memoryApi, 'listMemory').mockResolvedValue([{
      ...record, id: 'note_1', hits: 0, isImportant: false, isStale: false,
      memoryType: 'fact', memoryPurpose: 'memorized',
    }]);
    vi.spyOn(memoryApi, 'readMemory').mockResolvedValue({ ...record, noteId: 'note_1', content: '复习特征值分解' });
    render(<MemoryView />);
    const title = await screen.findByText('复习计划');
    expect(screen.queryByRole('button', { name: '删除' })).toBeNull();
    fireEvent.click(title);
    fireEvent.click(await screen.findByRole('button', { name: '删除' }));
    expect(screen.getByRole('button', { name: '确认删除？' })).toBeTruthy();
    expect(screen.getByText('复习特征值分解')).toBeTruthy();
  });

  it('refreshes an open preview on privacy changes and on return without changing the list size', async () => {
    let privacyMode = false;
    const listener = vi.spyOn(domain, 'registerMemoryDomainRefresh').mockReturnValue(() => {});
    vi.spyOn(memoryApi, 'getMemoryConfig').mockImplementation(async () => ({
      memoryRootFolderId: 'mem', memoryRootFolderTitle: '记忆', privacyMode,
      autoExtractFrequency: 'balanced', autoCreateSubfolders: false, defaultCategory: '',
    }));
    vi.spyOn(memoryApi, 'listMemory').mockResolvedValue([]);
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockImplementation(async () => ({ ...mockView, privacyMode }));
    const { container } = render(<MemoryView />);
    fireEvent.click(await screen.findByText('预览注入内容'));
    expect(container.querySelector('pre')).toHaveTextContent('每次回答结尾');
    privacyMode = true;
    await act(async () => { await listener.mock.calls.at(-1)![2]!(); });
    expect(await screen.findByText(/记忆已停用，新对话不会自动带入/)).toBeVisible();
    expect(screen.queryByText(/新对话按适用范围带入偏好/)).toBeNull();
    expect(container.querySelector('pre')).toBeNull();
    expect(screen.getByText('每次回答结尾附 1 道变式自测题')).toBeVisible();
    fireEvent.click(screen.getByText('收起预览'));
    fireEvent.click(screen.getByText('预览注入内容'));
    expect(container.querySelector('pre')).toBeNull();
    privacyMode = false;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(container.querySelector('pre')).toHaveTextContent('每次回答结尾'));
    expect(screen.queryByText('隐私模式已开启')).toBeNull();
  });

  it('renders MemoryView top toolbar as a single non-wrapping row with primary 新建 button and AppMenu overflow', async () => {
    vi.spyOn(memoryApi, 'getMemoryConfig').mockResolvedValue({
      memoryRootFolderId: 'folder-mem-1',
      memoryRootFolderTitle: '记忆',
      autoExtractFrequency: 'balanced',
    });
    vi.spyOn(memoryApi, 'listMemory').mockResolvedValue({
      items: [],
      total: 0,
      hasMore: false,
    });
    vi.spyOn(memoryApi, 'inspectMemoryKernel').mockResolvedValue({
      ...mockView,
      hardRules: { ...mockView.hardRules, rules: [] },
      learnerProfile: { ...mockView.learnerProfile, goals: [], weak_points: [] },
    });

    render(<MemoryView />);

    const toolbar = await screen.findByTestId('memory-toolbar');
    expect(toolbar.className).toContain('flex-nowrap');
    expect(toolbar.className).not.toContain('flex-wrap');
    expect(screen.getByTestId('memory-toolbar-new')).toBeInTheDocument();

    const moreTrigger = screen.getByTestId('memory-toolbar-more');
    fireEvent.click(moreTrigger);
    expect(await screen.findByText('批量导入')).toBeInTheDocument();
  });
});
