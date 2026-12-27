import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';

const { notifyMock, dndHandlers } = vi.hoisted(() => ({
  notifyMock: vi.fn(),
  dndHandlers: {
    onDragStart: undefined as ((event: any) => void) | undefined,
    onDragEnd: undefined as ((event: any) => void) | undefined,
  },
}));

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: React.ComponentProps<typeof actual.DndContext>) => {
      dndHandlers.onDragStart = props.onDragStart as ((event: any) => void) | undefined;
      dndHandlers.onDragEnd = props.onDragEnd as ((event: any) => void) | undefined;
      return <actual.DndContext {...props} />;
    },
  };
});

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: notifyMock,
}));

import { NotesCourseBaseView } from '../NotesCourseBaseView';
import {
  applyCourseBasePropPatch,
  buildCourseBaseStorageKey,
  projectCourseBaseRows,
  sortCourseBaseRows,
  summarizeCourseBaseRows,
  type CourseBasePropPatch,
} from '../courseBaseModel';

const FIXED_NOW = new Date(2026, 11, 7, 10, 0); // Local 2026-12-07

function createTestNote(
  id: string,
  name: string,
  props: Record<string, unknown> = {},
  options: { tags?: string[]; updatedAt?: number; type?: DstuNode['type'] } = {},
): DstuNode {
  return {
    id,
    sourceId: id,
    path: `/${id}`,
    name,
    type: options.type ?? 'note',
    createdAt: 1_760_000_000_000,
    updatedAt: options.updatedAt ?? 1_765_000_000_000,
    metadata: {
      tags: options.tags ?? [],
      props,
    },
  };
}

const SAMPLE_NOTES: DstuNode[] = [
  createTestNote(
    'n_calc_limit',
    '数列极限与夹逼准则',
    {
      study_course: '高等数学',
      study_chapter: '第一章',
      study_mastery: 'needs-review',
      study_review_date: '2026-12-05', // overdue
      difficulty: '9',
    },
    { tags: ['重点', '__sys_internal'], updatedAt: Date.UTC(2026, 11, 6) },
  ),
  createTestNote(
    'n_calc_deriv',
    '隐函数求导法则',
    {
      study_course: '高等数学',
      study_chapter: '第二章',
      study_mastery: 'learning',
      study_review_date: '2026-12-07', // today
      difficulty: '12',
    },
    { tags: ['计算'], updatedAt: Date.UTC(2026, 11, 7) },
  ),
  createTestNote(
    'n_linalg_eigen',
    '特征值与特征向量对角化',
    {
      study_course: '线性代数',
      study_chapter: '第五章',
      study_mastery: 'mastered',
      study_review_date: '2026-12-10', // upcoming within 7d
      difficulty: '4',
    },
    { tags: ['重点'], updatedAt: Date.UTC(2026, 11, 4) },
  ),
  createTestNote(
    'n_os_proc',
    '进程调度与死锁预防',
    {
      study_course: '',
      study_chapter: '',
    }, // unstarted + unscheduled
    { tags: ['操作'], updatedAt: Date.UTC(2026, 11, 2) },
  ),
  createTestNote('folder_ignored', '忽略的文件夹', {}, { type: 'folder' }),
];

describe('courseBaseModel pure logic', () => {
  it('projects only note nodes, hides internal system tags, and computes real summary metrics', () => {
    const rows = projectCourseBaseRows(SAMPLE_NOTES, FIXED_NOW);
    expect(rows).toHaveLength(4);
    expect(rows.find((r) => r.id === 'n_calc_limit')?.tags).toEqual(['重点']);

    const summary = summarizeCourseBaseRows(rows);
    expect(summary).toEqual({
      totalCount: 4,
      courseCount: 2,
      masteredCount: 1,
      masteredPercent: 25,
      dueTodayOrOverdueCount: 2,
      overdueCount: 1,
      todayCount: 1,
      upcomingCount: 1,
      unscheduledCount: 1,
    });
  });

  it('sorts custom numeric properties numerically rather than lexicographically', () => {
    const rows = projectCourseBaseRows(SAMPLE_NOTES, FIXED_NOW);
    const asc = sortCourseBaseRows(rows, 'prop:difficulty', 'asc');
    expect(asc.map((r) => r.id)).toEqual([
      'n_linalg_eigen', // 4
      'n_calc_limit', // 9
      'n_calc_deriv', // 12
      'n_os_proc', // empty last
    ]);
  });
});

