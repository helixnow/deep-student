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
