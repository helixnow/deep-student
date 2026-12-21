import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
const { invoke, list } = vi.hoisted(() => ({ invoke: vi.fn(), list: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/dstu', () => ({ dstu: { list } }));
import { NoteRelationTargetPicker } from '../NoteRelationTargetPicker';
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('relation picker uses actual resource identities', () => {
  it('chooses a PDF by title but returns its VFS resource ID', async () => {
    list.mockResolvedValue({ ok: true, value: [{ id: 'file_pdf', resourceId: 'res_pdf', name: '教材.pdf', previewType: 'pdf' }] });
    const choose = vi.fn();
    render(<NoteRelationTargetPicker type="source" onChoose={choose} />);
    fireEvent.click(screen.getByRole('button', { name: '从资源库选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '教材.pdf' }));
    expect(list).toHaveBeenCalledWith('/', expect.objectContaining({ typeFilter: 'file' }));
    expect(list).toHaveBeenCalledWith('/', expect.objectContaining({ typeFilter: 'textbook' }));
    expect(choose).toHaveBeenCalledWith('res_pdf', '1', '教材.pdf');
  });
  it('uses library card documentId and persisted card ID', async () => {
    invoke.mockResolvedValue({ items: [{ id: 'card_a', documentId: 'doc_a', front: '导数定义' }], total: 1 });
    const choose = vi.fn();
    render(<NoteRelationTargetPicker type="card" onChoose={choose} />);
    fireEvent.click(screen.getByRole('button', { name: '从资源库选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '导数定义' }));
    expect(invoke).toHaveBeenCalledWith('list_anki_library_cards', { request: { search: '', page: 1, pageSize: 30 } });
    expect(choose).toHaveBeenCalledWith('doc_a', 'card_a', '导数定义');
  });
  it('lists questions using exam source ID but stores the exam resource ID', async () => {
    list.mockResolvedValue({ ok: true, value: [{ id: 'exam_a', resourceId: 'res_exam', name: '错题集' }] });
    invoke.mockResolvedValue({ questions: [{ id: 'q_a', content: '积分题', question_label: '1' }], total: 1 });
    const choose = vi.fn();
    render(<NoteRelationTargetPicker type="mistake" onChoose={choose} />);
    fireEvent.click(screen.getByRole('button', { name: '从资源库选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '错题集' }));
    expect(list).toHaveBeenCalledWith('/', expect.objectContaining({ typeFilter: 'exam' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('qbank_list_questions', { request: { exam_id: 'exam_a', filters: {}, page: 1, page_size: 30 } }));
    fireEvent.click(await screen.findByRole('button', { name: '1 积分题' }));
    expect(choose).toHaveBeenCalledWith('res_exam', 'q_a', '1 积分题');
  });
});

it('detaches a previous selection when changing search and keeps Escape inside the picker', async () => {
  const { NoteLearningRelations } = await import('../NoteLearningRelations');
  const service = { list: vi.fn().mockResolvedValue([]), put: vi.fn(), delete: vi.fn(), referenceStatus: vi.fn() };
  list.mockResolvedValue({ ok: true, value: [{ id: 'file_pdf', resourceId: 'res_pdf', name: '教材.pdf' }] });
  const parent = vi.fn();
  render(<div onKeyDown={parent}><NoteLearningRelations noteId="note_a" service={service} /></div>);
  await waitFor(() => expect(screen.getByRole('button', { name: '添加关联' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '添加关联' }));
  const toggle = screen.getByRole('button', { name: '从资源库选择' });
  fireEvent.click(toggle);
  fireEvent.click(await screen.findByRole('button', { name: '教材.pdf' }));
  const save = screen.getByRole('button', { name: '保存关系' });
  expect(save).toBeEnabled();
  fireEvent.click(toggle);
  expect(save).toBeDisabled();
  list.mockResolvedValue({ ok: true, value: [] });
  const search = screen.getByLabelText('查找关联资源');
  fireEvent.change(search, { target: { value: '没有结果' } });
  expect(save).toBeDisabled();
  await screen.findByText('没有匹配的资源');
  expect(screen.getByLabelText('资源 ID（卡片填文档 ID）')).toHaveValue('');
  fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
  expect(search).toBeInTheDocument();
  parent.mockClear();
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(parent).not.toHaveBeenCalled();
  expect(toggle).toHaveFocus();
  expect(search).not.toBeInTheDocument();
  expect(service.put).not.toHaveBeenCalled();
});

it('retries the same resource query in place after an error', async () => {
  invoke.mockResolvedValue({ items: [], total: 0 });
  const choose = vi.fn();
  render(<NoteRelationTargetPicker type="card" onChoose={choose} />);
  fireEvent.click(screen.getByRole('button', { name: '从资源库选择' }));
  await screen.findByText('没有匹配的资源');
  invoke.mockRejectedValueOnce(new Error('offline'));
  const input = screen.getByLabelText('查找关联资源');
  fireEvent.change(input, { target: { value: 'Algebra' } });
  expect(await screen.findByRole('alert')).toHaveTextContent('offline');
  invoke.mockResolvedValueOnce({ items: [{ id: 'c1', documentId: 'd1', front: 'Algebra I' }], total: 1 });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(input).toHaveValue('Algebra');
  fireEvent.click(await screen.findByRole('button', { name: 'Algebra I' }));
  expect(choose).toHaveBeenCalledWith('d1', 'c1', 'Algebra I');
});