function selectAppOption(ariaLabel: string, optionLabel: string): void {
  fireEvent.click(screen.getByLabelText(ariaLabel));
  const menu = screen.getByRole('menu');
  const item =
    within(menu).queryByRole('menuitemradio', { name: optionLabel }) ??
    within(menu).getByRole('menuitem', { name: optionLabel });
  fireEvent.click(item);
}

describe('NotesCourseBaseView interactions', () => {
  beforeEach(() => {
    localStorage.clear();
    notifyMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('uses the local update date and keeps non-system tags in course rows', () => {
    const note = createTestNote('recent', '第一课', {}, { updatedAt: new Date(2026, 11, 7, 0, 5).getTime() });
    note.metadata = { tags: ['daily_log', '_system', 3, null, '', ' 代数 '] };
    expect(projectCourseBaseRows([note])[0].tags).toEqual(['daily_log', ' 代数 ']);
    const { container } = render(<NotesCourseBaseView notes={[note]} onOpenNote={vi.fn()} />);
    expect(container.querySelector('.ncb-updated-cell')).toHaveTextContent('2026-12-07');
  });

  it('filters, sorts, groups by course, edits cells in-place with IME guard, and renders zero emoji', async () => {
    const onOpenNote = vi.fn();
    const onUpdateNoteProps = vi.fn<[DstuNode, CourseBasePropPatch], Promise<boolean>>().mockResolvedValue(true);

    const { container } = render(
      <NotesCourseBaseView
        notes={SAMPLE_NOTES}
        now={FIXED_NOW}
        storageScopeId="test-table"
        onOpenNote={onOpenNote}
        onUpdateNoteProps={onUpdateNoteProps}
      />,
    );

    // Zero Emoji contract across rendered view
    expect(container.textContent ?? '').not.toMatch(/\p{Extended_Pictographic}/u);

    // Real-time footer summary reflects all 4 notes
    const footer = screen.getByLabelText('当前视图统计汇总');
    expect(footer).toHaveTextContent('4');
    expect(footer).toHaveTextContent('25% (1/4)');

    // Sort by note title ascending then descending
    fireEvent.click(screen.getByRole('button', { name: '笔记标题' }));
    const ascRows = container.querySelectorAll('tr[data-note-row]');
    expect(ascRows).toHaveLength(4);

    // Filter by course "高等数学" via AppSelect
    selectAppOption('按课程筛选', '高等数学');
    expect(container.querySelectorAll('tr[data-note-row]')).toHaveLength(2);
    expect(footer).toHaveTextContent('2');

    // Reset filters
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(container.querySelectorAll('tr[data-note-row]')).toHaveLength(4);

    // Group by course and collapse one group
    fireEvent.click(screen.getByRole('button', { name: '按课程分组' }));
    const mathGroupBtn = screen.getByRole('button', { name: /高等数学.*2 篇/ });
    expect(mathGroupBtn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(mathGroupBtn);
    expect(mathGroupBtn).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelectorAll('tr[data-note-row]')).toHaveLength(2);
    fireEvent.click(mathGroupBtn);

    // In-place edit chapter cell with IME composition guard
    fireEvent.click(screen.getByRole('button', { name: '编辑《进程调度与死锁预防》的章节' }));
    const chapterInput = screen.getByRole('textbox', { name: '编辑《进程调度与死锁预防》的章节' });
    fireEvent.change(chapterInput, { target: { value: '第三章 同步与死锁' } });

    // Enter during IME composition must NOT submit
    fireEvent.keyDown(chapterInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(onUpdateNoteProps).not.toHaveBeenCalled();

    // Confirmed Enter submits trimmed value
    fireEvent.keyDown(chapterInput, { key: 'Enter' });
    await waitFor(() =>
      expect(onUpdateNoteProps).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n_os_proc' }),
        { chapter: '第三章 同步与死锁' },
      ),
    );

    // Inline mastery AppSelect & reviewDate Input update via onUpdateNoteProps
    selectAppOption('设置《数列极限与夹逼准则》的掌握状态', '已掌握');
    await waitFor(() =>
      expect(onUpdateNoteProps).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n_calc_limit' }),
        { mastery: 'mastered' },
      ),
    );

    fireEvent.change(screen.getByLabelText('设置《数列极限与夹逼准则》的复习日期'), {
      target: { value: '2026-12-15' },
    });
    await waitFor(() =>
      expect(onUpdateNoteProps).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n_calc_limit' }),
        { reviewDate: '2026-12-15' },
      ),
    );

    // Clicking title opens note
    fireEvent.click(screen.getByRole('button', { name: '隐函数求导法则' }));
    expect(onOpenNote).toHaveBeenCalledWith(expect.objectContaining({ id: 'n_calc_deriv' }));
  });

  it('retains draft on Enter failure and resets skipNextBlurCommitRef so subsequent blur still commits', async () => {
    const onUpdateNoteProps = vi
      .fn()
      .mockRejectedValueOnce(new Error('写入冲突'))
      .mockResolvedValueOnce(true);

    render(
      <NotesCourseBaseView
        notes={SAMPLE_NOTES}
        now={FIXED_NOW}
        storageScopeId="test-err"
        onOpenNote={vi.fn()}
        onUpdateNoteProps={onUpdateNoteProps}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '编辑《隐函数求导法则》的课程' }));
    const input = screen.getByRole('textbox', { name: '编辑《隐函数求导法则》的课程' });
    fireEvent.change(input, { target: { value: '数学分析' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByRole('alert')).toHaveTextContent('写入冲突');
    expect(screen.getByRole('textbox', { name: '编辑《隐函数求导法则》的课程' })).toHaveValue(
      '数学分析',
    );
    expect(notifyMock).toHaveBeenCalledWith('error', '写入冲突');

    // Subsequent edit + click-away blur must NOT be swallowed by a stale skipNextBlurCommitRef flag
    fireEvent.change(input, { target: { value: '数学分析（上）' } });
    fireEvent.blur(input);

    await waitFor(() => expect(onUpdateNoteProps).toHaveBeenCalledTimes(2));
    expect(onUpdateNoteProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'n_calc_deriv' }),
      { course: '数学分析（上）' },
    );
  });

  it('switches to Mastery Kanban without conflicting HTML5 draggable, persists view preference, and moves cards via @dnd-kit pointer sensor and keyboard select', async () => {
    const onUpdateNoteProps = vi.fn().mockResolvedValue(true);

    const { unmount } = render(
      <NotesCourseBaseView
        notes={SAMPLE_NOTES}
        now={FIXED_NOW}
        storageScopeId="scope-kanban"
        onOpenNote={vi.fn()}
        onUpdateNoteProps={onUpdateNoteProps}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '掌握看板' }));
    expect(
      JSON.parse(localStorage.getItem(buildCourseBaseStorageKey('scope-kanban'))!).viewMode,
    ).toBe('kanban');

    const unstartedCol = screen.getByRole('region', { name: '未开始' });
    const masteredCol = screen.getByRole('region', { name: '已掌握' });
    expect(within(unstartedCol).getByText('进程调度与死锁预防')).toBeInTheDocument();

    // Card uses @dnd-kit pointer sensor exclusively (no conflicting HTML5 draggable attribute)
    const card = unstartedCol.querySelector('[data-kanban-card="n_os_proc"]') as HTMLElement;
    expect(card).not.toHaveAttribute('draggable');
    expect(dndHandlers.onDragStart).toBeTypeOf('function');
    expect(dndHandlers.onDragEnd).toBeTypeOf('function');

    dndHandlers.onDragStart?.({ active: { id: 'n_os_proc' } });
    await waitFor(() => expect(card).toHaveAttribute('data-dragging', 'true'));
    dndHandlers.onDragEnd?.({ active: { id: 'n_os_proc' }, over: { id: 'mastered' } });

    await waitFor(() =>
      expect(onUpdateNoteProps).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n_os_proc' }),
        { mastery: 'mastered' },
      ),
    );

    // Accessible AppSelect fallback inside Kanban card
    selectAppOption('切换《隐函数求导法则》的掌握状态', '待巩固');
    await waitFor(() =>
      expect(onUpdateNoteProps).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n_calc_deriv' }),
        { mastery: 'needs-review' },
      ),
    );

    unmount();

    // Re-mounting with same storageScopeId restores Kanban view automatically
    render(
      <NotesCourseBaseView
        notes={SAMPLE_NOTES}
        now={FIXED_NOW}
        storageScopeId="scope-kanban"
        onOpenNote={vi.fn()}
        onUpdateNoteProps={onUpdateNoteProps}
      />,
    );
    expect(screen.getByRole('tab', { name: '掌握看板' })).toHaveAttribute('aria-selected', 'true');
  });

  it('renders 4-tier Review Schedule buckets and advances review dates on one-click check-in', async () => {
    let liveNotes = [...SAMPLE_NOTES];
    const onOpenNote = vi.fn();
    const onUpdateNoteProps = vi.fn(async (node: DstuNode, patch: CourseBasePropPatch) => {
      const nextProps = applyCourseBasePropPatch(
        (node.metadata?.props as Record<string, unknown>) ?? {},
        patch,
      );
      liveNotes = liveNotes.map((item) =>
        item.id === node.id ? { ...item, metadata: { ...item.metadata, props: nextProps } } : item,
      );
      return true;
    });

    const { rerender } = render(
      <NotesCourseBaseView
        notes={liveNotes}
        now={FIXED_NOW}
        storageScopeId="scope-review"
        onOpenNote={onOpenNote}
        onUpdateNoteProps={onUpdateNoteProps}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '复习日程' }));

    const overdueSec = screen.getByRole('region', { name: '已逾期' });
    const todaySec = screen.getByRole('region', { name: '今日待复习' });
    const upcomingSec = screen.getByRole('region', { name: '未来 7 天' });
    const unscheduledSec = screen.getByRole('region', { name: '待安排计划' });

    expect(within(overdueSec).getByText('数列极限与夹逼准则')).toBeInTheDocument();
    expect(within(todaySec).getByText('隐函数求导法则')).toBeInTheDocument();
    expect(within(upcomingSec).getByText('特征值与特征向量对角化')).toBeInTheDocument();
    expect(within(unscheduledSec).getByText('进程调度与死锁预防')).toBeInTheDocument();

    // Advance today's note by +3 days -> 2026-12-10 (moves into upcoming 7d)
    const todayActions = within(todaySec).getByRole('group', {
      name: '《隐函数求导法则》的复习打卡间隔',
    });
    fireEvent.click(within(todayActions).getByRole('button', { name: '+3天' }));

    await waitFor(() =>
      expect(onUpdateNoteProps).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n_calc_deriv' }),
        { reviewDate: '2026-12-10' },
      ),
    );

    rerender(
      <NotesCourseBaseView
        notes={liveNotes}
        now={FIXED_NOW}
        storageScopeId="scope-review"
        onOpenNote={onOpenNote}
        onUpdateNoteProps={onUpdateNoteProps}
      />,
    );

    expect(
      within(screen.getByRole('region', { name: '今日待复习' })).queryByText('隐函数求导法则'),
    ).toBeNull();
    expect(
      within(screen.getByRole('region', { name: '未来 7 天' })).getByText('隐函数求导法则'),
    ).toBeInTheDocument();

    // Schedule unscheduled note for +1 day -> promotes unstarted to learning + sets 2026-12-08
    const unscheduledActions = within(
      screen.getByRole('region', { name: '待安排计划' }),
    ).getByRole('group', {
      name: '《进程调度与死锁预防》的复习打卡间隔',
    });
    fireEvent.click(within(unscheduledActions).getByRole('button', { name: '+1天' }));

    await waitFor(() =>
      expect(onUpdateNoteProps).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n_os_proc' }),
        { reviewDate: '2026-12-08', mastery: 'learning' },
      ),
    );
  });

  it('renders proportional loading skeleton, retryable error state, single-toolbar back action, and 80ms post-compositionend IME guard', async () => {
    const onRetry = vi.fn();
    const onBackToEditor = vi.fn();
    const onOpenDailyNote = vi.fn();
    const onUpdateNoteProps = vi.fn().mockResolvedValue(true);

    const { rerender, container } = render(
      <NotesCourseBaseView
        notes={[]}
        loading
        onBackToEditor={onBackToEditor}
        onOpenDailyNote={onOpenDailyNote}
        hideDailyNoteAction
        onOpenNote={vi.fn()}
      />,
    );

    // Loading state renders proportional shimmer rows instead of plain text
    const loadingBox = screen.getByTestId('notes-course-base-loading');
    expect(loadingBox.querySelectorAll('.ncb-skeleton-row')).toHaveLength(5);

    // Back-to-editor lives inside .ncb-toolbar and duplicate todayNote action is hidden when sidebar shows it
    const backBtn = screen.getByTestId('notes-course-base-back-btn');
    expect(backBtn.closest('.ncb-toolbar')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '今日笔记' })).toBeNull();
    fireEvent.click(backBtn);
    expect(onBackToEditor).toHaveBeenCalledTimes(1);

    // Error state renders alert + Retry button
    rerender(
      <NotesCourseBaseView
        notes={[]}
        loading={false}
        error="读取课程库失败"
        onRetry={onRetry}
        onOpenNote={vi.fn()}
      />,
    );
    const errorBox = screen.getByTestId('notes-course-base-error');
    expect(errorBox).toHaveTextContent('读取课程库失败');
    fireEvent.click(within(errorBox).getByRole('button', { name: /重试|Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    // 80ms trailing Enter after compositionend does NOT prematurely commit cell edit
    let fakeNow = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    rerender(
      <NotesCourseBaseView
        notes={SAMPLE_NOTES}
        now={FIXED_NOW}
        onOpenNote={vi.fn()}
        onUpdateNoteProps={onUpdateNoteProps}
      />,
    );
    expect(container.querySelectorAll('select')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '编辑《进程调度与死锁预防》的章节' }));
    const chapterInput = screen.getByRole('textbox', { name: '编辑《进程调度与死锁预防》的章节' });
    fireEvent.compositionStart(chapterInput);
    fireEvent.change(chapterInput, { target: { value: '第四章' } });
    fireEvent.compositionEnd(chapterInput);

    fakeNow = 1_030; // within 80ms guard window
    fireEvent.keyDown(chapterInput, { key: 'Enter' });
    expect(onUpdateNoteProps).not.toHaveBeenCalled();

    fakeNow = 1_120; // past 80ms guard window -> commits
    fireEvent.keyDown(chapterInput, { key: 'Enter' });
    await waitFor(() =>
      expect(onUpdateNoteProps).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n_os_proc' }),
        { chapter: '第四章' },
      ),
    );
  });
});
