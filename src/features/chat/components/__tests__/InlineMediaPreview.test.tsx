import React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { addTypedEventListener } from '@/events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilePreview } from '../../hooks/useFilePreviewsFromRefs';
import { clearPendingMediaFocus } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { ContextRefsDisplay } from '../ContextRefsDisplay';

const { invoke, makeUrl, revokeUrl } = vi.hoisted(() => ({
  invoke: vi.fn(), makeUrl: vi.fn(), revokeUrl: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke, convertFileSrc: () => 'filestream://localhost/lesson.bin?session=test',
}));
vi.mock('@/utils/platform', async (original) => ({
  ...await original<typeof import('@/utils/platform')>(),
  isWebUiShell: () => true, supportsStreamProtocol: () => true,
}));

function preview(name = 'lesson.wav', sourceId = 'file_a'): FilePreview {
  return {
    id: 'res_' + sourceId, name, mimeType: 'application/octet-stream', size: 10,
    content: '', isText: false, ref: { resourceId: 'res_' + sourceId, hash: 'v1', typeId: 'file' }, sourceId,
  };
}
function row(files: FilePreview[]) {
  return <div data-window-id="source-window" data-wb-chat-session="session">
    <div data-chat-message-id="message"><ContextRefsDisplay filePreviews={files} /></div>
  </div>;
}

describe('chat media previews', () => {
  beforeEach(() => {
    invoke.mockReset().mockImplementation(async (command: string) => {
      if (command === 'vfs_get_file_blob_path') return '/vfs/lesson.bin';
      if (command === 'filestream_check_access') return true;
      throw new Error('Unexpected read: ' + command);
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearPendingMediaFocus('file_a');
  });

  it('does not load bytes on mount, reopens at a pause point after virtualization and passes the source to the study view', async () => {
    const clip = preview();
    let view = render(row([clip]));
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: /lesson\.wav/ }));
    const audio = await view.findByLabelText('lesson.wav', { selector: 'audio' }) as HTMLAudioElement;
    expect(audio.src).toContain('/api/protocol/filestream/lesson.bin?session=test&mime=audio%2Fwav');
    Object.defineProperties(audio, { readyState: { value: 2 }, duration: { value: 12 } });
    fireEvent.loadedMetadata(audio);
    audio.currentTime = 3.5;
    fireEvent.pause(audio);
    view.unmount();
    expect(audio.hasAttribute('src')).toBe(false);

    view = render(row([clip]));
    expect(view.getByText('00:03')).toBeTruthy();
    expect(view.container.querySelector('audio')).toBeNull();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    const onOpen = vi.fn();
    addTypedEventListener('media-ref:open', (_, e) => onOpen(e), { once: true }, 'document');
    fireEvent.click(view.getAllByRole('button').find(b => !b.textContent?.includes('00:03'))!);
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ detail: {
      resourceId: 'file_a', seconds: 3.5, sourceMessageId: 'message',
      sourceSessionId: 'session', sourceWindowId: 'source-window',
    } }));
  });

  it('keeps distinguishable suffixes visible while exposing the complete attachment names', () => {
    const clip = '风湾岛课堂精听记录和笔记_v2.mp4';
    const sheet = '风湾岛课堂精听记录和笔记_v3.csv';
    const view = render(row([preview(clip), preview(sheet, 'file_table')]));
    expect(view.getByTitle(clip).contains(view.getByText('_v2.mp4'))).toBe(true);
    expect(view.getByRole('button', { name: sheet }).contains(view.getByText('_v3.csv'))).toBe(true);
    expect(view.getByRole('button', { name: /风湾岛课堂精听记录和笔记_v2\.mp4/ })).toBeTruthy();
  });

  it('reserves the video frame while the stream path resolves and keeps it on load', async () => {
    let finish!: (path: string) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(row([preview('lesson.mp4')]));
    const play = view.getByRole('button', { name: /lesson\.mp4/ });
    fireEvent.click(play);
    expect(play.getAttribute('aria-busy')).toBe('true');
    const frame = view.container.querySelector('.aspect-video');
    expect(frame).toBeTruthy();
    expect(view.container.querySelector('video')).toBeNull();
    await act(async () => finish('/vfs/lesson.bin'));
    const video = await view.findByLabelText('lesson.mp4', { selector: 'video' });
    expect(video.parentElement).toBe(frame);
  });

  it('pauses the first player when a different preview starts', async () => {
    const view = render(row([preview(), preview('intro.mp4', 'file_b')]));
    fireEvent.click(view.getByRole('button', { name: /lesson\.wav/ }));
    const a = await view.findByLabelText('lesson.wav', { selector: 'audio' }) as HTMLAudioElement;
    fireEvent.play(a);
    fireEvent.click(view.getByRole('button', { name: /intro\.mp4/ }));
    const v = await view.findByLabelText('intro.mp4', { selector: 'video' });
    fireEvent.play(v);
    expect(a.pause).toHaveBeenCalledTimes(1);
  });

  it('releases a bounded fallback blob and does not read a large clip into memory', async () => {
    const OriginalUrl = URL;
    vi.stubGlobal('URL', class extends OriginalUrl {
      static createObjectURL = makeUrl.mockReturnValue('blob:clip');
      static revokeObjectURL = revokeUrl;
    });
    invoke.mockImplementation(async (command: string) => command === 'vfs_get_attachment_content'
      ? { found: true, content: 'AQIDBA==' } : null);
    const view = render(row([preview(), { ...preview('large.mp4', 'file_b'), size: 180 * 1024 * 1024 }]));
    fireEvent.click(view.getByRole('button', { name: /lesson\.wav/ }));
    await view.findByLabelText('lesson.wav', { selector: 'audio' });
    expect(invoke).toHaveBeenCalledWith('vfs_get_attachment_content', expect.objectContaining({
      attachmentId: 'file_a', maxBytes: expect.any(Number),
    }));
    fireEvent.click(view.getByRole('button', { name: /large\.mp4/ }));
    await view.findByRole('status');
    expect(invoke).not.toHaveBeenCalledWith('vfs_get_attachment_content', expect.objectContaining({ attachmentId: 'file_b' }));
    view.unmount();
    expect(revokeUrl).toHaveBeenCalledWith('blob:clip');
  });

  it('does not start downloading a clip if its row was removed while resolving the path', async () => {
    let finish!: (url: string | null) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(row([preview()]));
    fireEvent.click(view.getByRole('button', { name: /lesson\.wav/ }));
    view.unmount();
    await act(async () => finish(null));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it('routes the table to the structured file reader with the original chat identity', async () => {
    const open = vi.fn();
    addTypedEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', (_, e) => open(e), { once: true });
    const view = render(row([preview('/Users/demo/Ferry.csv', 'file_table')]));
    fireEvent.click(view.getByRole('button', { name: 'Ferry.csv' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({
      detail: {
        id: 'file_table', type: 'file', title: 'Ferry.csv',
        sourceWindowId: 'source-window', sourceSessionId: 'session', sourceMessageId: 'message',
      },
    })));
  });
});
