import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Question, QuestionImage } from '@/api/questionBankApi';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { QuestionBankEditor } from './QuestionBankEditor';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => undefined }));
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

afterEach(() => {
  cleanup();
  invoke.mockReset();
});

const owner = { examId: 'exam_1', viewInstanceId: 'images' };
const photo: QuestionImage = { id: 'att_photo', name: 'photo.jpg', mime: 'image/jpeg', hash: '' };

function editor(images: QuestionImage[], width = 1280, id = 'q1') {
  const question: Question = {
    id, content: 'Read the chart', questionLabel: id, questionType: 'short_answer', status: 'new', images,
  };
  return (
    <ContainerSizeProvider width={width}>
      <QuestionBankEditor sessionId={owner.examId} practiceSessionOwner={owner} showTimer={false}
        questions={[question]} />
    </ContainerSizeProvider>
  );
}

describe('QuestionBankEditor question images', () => {
  it.each([390, 1280])('reloads a photo when its fingerprint is restored at width %i', async (width) => {
    const hash = 'a'.repeat(64);
    invoke.mockImplementation(async (command, args) => command === 'vfs_get_attachment_content'
      ? { found: true, content: args.expectedImageHash === hash ? 'bmV3' : 'b2xk' }
      : []);
    const view = render(editor([photo], width));
    expect(await screen.findByAltText(photo.name)).toHaveAttribute('src', 'data:image/jpeg;base64,b2xk');

    view.rerender(editor([{ ...photo, hash }], width));
    expect(screen.queryByAltText(photo.name)).toBeNull();
    expect(await screen.findByAltText(photo.name)).toHaveAttribute('src', 'data:image/jpeg;base64,bmV3');
    expect(invoke).toHaveBeenCalledWith('vfs_get_attachment_content', {
      attachmentId: photo.id, expectedImageHash: hash,
    });
  });

  it('keeps a reused photo visible when loading a new figure into a full cache', async () => {
    const figures = Array.from({ length: 50 }, (_, i) => ({ ...photo, id: 'file_' + i, name: i + '.jpg' }));
    invoke.mockResolvedValue({ found: true, content: 'eA==' });
    const view = render(editor(figures.slice(0, 10)));
    await screen.findByAltText('0.jpg');
    for (let start = 10; start < figures.length; start += 10) {
      view.rerender(editor(figures.slice(start, start + 10), 1280, 'q' + start));
      await screen.findByAltText(figures[start].name);
    }

    view.rerender(editor([figures[0], photo], 1280, 'q_final'));
    await screen.findByAltText(photo.name);
    expect(screen.getByAltText('0.jpg')).toHaveAttribute('src', 'data:image/jpeg;base64,eA==');
    expect(invoke.mock.calls.filter(([, args]) => args?.attachmentId === 'file_0')).toHaveLength(1);
  });

  it('shows manual uploads inline and only reads the original paper when expanded in practice', async () => {
    invoke.mockResolvedValue({ found: true, content: 'eA==' });
    render(editor([
      photo,
      { ...photo, id: 'file_paper', name: 'original.jpg', role: 'source' },
      { ...photo, id: 'att_answer', name: 'answer.jpg', role: 'answer' },
    ]));
    await screen.findByAltText(photo.name);
    const requested = () => invoke.mock.calls.filter(([cmd]) => cmd === 'vfs_get_attachment_content')
      .map(([, args]) => args.attachmentId);
    expect(requested()).toEqual([photo.id]);
    fireEvent.click(screen.getByRole('button', { name: /原始试卷图片/ }));
    await screen.findByAltText('original.jpg');
    expect(requested()).toEqual([photo.id, 'file_paper']);
    expect(screen.queryByAltText('answer.jpg')).toBeNull();
  });
});

