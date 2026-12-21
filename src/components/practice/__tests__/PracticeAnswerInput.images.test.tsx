import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { parseImageAnswerEnvelope, type Question, type QuestionImage } from '@/api/questionBankApi';
import { PracticeAnswerInput } from '../PracticeAnswerInput';
import { AnswerImageStrip } from '@/components/question-types/AnswerImageStrip';

const mocks = vi.hoisted(() => ({ upload: vi.fn(), fetch: vi.fn(), notify: vi.fn() }));
vi.mock('@/components/question-types/imageAnswerUpload', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/question-types/imageAnswerUpload')>(),
  uploadImageAnswerImage: mocks.upload,
  fetchImageAnswerDataUrl: mocks.fetch,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));
vi.mock('@/features/chat/components/renderers', () => ({ MarkdownRenderer: () => null }));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

const image = (id: string, hash = 'a'): QuestionImage => ({
  id, hash: hash.repeat(64), name: id + '.png', mime: 'image/png',
});

it('does not reuse a preview or a cached URL for a different image with the same attachment ID', async () => {
  const original = image('file_same');
  const updated = image('file_same', 'b');
  mocks.fetch.mockResolvedValueOnce('data:image/png;base64,QUFB').mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce('data:image/png;base64,QkJC');
  const view = render(<AnswerImageStrip images={[original]} readOnly />);
  fireEvent.click(await screen.findByRole('button', { name: original.name }));
  expect(screen.getAllByRole('img')).toHaveLength(2);
  view.rerender(<AnswerImageStrip images={[updated]} readOnly />);
  expect(screen.queryByRole('img')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: /重试.*file_same/ }));
  expect(await screen.findByRole('img')).toHaveAttribute('src', 'data:image/png;base64,QkJC');
  expect(mocks.fetch).toHaveBeenLastCalledWith(updated);
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
});

it('retries only the selected image and keeps focus on its preview after recovery', async () => {
  const images = [image('file_one'), image('file_two')];
  mocks.fetch.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    .mockResolvedValue('data:image/png;base64,QUFB');
  const remove = vi.fn();
  render(<AnswerImageStrip images={images} onRemove={remove} />);
  const retry = await screen.findByRole('button', { name: /重试.*file_two/ });
  retry.focus();
  fireEvent.click(retry);
  const preview = await screen.findByRole('button', { name: images[1].name });
  expect(preview).toHaveFocus();
  expect(screen.getByRole('button', { name: /重试.*file_one/ })).toBeEnabled();
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(mocks.fetch).toHaveBeenLastCalledWith(images[1]);
  fireEvent.click(preview);
  expect(preview).toHaveAttribute('aria-expanded', 'true');
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /移除图片.*file_two/ }));
  expect(remove).toHaveBeenCalledWith(images[1].id);
});

it('retains multiple fast uploads and all blank answers after an interrupted third upload', async () => {
  mocks.upload.mockResolvedValueOnce(image('file_first')).mockResolvedValueOnce(image('file_second'))
    .mockRejectedValueOnce(new Error('offline'));
  mocks.fetch.mockResolvedValue('data:image/png;base64,QUFB');
  const question: Question = { id: 'q', questionLabel: '1', content: '___ + ___', questionType: 'fill_blank' };
  let answer = '';
  function Input() {
    const [value, setValue] = useState('["甲","乙"]');
    answer = value;
    return <PracticeAnswerInput question={question} value={value} onChange={setValue} />;
  }
  const view = render(<Input />);
  const picker = view.container.querySelector('input[type="file"]')!;
  const files = ['one', 'two', 'three'].map(name => new File([name], name + '.png', { type: 'image/png' }));
  fireEvent.change(picker, { target: { files } });
  await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('error', 'offline'));
  expect(parseImageAnswerEnvelope(answer)?.images.map(item => item.id)).toEqual(['file_first', 'file_second']);
  const blanks = screen.getAllByRole('textbox');
  expect(blanks).toHaveLength(2);
  expect(blanks[1]).toHaveValue('乙');
  fireEvent.change(blanks[1], { target: { value: '丙' } });
  expect(parseImageAnswerEnvelope(answer)?.text).toBe('["甲","丙"]');
  expect(screen.queryByText(/\["甲"/)).toBeNull();
});
