import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as core from '@tauri-apps/api/core';
import * as memory from '@/api/memoryApi';
import { MemoryKernelPanel } from '../MemoryKernelPanel';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

function point(concept: string): memory.LearnerWeakPoint {
  return {
    subject: '物理', knowledge_point: concept, evidence_count: 2, source: 'mastery',
    error_pattern: `[mastery] score=0.47 total=3 wrongs=2; concept=${concept}; recent wrongs: q_1@2026-12-02, q_2@2026-12-01`,
  };
}

function view(...points: memory.LearnerWeakPoint[]): memory.MemoryInspectionView {
  return {
    providerId: 'dstu.memory.local', privacyMode: false,
    hardRules: { version: 0, updated_at: '', rules: [] },
    learnerProfile: { version: 1, updated_at: '', weak_points: points, preferences: { others: [] }, goals: [] },
    profileHistory: [], renderedKernelPreview: points.map(p => p.error_pattern).join('\n'),
    budgets: { rulesChars: 0, rulesMaxChars: 1500, profileChars: 0, profileMaxChars: 2500 },
  };
}

const spaces: memory.StudySpaceBindingChoice[] = [
  { spaceId: 'a', name: '空间甲', memoryScope: 'space_isolated' },
  { spaceId: 'b', name: '空间乙', memoryScope: 'space_isolated' },
];

beforeEach(() => {
  vi.spyOn(memory, 'listStudySpaceBindingChoices').mockResolvedValue(spaces);
  vi.spyOn(memory, 'getMemoryAuditLogs').mockResolvedValue([]);
});
afterEach(() => { vi.restoreAllMocks(); });

async function selectScope(name: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '查看记忆范围' }));
  await user.click(await screen.findByText(name));
}

it('drops old scope replies and makes the new scope retryable without old evidence or actions', async () => {
  let resolveA!: (v: memory.MemoryInspectionView) => void;
  const delayed = new Promise<memory.MemoryInspectionView>(resolve => { resolveA = resolve; });
  const inspect = vi.spyOn(memory, 'inspectMemoryKernel')
    .mockResolvedValueOnce(view(point('全局项')))
    .mockReturnValueOnce(delayed)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(view(point('乙项')));
  render(<MemoryKernelPanel defaultExpanded />);
  await screen.findByText('全局项');
  await selectScope('空间甲');
  expect(inspect).toHaveBeenLastCalledWith(expect.objectContaining({ spaceId: 'a' }));
  expect(screen.queryByText('全局项')).toBeNull();
  expect(screen.queryByTitle('标记已掌握并移除')).toBeNull();
  await selectScope('空间乙');
  const retry = await screen.findByRole('button', { name: '重试' });
  fireEvent.click(retry);
  await screen.findByText('乙项');
  await act(async () => resolveA(view(point('甲项'))));
  expect(screen.queryByText('甲项')).toBeNull();
  expect(screen.getByText('乙项')).toBeInTheDocument();
  expect(inspect).toHaveBeenCalledTimes(4);
});

it('does not keep re-inspecting a space when its unchanged choices are deserialized again', async () => {
  vi.mocked(memory.listStudySpaceBindingChoices).mockImplementation(async () => spaces.map(s => ({ ...s })));
  const inspect = vi.spyOn(memory, 'inspectMemoryKernel')
    .mockResolvedValueOnce(view(point('全局项')))
    .mockResolvedValueOnce(view(point('甲项')))
    .mockImplementation(() => new Promise(() => {}));
  render(<MemoryKernelPanel defaultExpanded />);
  await screen.findByText('全局项');
  await selectScope('空间甲');
  await screen.findByText('甲项');
  expect(inspect).toHaveBeenCalledTimes(2);
});

it('hides old actions while a space changes its memory mode and when that space disappears', async () => {
  const user = userEvent.setup();
  let release!: (v: memory.MemoryInspectionView) => void;
  const inspect = vi.spyOn(memory, 'inspectMemoryKernel')
    .mockResolvedValueOnce(view(point('全局项')))
    .mockResolvedValueOnce(view(point('甲项')))
    .mockResolvedValueOnce(view(point('过期的甲项')))
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValue(view(point('已消失的空间')));
  const { rerender } = render(<MemoryKernelPanel defaultExpanded />);
  await screen.findByText('全局项');
  await selectScope('空间甲');
  await screen.findByText('甲项');
  vi.mocked(memory.listStudySpaceBindingChoices).mockResolvedValue([{ ...spaces[0]!, memoryScope: 'global_only' }]);
  rerender(<MemoryKernelPanel defaultExpanded refreshSignal={1} />);
  await waitFor(() => expect(inspect).toHaveBeenCalledTimes(4));
  expect(inspect).toHaveBeenLastCalledWith(expect.objectContaining({ spaceId: 'a', memoryScope: 'global_only' }));
  expect(screen.queryByTitle('标记已掌握并移除')).toBeNull();
  await act(async () => release(view(point('全局项'))));
  await screen.findByText('全局项');
  vi.mocked(memory.listStudySpaceBindingChoices).mockResolvedValue([]);
  rerender(<MemoryKernelPanel defaultExpanded refreshSignal={2} />);
  const retry = await screen.findByRole('button', { name: '重试' });
  expect(screen.queryByTitle('标记已掌握并移除')).toBeNull();
  expect(screen.queryByText('已消失的空间')).toBeNull();
  vi.mocked(memory.listStudySpaceBindingChoices).mockResolvedValue(spaces);
  inspect.mockResolvedValue(view(point('恢复的甲项')));
  await user.click(retry);
  await screen.findByText('恢复的甲项');
  expect(inspect).toHaveBeenLastCalledWith(expect.objectContaining({ spaceId: 'a', memoryScope: 'space_isolated' }));
});