it('retries just the failed image in place after read and decode errors, retaining the requested hash', async () => {
  const hash = 'f'.repeat(64);
  let reads = 0;
  invoke.mockImplementation(async (command, args) => {
    if (command !== 'vfs_get_attachment_content') return [];
    if (args.attachmentId !== photo.id) return { found: true, content: 'b2s=' };
    if (++reads === 1) return { found: false };
    return { found: true, content: 'cGhvdG8=' };
  });
  render(editor([{ ...photo, hash }, { ...photo, id: 'att_other', name: 'other.jpg' }]));
  await screen.findByAltText('other.jpg');
  fireEvent.click(await screen.findByRole('button', { name: '重试 photo.jpg' }));
  fireEvent.error(await screen.findByAltText(photo.name));
  fireEvent.click(await screen.findByRole('button', { name: '重试 photo.jpg' }));
  expect(await screen.findByAltText(photo.name)).toHaveAttribute('src', 'data:image/jpeg;base64,cGhvdG8=');
  expect(reads).toBe(3);
  const photos = invoke.mock.calls.filter(([, args]) => args?.attachmentId === photo.id);
  expect(photos.every(([, args]) => args.expectedImageHash === hash)).toBe(true);
  expect(invoke.mock.calls.filter(([, args]) => args?.attachmentId === 'att_other')).toHaveLength(1);
});

it.each([360, 1280])('keeps whole papers opt-in and discards stale responses at width %i', async width => {
  let resolve!: (value: unknown) => void;
  const pending = new Promise(res => { resolve = res; });
  const read = vi.fn()
    .mockReturnValueOnce(pending)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([
      { pageIndex: 1, dataUrl: 'data:image/png;base64,YQ==' },
      { pageIndex: 3, dataUrl: 'data:image/png;base64,Yg==' },
    ])
    .mockResolvedValueOnce([]);
  invoke.mockImplementation(async (cmd, args) => cmd === 'qbank_get_source_images' ? read(args) : []);
  const view = render(editor([], width));
  const open = () => fireEvent.click(screen.getByRole('button', { name: /查看整卷图片/ }));
  expect(read).not.toHaveBeenCalled();
  open();
  expect(read).toHaveBeenCalledWith({ examId: 'exam_1' });
  view.rerender(editor([], width, 'q2'));
  resolve([{ pageIndex: 0, dataUrl: 'data:image/png;base64,c3RhbGU=' }]);
  open();
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  await screen.findByAltText('第 2 页');
  expect(screen.queryByAltText('第 1 页')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(screen.getByAltText('第 4 页')).toBeInTheDocument();
  expect(screen.queryByAltText('第 2 页')).toBeNull();
  open();
  expect(screen.queryByAltText('第 4 页')).toBeNull();
  open();
  expect(await screen.findByText('该题目集没有原始导入图片')).toBeInTheDocument();
});

it('keeps two versions of a reused crop id separate in one question and after navigation', async () => {
  const first = { ...photo, id: 'img_crop', name: 'first.png', hash: 'a'.repeat(64) };
  const second = { ...first, name: 'second.png', hash: 'b'.repeat(64) };
  invoke.mockImplementation(async (command, args) => command === 'vfs_get_attachment_content'
    ? { found: true, content: args.expectedImageHash === first.hash ? 'YQ==' : 'Yg==' }
    : []);
  const view = render(editor([first, second]));
  expect(await screen.findByAltText(first.name)).toHaveAttribute('src', 'data:image/jpeg;base64,YQ==');
  expect(screen.getByAltText(second.name)).toHaveAttribute('src', 'data:image/jpeg;base64,Yg==');
  view.rerender(editor([second], 1280, 'q2'));
  expect(screen.getByAltText(second.name)).toHaveAttribute('src', 'data:image/jpeg;base64,Yg==');
  view.rerender(editor([first], 1280, 'q3'));
  expect(screen.getByAltText(first.name)).toHaveAttribute('src', 'data:image/jpeg;base64,YQ==');
  expect(invoke.mock.calls.filter(([cmd]) => cmd === 'vfs_get_attachment_content')).toHaveLength(2);
});
