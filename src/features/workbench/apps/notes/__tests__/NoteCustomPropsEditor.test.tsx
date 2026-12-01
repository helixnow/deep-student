import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NOTE_PROPS_MAX_COUNT,
  NOTE_PROP_KEY_MAX_CHARS,
  NOTE_PROP_VALUE_MAX_CHARS,
  NoteCustomPropsEditor,
  resetNoteCustomPropDraftsForTests,
  validateNoteProp,
} from '../NoteCustomPropsEditor';

const { notifyMock } = vi.hoisted(() => ({
  notifyMock: vi.fn(),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: notifyMock,
}));

afterEach(() => {
  resetNoteCustomPropDraftsForTests();
  notifyMock.mockClear();
});

describe('validateNoteProp', () => {
  it('accepts a plain new key-value pair', () => {
    expect(validateNoteProp('status', 'done', [])).toBeNull();
  });

  it('rejects empty, reserved, duplicate, and oversized keys', () => {
    expect(validateNoteProp('   ', 'x', [])).toBe('empty_key');
    expect(validateNoteProp('Tags', 'x', [])).toBe('reserved_key');
    expect(validateNoteProp('PATH', 'x', [])).toBe('reserved_key');
    expect(validateNoteProp('Status', 'x', ['status'])).toBe('duplicate_key');
    expect(validateNoteProp('k'.repeat(NOTE_PROP_KEY_MAX_CHARS + 1), 'x', [])).toBe('key_too_long');
    expect(validateNoteProp('key', 'v'.repeat(NOTE_PROP_VALUE_MAX_CHARS + 1), [])).toBe('value_too_long');
    expect(validateNoteProp('key\u0007', 'x', [])).toBe('invalid_chars');
  });

  it('enforces the max count only for new keys, not while editing', () => {
    const full = Array.from({ length: NOTE_PROPS_MAX_COUNT }, (_, index) => `k${index}`);
    expect(validateNoteProp('overflow', 'x', full)).toBe('too_many');
    expect(validateNoteProp('k0', 'updated', full, { excludeKey: 'k0' })).toBeNull();
  });
});

