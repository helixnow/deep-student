import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LARGE_FILE_THRESHOLD } from '@/utils/base64FileUtils';
import { MediaScrubber } from '../MediaScrubber';
import { HOVER_PREVIEW_DELAY_MS } from '../playerMicroInteractions';
import { VideoPlayer } from '../VideoPlayer';

function hover(slider: HTMLElement, clientX: number) {
  fireEvent(slider, new MouseEvent('pointermove', { bubbles: true, clientX }));
  act(() => vi.advanceTimersByTime(HOVER_PREVIEW_DELAY_MS));
}

describe('video scrubber previews', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [LARGE_FILE_THRESHOLD, true],
    [LARGE_FILE_THRESHOLD + 1, false],
    [undefined, false],
    [0, false],
  ] as const)('only decodes a second video for a known small source (%s bytes)', (size, allowed) => {
    const { container } = render(
      <VideoPlayer src="blob:lecture" sourceSizeBytes={size} fileName="lecture.mp4" onError={vi.fn()} />,
    );
    const main = container.querySelector('video')!;
    Object.defineProperty(main, 'duration', { configurable: true, value: 100 });
    fireEvent.loadedMetadata(main);
    fireEvent.loadedData(main);
    const slider = screen.getByRole('slider', { name: '播放进度' });
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 100 } as DOMRect);
    hover(slider, 45);
    expect(screen.getByTestId('scrubber-preview-time')).toHaveTextContent('0:45');
    expect(container.querySelectorAll('video')).toHaveLength(allowed ? 2 : 1);
    expect(main.currentTime).toBe(0);
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(main.currentTime).toBe(5);
  });

  it('isolates a failed thumbnail and keeps the clock available until the source changes', () => {
    const onError = vi.fn();
    const onSeek = vi.fn();
    const scrubber = (previewSrc: string) => (
      <div onError={onError}>
        <MediaScrubber ariaLabel="Seek" currentTime={0} duration={100} onSeek={onSeek} previewSrc={previewSrc} />
      </div>
    );
    const { rerender } = render(scrubber('blob:broken'));
    const slider = screen.getByRole('slider', { name: 'Seek' });
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 100 } as DOMRect);
    hover(slider, 30);
    fireEvent.error(screen.getByTestId('scrubber-preview-video'));
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByTestId('scrubber-preview-box')).toBeNull();
    expect(screen.getByTestId('scrubber-preview-time')).toHaveTextContent('0:30');
    fireEvent.pointerOut(slider);
    expect(screen.queryByTestId('scrubber-preview-time')).toBeNull();
    hover(slider, 75);
    expect(screen.queryByTestId('scrubber-preview-video')).toBeNull();
    expect(screen.getByTestId('scrubber-preview-time')).toHaveTextContent('1:15');
    expect(onSeek).not.toHaveBeenCalled();

    rerender(scrubber('blob:next'));
    hover(slider, 50);
    expect(screen.getByTestId('scrubber-preview-video')).toHaveAttribute('src', 'blob:next');
  });
});
