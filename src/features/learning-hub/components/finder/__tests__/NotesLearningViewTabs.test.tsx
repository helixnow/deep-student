import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { NotesLearningViewTabs, useNotesLearningView } from '../NotesLearningViewTabs';
import { NoteLearningViews } from '@/features/notes/components/NoteLearningViews';
import type { DstuNode } from '@/dstu';

vi.mock('@/utils/notesApi', () => ({ NotesAPI: { getPref: vi.fn().mockResolvedValue(null), setPref: vi.fn() } }));
afterEach(cleanup);
beforeEach(() => localStorage.clear());

const note = (id: string, name: string, props: Record<string, string>) => ({
  id, sourceId: id, path: `/${id}`, name, type: 'note', createdAt: 1, updatedAt: 1, metadata: { props },
}) as unknown as DstuNode;

function Host({ notes, onOpen }: { notes: DstuNode[]; onOpen: (note: DstuNode) => void }) {
  const [view, setView] = useNotesLearningView();
  return <>
    <NotesLearningViewTabs value={view} onChange={setView} />
    {view === 'list' ? <p>Finder list</p> : <NoteLearningViews notes={notes} view={view} onOpen={onOpen} now={new Date('2026-10-01T12:00:00')} />}
  </>;
}

describe('Finder notes learning views', () => {
  it('keeps the Today range separate from the normal seven-day review', () => {
    const notes = ['2026-09-30', '2026-10-01', '2026-10-02', '2026-10-08', '2026-10-09']
      .map((date) => note(date, date, { study_review_date: date }));
    const onIncludeUpcoming = vi.fn();
    const props = { notes, onIncludeUpcoming, now: new Date('2026-10-01T23:59:59'), onOpen: vi.fn() };
    const { rerender } = render(<NoteLearningViews {...props} view="due" />);
    expect(screen.getByRole('heading', { name: '今日待复习（含逾期） · 2' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /复习完成/ })).toHaveLength(2);
    expect(screen.getByRole('button', { name: /2026-09-30/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /2026-10-01/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /2026-10-02/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '包含未来 7 天' }));
    expect(onIncludeUpcoming).toHaveBeenCalledOnce();
    rerender(<NoteLearningViews {...props} view="review" />);
    expect(screen.getAllByRole('button', { name: /复习完成/ })).toHaveLength(4);
    expect(screen.getByRole('button', { name: /2026-10-08/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /2026-10-09/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '包含未来 7 天' })).toBeNull();
  });

  it('switches projections of the same list, shows chips, remembers the view and opens notes', () => {
    const onOpen = vi.fn();
    const notes = [note('a', '微积分', { study_course: '高数', study_mastery: 'learning', study_review_date: '2026-09-20' }),
      note('b', '英语', { study_mastery: 'mastered' })];
    const view = render(<Host notes={notes} onOpen={onOpen} />);
    expect(screen.getByRole('tab', { name: '全部' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Finder list')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: '掌握状态' }));
    expect(screen.getByRole('heading', { name: '学习中 · 1' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '已掌握 · 1' })).toBeInTheDocument();
    expect(screen.getByText('高数')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: '近期复习' }));
    expect(screen.getByText(/2026-09-20 · /)).toHaveAttribute('data-due', 'overdue');
    // 近期复习的每一行带「复习完成」，不用打开属性面板改日期
    expect(screen.getByRole('button', { name: /复习完成/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /微积分/ }));
    expect(onOpen).toHaveBeenCalledWith(notes[0]);
    view.unmount();
    render(<Host notes={notes} onOpen={onOpen} />);
    expect(screen.getByRole('tab', { name: '近期复习' })).toHaveAttribute('aria-selected', 'true');
  });

  it('follows the registered app event, still accepts the bare CustomEvent and ignores unknown views', () => {
    render(<Host notes={[]} onOpen={vi.fn()} />);
    act(() => dispatchAppEvent(APP_EVENTS.LEARNING_HUB_NOTES_LEARNING_VIEW, { view: 'review' }));
    expect(screen.getByRole('tab', { name: '近期复习' })).toHaveAttribute('aria-selected', 'true');

    act(() => { window.dispatchEvent(new CustomEvent('learningHub:notes-learning-view', { detail: { view: 'status' } })); });
    expect(screen.getByRole('tab', { name: '掌握状态' })).toHaveAttribute('aria-selected', 'true');

    act(() => { window.dispatchEvent(new CustomEvent('learningHub:notes-learning-view', { detail: { view: 'tree' } })); });
    act(() => { window.dispatchEvent(new CustomEvent('learningHub:notes-learning-view')); });
    expect(screen.getByRole('tab', { name: '掌握状态' })).toHaveAttribute('aria-selected', 'true');
    expect(localStorage.getItem('learningHub.notesLearningView')).toBe('status');
  });
});