it('keeps a committed removal when a previous background read resolves later', async () => {
  let finish!: (v: memory.MemoryInspectionView) => void;
  const old = view(point('受力'));
  const inspect = vi.spyOn(memory, 'inspectMemoryKernel')
    .mockResolvedValueOnce(old)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.spyOn(memory, 'mutateMemoryKernel').mockResolvedValue(view());
  const { rerender } = render(<MemoryKernelPanel defaultExpanded />);
  await screen.findByText('受力');
  rerender(<MemoryKernelPanel defaultExpanded refreshSignal={1} />);
  await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
  const remove = screen.getByTitle('标记已掌握并移除');
  remove.focus();
  fireEvent.click(remove);
  expect(await screen.findByText('薄弱环节 (0)')).toHaveFocus();
  await act(async () => finish(old));
  expect(screen.queryByText('受力')).toBeNull();
});

it('ignores a late removal receipt from a space after its target switches to global', async () => {
  let finish!: (v: memory.MemoryInspectionView) => void;
  vi.spyOn(memory, 'mutateMemoryKernel').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.spyOn(memory, 'inspectMemoryKernel').mockImplementation(async scope =>
    scope?.memoryScope === 'space_isolated' ? view(point('甲项')) : view(point('全局项')));
  const { rerender } = render(<MemoryKernelPanel defaultExpanded />);
  await screen.findByText('全局项');
  await selectScope('空间甲');
  await screen.findByText('甲项');
  fireEvent.click(screen.getByTitle('标记已掌握并移除'));
  vi.mocked(memory.listStudySpaceBindingChoices).mockResolvedValue([{ ...spaces[0]!, memoryScope: 'global_only' }]);
  rerender(<MemoryKernelPanel defaultExpanded refreshSignal={1} />);
  await screen.findByText('全局项');
  await act(async () => finish(view(point('甲的旧回执'))));
  expect(screen.queryByText('甲的旧回执')).toBeNull();
  expect(screen.getByText('全局项')).toBeVisible();
});

it('exposes all retained points and distinguishes repeated actions by concept', async () => {
  const points = Array.from({ length: 14 }, (_, i) => point('概念' + (i + 1)));
  points[12]!.error_pattern = '保留的手写说明';
  vi.spyOn(memory, 'inspectMemoryKernel').mockResolvedValue(view(...points));
  render(<MemoryKernelPanel defaultExpanded />);
  await screen.findByText('薄弱环节 (14)');
  expect(screen.getByText('概念14')).toBeInTheDocument();
  expect(screen.getByText('保留的手写说明')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /标记已掌握并移除.*概念14/ })).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: '最近错题' })[0]).toHaveAccessibleDescription(/概念1/);
});

it('deduplicates outstanding title reads and allows a keyboard retry of unavailable evidence', async () => {
  vi.spyOn(memory, 'inspectMemoryKernel').mockResolvedValue(view(point('受力')));
  let finish!: (result: { content: string }) => void;
  const invoke = vi.spyOn(core, 'invoke').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue({ content: '恢复的题干' });
  const user = userEvent.setup();
  render(<MemoryKernelPanel defaultExpanded />);
  const button = await screen.findByRole('button', { name: '最近错题' });
  button.focus();
  await user.keyboard('{Enter} {Enter}');
  expect(button).toHaveAttribute('aria-expanded', 'true');
  expect(invoke).toHaveBeenCalledTimes(2);
  await act(async () => finish({ content: '第一道题' }));
  await screen.findByText('暂时无法查看原题');
  expect(screen.getByText('第一道题')).toBeVisible();
  await user.keyboard(' {Enter}');
  expect(await screen.findByText('恢复的题干')).toBeVisible();
  expect(screen.getByText('第一道题')).toBeVisible();
  expect(button).toHaveFocus();
});

it('identifies untagged questions without displaying storage keys and keeps repeated misses distinct', async () => {
  const untagged = {
    ...point('item:q_1'), subject: '掌握度',
    error_pattern: '[mastery] score=0.47 total=3 wrongs=2; concept=item:q_1; recent wrongs: q_1@2026-12-02, q_1@2026-12-01',
  };
  vi.spyOn(memory, 'inspectMemoryKernel').mockResolvedValue(view(untagged));
  const invoke = vi.spyOn(core, 'invoke').mockResolvedValue({ content: '同一道题' });
  render(<MemoryKernelPanel defaultExpanded />);
  const toggle = await screen.findByRole('button', { name: '最近错题' });
  expect(screen.queryByText(/item:q_1/)).toBeNull();
  expect(toggle).toHaveAccessibleDescription(/题目/);
  fireEvent.click(toggle);
  expect(await screen.findAllByText('同一道题')).toHaveLength(2);
  expect(invoke).toHaveBeenCalledTimes(1);
});
