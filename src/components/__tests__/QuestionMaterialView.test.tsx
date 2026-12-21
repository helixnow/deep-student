import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, loadQuestionImageUrlsMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  loadQuestionImageUrlsMock: vi.fn(async (imgs: Array<{ id: string }>) =>
    Object.fromEntries(imgs.map((img) => [img.id, `blob:${img.id}`])),
  ),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock('@/components/questionImageLoader', () => ({
  QUESTION_IMAGE_LOAD_ERROR: '__error__',
  loadQuestionImageUrls: (imgs: Array<{ id: string }>) => loadQuestionImageUrlsMock(imgs),
}));

import {
  QuestionMaterialView,
  buildDisplayGroups,
  shouldRenderMaterialHeader,
} from '../QuestionMaterialView';
import type { Question, QuestionMaterial } from '@/api/questionBankApi';

afterEach(() => {
  cleanup();
  invokeMock.mockReset();
  loadQuestionImageUrlsMock.mockClear();
});

const material: QuestionMaterial = {
  id: 'qmat_1',
  content: '共享文章：数据并行训练通过多卡分摊批次。',
  images: [],
  source_refs: [{ source_id: 'src_1', page: 1 }],
  version: 3,
};

describe('QuestionMaterialView', () => {
  it('renders shared material content before the question body', () => {
    render(<QuestionMaterialView materials={[material]} />);
    expect(screen.getByText(/共享文章：数据并行训练/)).toBeInTheDocument();
    expect(screen.getByText(/src_1/)).toBeInTheDocument();
  });

  it('saves edits with the material version for OCC and reports the updated material', async () => {
    invokeMock.mockResolvedValue({ ...material, content: '更新后的材料', version: 4 });
    const onUpdated = vi.fn();

    render(<QuestionMaterialView materials={[material]} mode="edit" onUpdated={onUpdated} />);
    fireEvent.click(screen.getByRole('button', { name: /编辑材料/ }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), {
      target: { value: '更新后的材料' },
    });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('qbank_update_material', {
      materialId: 'qmat_1',
      content: '更新后的材料',
      expectedVersion: 3,
    }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({
      id: 'qmat_1',
      version: 4,
    })));
  });

  it('keeps the draft and warns instead of overwriting on version conflict', async () => {
    invokeMock.mockRejectedValue(new Error('material version conflict'));

    render(<QuestionMaterialView materials={[material]} mode="edit" />);
    fireEvent.click(screen.getByRole('button', { name: /编辑材料/ }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), {
      target: { value: '我的新版本' },
    });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/重新载入/);
    expect(screen.getByLabelText('编辑共享材料')).toHaveValue('我的新版本');
  });

  // Rust and Host both reject qbank_update_material with a plain AppError object;
  // `String(err)` turned it into "[object Object]", so the conflict hint never showed.
  it('RF-W09-material-conflict-apperror-message: an AppError CONFLICT rejection shows the version-conflict hint', async () => {
    invokeMock.mockRejectedValue({
      error_type: 'Validation',
      message: 'CONFLICT: 材料版本已变化或材料不存在',
      details: null,
    });

    render(<QuestionMaterialView materials={[material]} mode="edit" />);
    fireEvent.click(screen.getByRole('button', { name: /编辑材料/ }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), {
      target: { value: '我的新版本' },
    });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('材料已被其他修改更新，请重新载入后再保存（你的草稿仍在）。');
    expect(alert).not.toHaveTextContent('[object Object]');
    expect(screen.getByLabelText('编辑共享材料')).toHaveValue('我的新版本');
  });

  it('RF-W09-material-conflict-apperror-message: other AppError rejections show the backend message', async () => {
    invokeMock.mockRejectedValue({ error_type: 'Database', message: '数据库已锁定', details: null });

    render(<QuestionMaterialView materials={[material]} mode="edit" />);
    fireEvent.click(screen.getByRole('button', { name: /编辑材料/ }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), {
      target: { value: '我的新版本' },
    });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('数据库已锁定');
  });

  it('never discards unsaved edits when the parent refreshes a newer material version', () => {
    const { rerender } = render(<QuestionMaterialView materials={[material]} mode="edit" />);
    fireEvent.click(screen.getByRole('button', { name: /编辑材料/ }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), {
      target: { value: '我的未保存草稿' },
    });

    rerender(
      <QuestionMaterialView
        materials={[{ ...material, content: '其他设备的新内容', version: 4 }]}
        mode="edit"
      />,
    );

    expect(screen.getByLabelText('编辑共享材料')).toHaveValue('我的未保存草稿');
  });

  it('follows external updates while the draft is still pristine', () => {
    const { rerender } = render(<QuestionMaterialView materials={[material]} mode="edit" />);
    fireEvent.click(screen.getByRole('button', { name: /编辑材料/ }));

    rerender(
      <QuestionMaterialView
        materials={[{ ...material, content: '其他设备的新内容', version: 4 }]}
        mode="edit"
      />,
    );

    expect(screen.getByLabelText('编辑共享材料')).toHaveValue('其他设备的新内容');
  });

  it('pins both versions to the draft and reloads the actual passage only on request', async () => {
    const question: Question = { id: 'q1', updatedAt: 'v1', content: 'question', questionType: 'other', questionLabel: '1' };
    const onUpdated = vi.fn();
    const props = { question, mode: 'edit' as const, onUpdated };
    const { rerender } = render(<QuestionMaterialView {...props} materials={[material]} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    const input = screen.getByLabelText('编辑共享材料');
    fireEvent.change(input, { target: { value: 'local' } });
    const external = { ...material, content: 'new passage', version: 4 };
    rerender(<QuestionMaterialView {...props} materials={[external]} question={{ ...question, updatedAt: 'v2' }} />);
    invokeMock.mockRejectedValueOnce({ message: 'CONFLICT: changed' });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/重新载入/);
    expect(invokeMock).toHaveBeenCalledWith('qbank_update_question', { request: {
      question_id: 'q1', params: { expected_updated_at: 'v1' },
      material_edit: { id: material.id, expected_version: 3, content: 'local' },
    } });
    expect(input).toHaveValue('local');
    expect(onUpdated).not.toHaveBeenCalled();
    invokeMock.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: '重新载入' }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('qbank_get_question', { questionId: 'q1' }));
    expect(input).toHaveValue('local');
    const latest = { ...external, content: 'actual latest', version: 5 };
    invokeMock.mockResolvedValueOnce({ id: 'q1', updated_at: 'v2', materials: [latest] });
    fireEvent.click(screen.getByRole('button', { name: '重新载入' }));
    await waitFor(() => expect(input).toHaveValue('actual latest'));
    expect(input).toHaveFocus();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it('opens a collapsed material for editing, preserves its draft on collapse, and restores focus', () => {
    render(<QuestionMaterialView materials={[material]} mode="edit" />);
    const toggle = screen.getByRole('button', { name: '共享材料' });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    const input = screen.getByLabelText('编辑共享材料');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'still here' } });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(screen.getByLabelText('编辑共享材料')).toHaveValue('still here');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByRole('button', { name: '编辑材料' })).toHaveFocus();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('keeps the standalone edit version while dirty and ignores late responses and stale refreshes', async () => {
    let resolve!: (value: QuestionMaterial) => void;
    invokeMock.mockReturnValueOnce(new Promise<QuestionMaterial>(done => { resolve = done; }));
    const onUpdated = vi.fn();
    const props = { mode: 'edit' as const, onUpdated };
    const { rerender } = render(<QuestionMaterialView {...props} materials={[material]} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    const input = screen.getByLabelText('编辑共享材料');
    fireEvent.change(input, { target: { value: 'local' } });
    const save = screen.getByRole('button', { name: '保存' });
    fireEvent.click(save);
    fireEvent.click(save);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(input).toHaveAttribute('readonly');
    rerender(<QuestionMaterialView {...props} materials={[{ ...material, content: 'latest', version: 5 }]} />);
    await act(async () => resolve({ ...material, content: 'local', version: 4 }));
    expect(screen.getByText('latest')).toBeInTheDocument();
    rerender(<QuestionMaterialView {...props} materials={[{ ...material }]} />);
    expect(screen.getByText('latest')).toBeInTheDocument();
  });

  it('rejects a receipt for a different material instead of replacing this editor or calling onUpdated', async () => {
    const onUpdated = vi.fn();
    invokeMock.mockResolvedValueOnce({ ...material, id: 'another', version: 4, content: 'local' });
    render(<QuestionMaterialView materials={[material]} mode="edit" onUpdated={onUpdated} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    const input = screen.getByLabelText('编辑共享材料');
    fireEvent.change(input, { target: { value: 'local' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(input).toHaveValue('local');
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it('separates successful persistence from a failed parent refresh and retries just the refresh', async () => {
    const onUpdated = vi.fn().mockRejectedValueOnce(new Error('internal failure')).mockResolvedValueOnce(undefined);
    invokeMock.mockResolvedValueOnce({ ...material, content: 'saved passage', version: 4 });
    render(<QuestionMaterialView materials={[material]} mode="edit" onUpdated={onUpdated} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), { target: { value: 'saved passage' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).not.toHaveTextContent('internal failure');
    expect(screen.getByText('saved passage')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(onUpdated).toHaveBeenCalledTimes(2);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('renders the selected historical snapshot even when the previous one had a higher version', () => {
    const { rerender } = render(<QuestionMaterialView materials={[{ ...material, version: 9, content: 'newer' }]} />);
    rerender(<QuestionMaterialView materials={[material]} />);
    expect(screen.getByText(/共享文章：数据并行训练/)).toBeInTheDocument();
    expect(screen.queryByText('newer')).toBeNull();
  });

  it('retains another dirty material when one of several editors is cancelled', () => {
    const onDirtyChange = vi.fn();
    render(<QuestionMaterialView materials={[material, { ...material, id: 'second' }]} mode="edit" onDirtyChange={onDirtyChange} />);
    for (const button of screen.getAllByRole('button', { name: '编辑材料' })) fireEvent.click(button);
    for (const input of screen.getAllByRole('textbox')) fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.click(screen.getAllByRole('button', { name: '取消' })[0]);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('confirms a lost response by reading the same question and the exact next revision', async () => {
    const question: Question = { id: 'q1', updatedAt: 'rev', content: 'question', questionType: 'other', questionLabel: '1' };
    const next = { ...material, version: 4, content: 'saved' };
    invokeMock.mockRejectedValueOnce(new Error('disconnected'))
      .mockResolvedValueOnce({ id: 'q1', updated_at: 'rev', materials: [next] });
    const onUpdated = vi.fn();
    render(<QuestionMaterialView materials={[material]} question={question} mode="edit" onUpdated={onUpdated} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), { target: { value: 'saved' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(next));
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(['qbank_update_question', 'qbank_get_question']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not move focus away from the question when a material reply arrives late', async () => {
    let accept!: (value: QuestionMaterial) => void;
    invokeMock.mockReturnValueOnce(new Promise(done => { accept = done; }));
    render(<><QuestionMaterialView materials={[material]} mode="edit" /><input aria-label="Question" /></>);
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), { target: { value: 'saved' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const questionInput = screen.getByLabelText('Question');
    questionInput.focus();
    await act(async () => accept({ ...material, content: 'saved', version: 4 }));
    expect(questionInput).toHaveFocus();
  });

  it('hides answer/source material images before reveal and displays answer images when canRevealAnswer=true (case-insensitive)', async () => {
    const materialWithRoles: QuestionMaterial = {
      ...material,
      id: 'qmat_roles',
      images: [
        { id: 'img_mat', name: 'stem-diagram.png', mime: 'image/png', hash: 'h1', role: 'material' },
        { id: 'img_ans', name: 'answer-plot.png', mime: 'image/png', hash: 'h2', role: 'Answer' as never },
        { id: 'img_src', name: 'raw-page.png', mime: 'image/png', hash: 'h3', role: 'Source' as never },
      ],
    };

    const { rerender } = render(<QuestionMaterialView materials={[materialWithRoles]} />);
    await waitFor(() => expect(screen.getByAltText('stem-diagram.png')).toBeInTheDocument());
    expect(screen.queryByAltText('answer-plot.png')).toBeNull();
    expect(screen.queryByAltText('raw-page.png')).toBeNull();

    rerender(<QuestionMaterialView materials={[materialWithRoles]} canRevealAnswer />);
    await waitFor(() => expect(screen.getByAltText('answer-plot.png')).toBeInTheDocument());
    expect(screen.getByAltText('stem-diagram.png')).toBeInTheDocument();
    expect(screen.queryByAltText('raw-page.png')).toBeNull();
  });
});

describe('material grouping helpers', () => {
  const q = (
    id: string,
    groupId: string | null,
    materials: QuestionMaterial[] = [],
  ): Pick<Question, 'id' | 'groupId' | 'groupLabel' | 'materials'> => ({
    id,
    groupId,
    groupLabel: groupId ? '阅读理解一' : null,
    materials,
  });

  it('renders material once per contiguous group', () => {
    expect(shouldRenderMaterialHeader(q('q1', 'g1', [material]), null)).toBe(true);
    expect(shouldRenderMaterialHeader(q('q2', 'g1', [material]), q('q1', 'g1', [material]))).toBe(false);
    expect(shouldRenderMaterialHeader(q('q3', 'g2', [material]), q('q2', 'g1', [material]))).toBe(true);
    // 独立题各自展示
    expect(shouldRenderMaterialHeader(q('q4', null, [material]), q('q3', null, [material]))).toBe(true);
  });

  it('builds stable display groups without guessing membership across non-contiguous ids', () => {
    const groups = buildDisplayGroups([
      q('q1', 'g1', [material]),
      q('q2', 'g1'),
      q('q3', null),
      q('q4', 'g1'),
    ]);

    expect(groups.map((group) => group.key)).toEqual(['g1', 'question:q3', 'g1']);
    expect(groups[0].questionIds).toEqual(['q1', 'q2']);
    expect(groups[0].materials).toEqual([material]);
    expect(groups[2].questionIds).toEqual(['q4']);
  });
});
