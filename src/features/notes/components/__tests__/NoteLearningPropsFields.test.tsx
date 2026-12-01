import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NoteLearningPropsFields } from '../NoteLearningPropsFields';

describe('learning property drafts', () => {
  it('rejects a same-field update while retaining the draft for explicit reconciliation', async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const { rerender, unmount } = render(<NoteLearningPropsFields noteId="conflict" value={{ study_course: 'old' }} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('课程'), { target: { value: 'my draft' } });
    rerender(<NoteLearningPropsFields noteId="conflict" value={{ study_course: 'concurrent' }} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: '保存学习属性' }));
    await screen.findByRole('alert');
    expect(onSave).not.toHaveBeenCalled(); expect(screen.getByLabelText('课程')).toHaveValue('my draft');
    fireEvent.click(screen.getByRole('button', { name: '已核对最新值，保留草稿重试' }));
    fireEvent.click(screen.getByRole('button', { name: '保存学习属性' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ study_course: 'my draft' }));
    unmount();
  });
  it('keeps an in-progress field across metadata refreshes and merges only that field into the new baseline', async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const { rerender } = render(<NoteLearningPropsFields key="a" noteId="refresh-a" value={{ status: 'draft' }} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('课程'), { target: { value: '正在填写' } });
    rerender(<NoteLearningPropsFields key="a" noteId="refresh-a" value={{ status: 'done', study_review_date: '2026-09-22' }} onSave={onSave} />);
    expect(screen.getByLabelText('课程')).toHaveValue('正在填写');
    fireEvent.click(screen.getByRole('button', { name: '保存学习属性' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({
      status: 'done', study_course: '正在填写', study_review_date: '2026-09-22',
    }));
    rerender(<NoteLearningPropsFields key="b" noteId="refresh-b" value={{ study_course: '另一篇课程' }} onSave={onSave} />);
    expect(screen.getByLabelText('课程')).toHaveValue('另一篇课程');
  });

  it('restores only the selected note draft and clears it after the original note saves', async () => {
    const serverA = { study_course: '物理', status: 'draft' };
    const serverB = { study_course: '历史' };
    const saveA = vi.fn(async (next: Record<string, unknown>) => {
      Object.assign(serverA, next);
      return true;
    });
    const saveB = vi.fn().mockResolvedValue(true);
    const noteA = () => <NoteLearningPropsFields key="a" noteId="switch-a" value={{ ...serverA }} onSave={saveA} />;
    const noteB = () => <NoteLearningPropsFields key="b" noteId="switch-b" value={serverB} onSave={saveB} />;
    const { rerender } = render(noteA());
    const course = () => screen.getByLabelText('课程');
    const saveButton = () => screen.getByRole('button', { name: '保存学习属性' });

    fireEvent.change(course(), { target: { value: '量子物理' } });
    rerender(noteB());
    expect(course()).toHaveValue('历史');
    expect(saveButton()).toBeDisabled();
    rerender(noteA());
    expect(course()).toHaveValue('量子物理');
    expect(saveButton()).toBeEnabled();
    expect(saveA).not.toHaveBeenCalled();

    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toBeDisabled());
    expect(saveA).toHaveBeenCalledExactlyOnceWith({ study_course: '量子物理', status: 'draft' });
    expect(saveB).not.toHaveBeenCalled();
    rerender(noteB());
    rerender(noteA());
    expect(course()).toHaveValue('量子物理');
    expect(saveButton()).toBeDisabled();
  });

  it('preserves a failed in-flight save across a remount until the latest values match the draft', async () => {
    let completeSave!: (ok: boolean) => void;
    const onSave = vi.fn(() => new Promise<boolean>((resolve) => { completeSave = resolve; }));
    const note = (course: string) => (
      <NoteLearningPropsFields noteId="pending-save" value={{ study_course: course }} onSave={onSave} />
    );
    const { rerender } = render(note('物理'));
    fireEvent.change(screen.getByLabelText('课程'), { target: { value: '量子物理' } });
    fireEvent.click(screen.getByRole('button', { name: '保存学习属性' }));
    rerender(<div />);
    rerender(note('物理'));
    expect(screen.getByLabelText('课程')).toBeDisabled();
    await act(async () => { completeSave(false); });
    expect(screen.getByLabelText('课程')).toHaveValue('量子物理');
    expect(screen.getByRole('button', { name: '保存学习属性' })).toBeEnabled();
    rerender(note('量子物理'));
    expect(screen.getByRole('button', { name: '保存学习属性' })).toBeDisabled();
    rerender(note('电磁学'));
    expect(screen.getByLabelText('课程')).toHaveValue('电磁学');
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('renders mastery field with AppSelect (zero native select elements) and saves selected mastery state', async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const { container } = render(<NoteLearningPropsFields noteId="mastery" value={{}} onSave={onSave} />);
    expect(container.querySelectorAll('select')).toHaveLength(0);

    const masteryTrigger = screen.getByRole('button', { name: '掌握状态' });
    expect(masteryTrigger).toHaveAttribute('aria-haspopup', 'listbox');
    fireEvent.click(masteryTrigger);
    fireEvent.click(await screen.findByRole('menuitem', { name: '学习中' }));
    fireEvent.click(screen.getByRole('button', { name: '保存学习属性' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ study_mastery: 'learning' }));
  });
});
