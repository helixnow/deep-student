import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from '@tauri-apps/plugin-fs';
import { NotesAPI } from '@/utils/notesApi';
import { lectureTarget, NoteLecturePlayback } from '../NoteLecturePlayback';

vi.mock('@tauri-apps/plugin-fs', () => ({ readFile: vi.fn() }));
vi.mock('@/utils/notesApi', () => ({ NotesAPI: { resolveAssetPath: vi.fn() } }));

const resourceId = 'notes_assets/_global/note_1/clip.ogg';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('note lecture playback', () => {
  it('accepts note audio and leaves ordinary VFS video links to the media player', () => {
    const link = document.createElement('a');
    link.href = 'mediaref://file_1?t=32';
    expect(lectureTarget(link)).toBeNull();
    link.href = 'mediaref://' + encodeURIComponent(resourceId) + '?t=13';
    expect(lectureTarget(link)).toEqual({ resourceId, seconds: 13 });
    link.href = 'mediaref://' + encodeURIComponent(resourceId.replace('note_1', '..')) + '?t=13';
    expect(lectureTarget(link)).toBeNull();
  });

  it('plays an older WebM attachment from its marker, seeks again without rereading and releases the URL', async () => {
    vi.mocked(NotesAPI.resolveAssetPath).mockResolvedValue('/synthetic/clip.ogg');
    vi.mocked(readFile).mockResolvedValue(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]));
    const create = vi.fn(() => 'blob:lecture');
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const { container, rerender, unmount } = render(
      <NoteLecturePlayback target={{ resourceId, seconds: 4 }} onClose={vi.fn()} />,
    );
    const audio = container.querySelector('audio')!;
    await waitFor(() => expect(audio.getAttribute('src')).toBe('blob:lecture'));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'audio/webm' }));
    Object.defineProperty(audio, 'readyState', { value: 4 });
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(4);
    rerender(<NoteLecturePlayback target={{ resourceId, seconds: 12 }} onClose={vi.fn()} />);
    expect(audio.currentTime).toBe(12);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledTimes(2);
    unmount();
    expect(pause).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith('blob:lecture');
  });
});