describe('NoteCustomPropsEditor', () => {
  it('lists current props and adds a new pair through the inline form', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<NoteCustomPropsEditor noteId="note-props" value={{ status: 'draft' }} onChange={onChange} />);

    expect(screen.getByText('status')).toBeInTheDocument();
    expect(screen.getByText('draft')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '添加属性' }));
    fireEvent.change(screen.getByLabelText('属性名'), { target: { value: 'source' } });
    fireEvent.change(screen.getByLabelText('值'), { target: { value: 'lecture 3' } });
    // 添加表单展开后出现确认按钮（与展开入口同名）
    const confirmButtons = screen.getAllByRole('button', { name: '添加属性' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith({ status: 'draft', source: 'lecture 3' });
    });
  });

  it('blocks reserved keys with an inline error and does not call onChange', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<NoteCustomPropsEditor noteId="note-props" value={{}} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: '添加属性' }));
    fireEvent.change(screen.getByLabelText('属性名'), { target: { value: 'tags' } });
    fireEvent.change(screen.getByLabelText('值'), { target: { value: 'x' } });
    const confirmButtons = screen.getAllByRole('button', { name: '添加属性' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    expect(await screen.findByRole('alert')).toHaveTextContent('保留字');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('edits an existing value and deletes a property', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<NoteCustomPropsEditor noteId="note-props" value={{ status: 'draft', due: 'friday' }} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: '编辑属性 status' }));
    fireEvent.change(screen.getByLabelText('编辑属性 status 的值'), { target: { value: 'done' } });
    fireEvent.click(screen.getByRole('button', { name: '保存属性值' }));
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith({ status: 'done', due: 'friday' });
    });

    fireEvent.click(screen.getByRole('button', { name: '删除属性 due' }));
    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith({ status: 'draft' });
    });
  });

  it('surfaces backend save failures and keeps the form open', async () => {
    const onChange = vi.fn().mockRejectedValue(new Error('属性数量超出上限（最多 32 个）'));
    render(<NoteCustomPropsEditor noteId="note-props" value={{}} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: '添加属性' }));
    fireEvent.change(screen.getByLabelText('属性名'), { target: { value: 'status' } });
    const confirmButtons = screen.getAllByRole('button', { name: '添加属性' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    expect(await screen.findByRole('alert')).toHaveTextContent('属性数量超出上限');
    // 表单未收起，用户可以修正后重试
    expect(screen.getByLabelText('属性名')).toBeInTheDocument();
  });

  it('renders read-only without add or edit affordances', () => {
    render(<NoteCustomPropsEditor noteId="note-props" value={{ status: 'draft' }} readOnly onChange={vi.fn()} />);
    expect(screen.getByText('status')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '添加属性' })).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑属性 status' })).toBeNull();
  });

  it('preserves unsaved add/edit custom property drafts per noteId across note remounts without cross-note bleed', async () => {
    const serverA: Record<string, unknown> = { status: 'draft' };
    const serverB: Record<string, unknown> = { status: 'published' };
    const saveA = vi.fn(async (next: Record<string, unknown>) => {
      Object.assign(serverA, next);
    });
    const saveB = vi.fn(async (next: Record<string, unknown>) => {
      Object.assign(serverB, next);
    });

    const renderNoteA = () => (
      <NoteCustomPropsEditor key="note-a" noteId="note-a" value={{ ...serverA }} onChange={saveA} />
    );
    const renderNoteB = () => (
      <NoteCustomPropsEditor key="note-b" noteId="note-b" value={{ ...serverB }} onChange={saveB} />
    );

    // 1. Start adding a new key/value and editing an existing prop on note-a
    const { rerender } = render(renderNoteA());
    fireEvent.click(screen.getByRole('button', { name: '编辑属性 status' }));
    fireEvent.change(screen.getByLabelText('编辑属性 status 的值'), { target: { value: 'in-review' } });
    fireEvent.click(screen.getByRole('button', { name: '添加属性' }));
    fireEvent.change(screen.getByLabelText('属性名'), { target: { value: 'chapter' } });
    fireEvent.change(screen.getByLabelText('值'), { target: { value: 'Week 4' } });

    // 2. Switch to note-b (remount via key, matching NotesWorkspaceApp): note-b stays clean
    rerender(renderNoteB());
    expect(screen.queryByLabelText('属性名')).toBeNull();
    expect(screen.queryByLabelText('编辑属性 status 的值')).toBeNull();
    expect(screen.getByText('published')).toBeInTheDocument();

    // 3. Switch back to note-a: both unsaved new pair and inline edit are intact
    rerender(renderNoteA());
    expect(screen.getByLabelText('属性名')).toHaveValue('chapter');
    expect(screen.getByLabelText('值')).toHaveValue('Week 4');
    expect(screen.getByLabelText('编辑属性 status 的值')).toHaveValue('in-review');

    // 4. Save the edited value and cancel the add form -> clears note-a draft cleanly
    fireEvent.click(screen.getByRole('button', { name: '保存属性值' }));
    await waitFor(() => {
      expect(saveA).toHaveBeenCalledWith({ status: 'in-review' });
    });
    expect(saveB).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '取消添加' }));
    expect(screen.queryByLabelText('属性名')).toBeNull();

    // Switching away and back after cancel/save stays clean
    rerender(renderNoteB());
    rerender(renderNoteA());
    expect(screen.queryByLabelText('属性名')).toBeNull();
    expect(screen.queryByLabelText('编辑属性 status 的值')).toBeNull();
  });

  it('blocks silent overwrite when an edited custom prop changes externally while closed, allowing use-latest or explicit overwrite', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const { rerender, unmount } = render(
      <NoteCustomPropsEditor noteId="note-concurrent-edit" value={{ k: 'v1', other: 'keep' }} onChange={onChange} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '编辑属性 k' }));
    fireEvent.change(screen.getByLabelText('编辑属性 k 的值'), { target: { value: 'local draft' } });

    // Panel closes while background sync updates k -> remote v2
    unmount();

    const reopened = render(
      <NoteCustomPropsEditor noteId="note-concurrent-edit" value={{ k: 'remote v2', other: 'keep' }} onChange={onChange} />,
    );

    // Conflict detected immediately on reopen and blocked on save attempt
    expect(await screen.findByRole('alert')).toHaveTextContent('remote v2');
    expect(notifyMock).toHaveBeenCalledWith('warning', expect.stringContaining('remote v2'));

    fireEvent.click(screen.getByRole('button', { name: '保存属性值' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText('编辑属性 k 的值')).toHaveValue('local draft');

    // Option 1: explicitly confirm overwrite -> writes local draft while preserving unrelated props
    fireEvent.click(screen.getByRole('button', { name: '确认覆盖' }));
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith({ k: 'local draft', other: 'keep' });
    });

    // Now test Option 2: adopt latest external value
    onChange.mockClear();
    reopened.rerender(
      <NoteCustomPropsEditor noteId="note-concurrent-edit" value={{ k: 'v2', other: 'keep' }} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '编辑属性 k' }));
    fireEvent.change(screen.getByLabelText('编辑属性 k 的值'), { target: { value: 'stale draft' } });
    reopened.rerender(
      <NoteCustomPropsEditor noteId="note-concurrent-edit" value={{ k: 'remote v3', other: 'keep' }} onChange={onChange} />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('remote v3');

    fireEvent.click(screen.getByRole('button', { name: '采用最新值' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('编辑属性 k 的值')).toBeNull();
    expect(screen.getByText('remote v3')).toBeInTheDocument();
    void rerender;
  });

  it('blocks silent overwrite when a newly drafted key is created externally with a different value before save', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <NoteCustomPropsEditor noteId="note-concurrent-add" value={{}} onChange={onChange} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '添加属性' }));
    fireEvent.change(screen.getByLabelText('属性名'), { target: { value: 'reviewer' } });
    fireEvent.change(screen.getByLabelText('值'), { target: { value: 'local alice' } });

    // External sync preemptively creates `reviewer` with a different value
    rerender(
      <NoteCustomPropsEditor noteId="note-concurrent-add" value={{ reviewer: 'remote bob' }} onChange={onChange} />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('remote bob');
    const confirmButtons = screen.getAllByRole('button', { name: '添加属性' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    expect(onChange).not.toHaveBeenCalled();

    // Explicit overwrite saves user's draft value
    fireEvent.click(screen.getByRole('button', { name: '确认覆盖' }));
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith({ reviewer: 'local alice' });
    });
  });
});
