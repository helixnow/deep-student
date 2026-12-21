import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoteLearningRelations } from '../NoteLearningRelations';
import type { NoteRelation, NoteRelationsService } from '../../noteRelations';

afterEach(cleanup);
const relation: NoteRelation = { id: 'rel_a', note_id: 'note_a', block_id: null, type: 'source', resource_id: 'res_pdf', locator: { type: 'page', value: 5 }, revision: 7,
  invalidated_at: null, created_at: 'now', updated_at: 'now', reference: { resource_exists: true, locator_exists: true } };
function serviceFor(rows: NoteRelation[] = []): NoteRelationsService {
  return { list: vi.fn().mockResolvedValue(rows), put: vi.fn().mockResolvedValue(relation), delete: vi.fn().mockResolvedValue(true), referenceStatus: vi.fn().mockResolvedValue(relation.reference) };
}
describe('independent relations UI', () => {
  it('writes typed resource refs, keeps failed edits, and deletes using the displayed revision', async () => {
    const service = serviceFor([relation]);
    const view = render(<NoteLearningRelations noteId="note_a" service={service} />);
    fireEvent.click(await screen.findByRole('button', { name: '编辑关系' }));
    fireEvent.change(screen.getByLabelText('PDF 页码'), { target: { value: '12' } });
    vi.mocked(service.put).mockRejectedValueOnce({ type: 'Conflict', message: 'notes.relation_conflict' });
    fireEvent.click(screen.getByRole('button', { name: '保存关系' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('notes.relation_conflict');
    expect(screen.getByLabelText('PDF 页码')).toHaveValue(12);
    expect(service.put).toHaveBeenCalledWith({ id: 'rel_a', note_id: 'note_a', block_id: null, type: 'source', resource_id: 'res_pdf', locator: { type: 'page', value: 12 }, expected_revision: 7 });
    fireEvent.click(screen.getByRole('button', { name: '解除关系' }));
    await waitFor(() => expect(service.delete).toHaveBeenCalledWith('rel_a', 7));
    view.rerender(<NoteLearningRelations noteId="note_b" service={service} />);
    fireEvent.click(await screen.findByRole('button', { name: '添加关联' }));
    await waitFor(() => expect(screen.getByLabelText('PDF 页码')).toHaveValue(null));
  });
  it('ignores late old-note loads and keeps invalid references visible', async () => {
    let resolve!: (rows: NoteRelation[]) => void;
    const service = serviceFor([{ ...relation, resource_id: 'missing_target', invalidated_at: 'then' }]);
    vi.mocked(service.list).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const view = render(<NoteLearningRelations noteId="note_a" service={service} />);
    view.rerender(<NoteLearningRelations noteId="note_b" service={service} />);
    await screen.findByText('资源或定位目标已失效');
    await act(async () => resolve([relation]));
    expect(screen.queryByText(/res_pdf/)).toBeNull();
    expect(screen.getByRole('button', { name: '打开关联资源' })).toBeDisabled();
  });
  it('creates card and mistake locators without writing scalar note properties', async () => {
    const service = serviceFor();
    render(<NoteLearningRelations noteId="note_a" service={service} />);
    fireEvent.click(await screen.findByRole('button', { name: '添加关联' }));
    await waitFor(() => expect(screen.getByLabelText('关系类型')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('关系类型'), { target: { value: 'card' } });
    fireEvent.change(screen.getByLabelText('资源 ID（卡片填文档 ID）'), { target: { value: 'doc_a' } });
    fireEvent.change(screen.getByLabelText('卡片 ID'), { target: { value: 'card_a' } });
    fireEvent.click(screen.getByRole('button', { name: '保存关系' }));
    await waitFor(() => expect(service.put).toHaveBeenCalledWith(expect.objectContaining({ type: 'card', resource_id: 'doc_a', locator: { type: 'card', value: 'card_a' }, expected_revision: null })));
    // 保存后表单收起（Notion 式），再次添加需重新展开
    await waitFor(() => expect(screen.getByRole('button', { name: '添加关联' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '添加关联' }));
    fireEvent.change(screen.getByLabelText('关系类型'), { target: { value: 'mistake' } });
    fireEvent.change(screen.getByLabelText('资源 ID（卡片填文档 ID）'), { target: { value: 'res_exam' } });
    fireEvent.change(screen.getByLabelText('题目 ID'), { target: { value: 'q_a' } });
    fireEvent.click(screen.getByRole('button', { name: '保存关系' }));
    await waitFor(() => expect(service.put).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'mistake', resource_id: 'res_exam', locator: { type: 'question', value: 'q_a' } })));
  });
});

describe('learning link reload and stale actions', () => {
  it('shows a retry instead of a false empty list if the first read fails', async () => {
    const service = serviceFor([relation]);
    vi.mocked(service.list).mockRejectedValueOnce(new Error('offline'));
    render(<NoteLearningRelations noteId="note_a" service={service} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.queryByText('尚未关联学习资源')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText(/第 5 页/);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not open a still-valid PDF when its relation was removed while checking the locator', async () => {
    const service = serviceFor([relation]);
    let finish!: () => void;
    vi.mocked(service.referenceStatus).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(relation.reference);
    }));
    render(<NoteLearningRelations noteId="note_a" service={service} />);
    fireEvent.click(await screen.findByRole('button', { name: '打开关联资源' }));
    vi.mocked(service.list).mockResolvedValue([]);
    await act(async () => finish());
    await screen.findByText('尚未关联学习资源');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('retains the failed draft and prevents stale resubmission until the current row is selected', async () => {
    const service = serviceFor([relation]);
    render(<NoteLearningRelations noteId="note_a" service={service} />);
    fireEvent.click(await screen.findByRole('button', { name: '编辑关系' }));
    fireEvent.change(screen.getByLabelText('PDF 页码'), { target: { value: '13' } });
    vi.mocked(service.list).mockResolvedValue([{ ...relation, revision: 8, locator: { type: 'page', value: 6 } }]);
    vi.mocked(service.put).mockRejectedValueOnce(new Error('notes.relation_conflict'));
    fireEvent.click(screen.getByRole('button', { name: '保存关系' }));
    await screen.findByText(/第 6 页/);
    expect(screen.getByLabelText('PDF 页码')).toHaveValue(13);
    expect(screen.getByRole('button', { name: '保存关系' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '取消编辑关系' }));
    fireEvent.click(screen.getByRole('button', { name: '编辑关系' }));
    expect(screen.getByLabelText('PDF 页码')).toHaveValue(6);
    fireEvent.click(screen.getByRole('button', { name: '保存关系' }));
    await waitFor(() => expect(service.put).toHaveBeenLastCalledWith(expect.objectContaining({ expected_revision: 8 })));
  });
});
