import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { AudioPlayer } from '../AudioPlayer';
import { VideoPlayer } from '../VideoPlayer';
import { useMediaPlayback } from '../useMediaPlayback';
import { TranscriptPanel } from '../TranscriptPanel';
import { detectCsvDelimiter } from '../../TextFilePreview';
import type { TranscriptSegment } from '../mediaTranscriptApi';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: vi.fn(async () => true) }));

describe('Media mobile closure (playsInline, narrow controls, MediaSession, background play, transcript selection)', () => {
  const originalMediaSession = navigator.mediaSession;
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      writable: true,
      value: originalMediaSession,
    });
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('keeps inline video controls narrow until measured and adapts when the player resizes', async () => {
    let reportWidth!: (width: number) => void;
    globalThis.ResizeObserver = class {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        if (!target.classList.contains('media-video-player')) return;
        reportWidth = (width) => this.cb(
          [{ target, contentRect: { width, height: 220 } } as ResizeObserverEntry],
          this,
        );
      }
      unobserve() {}
      disconnect() {}
    };

    const { container } = render(
      <VideoPlayer src="blob:demo" fileName="lecture-01.mp4" onError={vi.fn()} />,
    );

    const video = container.querySelector('video');
    expect(video).not.toBeNull();
    expect(video?.playsInline).toBe(true);

    // The first size notification can arrive after the controls become visible.
    expect(screen.getByRole('button', { name: '播放' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '播放速度' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '全屏' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '后退 10 秒' })).toBeNull();
    expect(screen.queryByRole('button', { name: '前进 10 秒' })).toBeNull();
    expect(screen.queryByRole('button', { name: '静音' })).toBeNull();
    expect(screen.queryByRole('button', { name: '循环播放' })).toBeNull();

    act(() => reportWidth(430));
    expect(screen.getByRole('button', { name: '后退 10 秒' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '前进 10 秒' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '静音' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '循环播放' })).toBeNull();

    const style = document.documentElement.style;
    const initialScale = style.getPropertyValue('--font-size-scale');
    try {
      await act(async () => { style.setProperty('--font-size-scale', '1.3'); });
      expect(screen.queryByRole('button', { name: '后退 10 秒' })).toBeNull();
    } finally {
      await act(async () => { style.setProperty('--font-size-scale', initialScale); });
    }
    expect(screen.getByRole('button', { name: '后退 10 秒' })).toBeInTheDocument();

    act(() => reportWidth(844));
    expect(screen.getByRole('button', { name: '循环播放' })).toBeInTheDocument();

    // At 390px, ±10s buttons are hidden to keep play / time / rate / fullscreen inside viewport
    act(() => {
      reportWidth(390);
      // The next paint can happen as soon as the resize callback returns.
      expect(screen.queryByRole('button', { name: '循环播放' })).toBeNull();
    });
    expect(screen.queryByRole('button', { name: '后退 10 秒' })).toBeNull();
    expect(screen.queryByRole('button', { name: '前进 10 秒' })).toBeNull();
    expect(screen.getByRole('button', { name: '全屏' })).toBeInTheDocument();
  });

  it('wires navigator.mediaSession handlers and honors allowBackgroundPlayback when tab becomes inactive', () => {
    const handlers = new Map<string, MediaSessionActionHandler | null>();
    const mediaSessionMock = {
      metadata: null as unknown,
      playbackState: 'none' as MediaSessionPlaybackState,
      setActionHandler: vi.fn((action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
        handlers.set(action, handler);
      }),
      setPositionState: vi.fn(),
    };
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      writable: true,
      value: mediaSessionMock,
    });

    const pauseSpy = vi.fn();
    const playSpy = vi.fn(async () => undefined);

    const { result, rerender } = renderHook(
      ({ isActive, allowBackgroundPlayback }) =>
        useMediaPlayback<HTMLAudioElement>({
          src: 'blob:audio',
          title: '高等数学音频.mp3',
          isActive,
          allowBackgroundPlayback,
        }),
      { initialProps: { isActive: true, allowBackgroundPlayback: true } },
    );

    const fakeAudio = document.createElement('audio');
    fakeAudio.pause = pauseSpy;
    fakeAudio.play = playSpy;
    result.current.mediaRef.current = fakeAudio;

    expect(mediaSessionMock.setActionHandler).toHaveBeenCalledWith('play', expect.any(Function));
    expect(mediaSessionMock.setActionHandler).toHaveBeenCalledWith('pause', expect.any(Function));
    expect(mediaSessionMock.setActionHandler).toHaveBeenCalledWith('seekbackward', expect.any(Function));
    expect(mediaSessionMock.setActionHandler).toHaveBeenCalledWith('seekforward', expect.any(Function));

    // Switching view with allowBackgroundPlayback=true should NOT pause
    rerender({ isActive: false, allowBackgroundPlayback: true });
    expect(pauseSpy).not.toHaveBeenCalled();

    // Switching view with allowBackgroundPlayback=false SHOULD pause
    rerender({ isActive: false, allowBackgroundPlayback: false });
    expect(pauseSpy).toHaveBeenCalledTimes(1);
  });

  it('allows selectable transcript text and exposes translate & timestamp-note actions in selection toolbar', () => {
    const segs: TranscriptSegment[] = [
      { idx: 0, startMs: 12000, endMs: 18000, text: 'Backpropagation computes gradients efficiently.', status: 'done' },
    ];
    const onTranslateSelection = vi.fn();
    const onSaveNoteFromSelection = vi.fn();

    render(
      <TranscriptPanel
        segments={segs}
        activeSegmentIdx={0}
        onSeek={vi.fn()}
        status="completed"
        progress={null}
        layout="bottom"
        onTranslateSelection={onTranslateSelection}
        onSaveNoteFromSelection={onSaveNoteFromSelection}
      />,
    );

    // Cue text must be selectable (not trapped inside native <button>)
    const cueText = screen.getByText('Backpropagation computes gradients efficiently.');
    expect(cueText.className).toContain('select-text');
    expect(cueText.closest('button')).toBeNull();

    // Enter select mode, pick segment, and verify both quick actions fire
    fireEvent.click(screen.getByRole('button', { name: '选择字幕段' }));
    fireEvent.click(cueText);
    fireEvent.click(screen.getByRole('button', { name: '查词翻译' }));
    expect(onTranslateSelection).toHaveBeenCalledWith([segs[0]]);

    fireEvent.click(screen.getByRole('button', { name: '选择字幕段' }));
    fireEvent.click(cueText);
    fireEvent.click(screen.getByRole('button', { name: '时间戳笔记' }));
    expect(onSaveNoteFromSelection).toHaveBeenCalledWith([segs[0]]);
  });

  it('lays out AudioPlayer transport controls in a non-overlapping flex row and renders bare monochrome icon without rounded-square stamp', () => {
    const { container } = render(
      <AudioPlayer src="blob:audio-demo" fileName="lecture-01.mp3" compact onError={vi.fn()} />,
    );

    const card = container.querySelector('[role="group"][aria-label="lecture-01.mp3"]');
    expect(card).not.toBeNull();
    expect(card?.className).toContain('@container/audio-player');
    expect(card?.querySelector('.grid-cols-3')).toBeNull();
    // Top MusicNotes icon is rendered directly without a rounded-2xl stamp box
    expect(card?.querySelector('.bg-foreground\\/\\[0\\.04\\]')).toBeNull();

    const rateBtn = screen.getByRole('button', { name: '播放速度' });
    const loopBtn = screen.getByRole('button', { name: '循环播放' });
    const backBtn = screen.getByRole('button', { name: /后退 10 秒|快退 10 秒/ });
    const playBtn = screen.getByRole('button', { name: '播放' });
    const fwdBtn = screen.getByRole('button', { name: /前进 10 秒|快进 10 秒/ });
    const muteBtn = screen.getByRole('button', { name: '静音' });
    for (const btn of [rateBtn, loopBtn, backBtn, playBtn, fwdBtn, muteBtn]) {
      expect(btn.className).toContain('shrink-0');
    }
  });

  it('detects comma, semicolon, and tab delimiters accurately while ignoring quoted tab characters in .csv files', () => {
    expect(detectCsvDelimiter('name,score,grade\nAda,98,A\n', 'csv')).toBe(',');
    expect(detectCsvDelimiter('"note\twith\ttabs",score\n"row\t1",95\n', 'csv')).toBe(',');
    expect(detectCsvDelimiter('Report Title\nid,value\n1,42\n', 'csv')).toBe(',');
    expect(detectCsvDelimiter('name;score\nAda;98\n', 'csv')).toBe(';');
    expect(detectCsvDelimiter('name\tscore\nAda\t98\n', 'tsv')).toBe('\t');
  });
});
