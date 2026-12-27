import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

import {
  BOOST_DELAY_MS,
  CumulativeSeekController,
  DEFAULT_BOOST_RATE,
  HOVER_PREVIEW_DELAY_MS,
  HoldSpeedBoostController,
  HoverThumbnailPreviewController,
  MAX_PREVIEW_DIMENSION_PX,
  SEEK_ACCUMULATE_WINDOW_MS,
  clampPreviewCenterX,
  computePreviewBoxDimensions,
} from '../playerMicroInteractions';
import { MediaScrubber } from '../MediaScrubber';
import { PlaybackRateMenu } from '../PlaybackRateMenu';
import { VideoPlayer } from '../VideoPlayer';

describe('playerMicroInteractions controllers & component integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe('HoldSpeedBoostController', () => {
    it('does not trigger 3.0x speed boost when released before 450ms', () => {
      let playbackRate = 1.25;
      const onBoostStateChange = vi.fn();
      const controller = new HoldSpeedBoostController({
        getPlaybackRate: () => playbackRate,
        applyPlaybackRate: (next) => {
          playbackRate = next;
        },
        onBoostStateChange,
      });

      controller.startHold(1.25);
      expect(controller.isHolding).toBe(true);
      expect(controller.isBoosting).toBe(false);

      vi.advanceTimersByTime(BOOST_DELAY_MS - 1);
      const releaseResult = controller.endHold();

      expect(releaseResult).toEqual({ wasBoosting: false, restoredRate: null });
      expect(playbackRate).toBe(1.25);
      expect(onBoostStateChange).not.toHaveBeenCalled();

      vi.advanceTimersByTime(100);
      expect(controller.isBoosting).toBe(false);
      expect(playbackRate).toBe(1.25);
    });

    it('switches to 3.0x at >=450ms and restores exact originalPlaybackRate (1.25x) on release or blur', () => {
      let playbackRate = 1.25;
      const onBoostStateChange = vi.fn();
      const controller = new HoldSpeedBoostController({
        getPlaybackRate: () => playbackRate,
        applyPlaybackRate: (next) => {
          playbackRate = next;
        },
        onBoostStateChange,
      });

      controller.startHold();
      // Duplicate key repeat while holding must not overwrite saved original rate
      controller.startHold(2.0);

      vi.advanceTimersByTime(BOOST_DELAY_MS);
      expect(controller.isBoosting).toBe(true);
      expect(controller.originalPlaybackRate).toBe(1.25);
      expect(playbackRate).toBe(DEFAULT_BOOST_RATE);
      expect(onBoostStateChange).toHaveBeenCalledTimes(1);
      expect(onBoostStateChange).toHaveBeenLastCalledWith(true, 3.0);

      const releaseResult = controller.cancel();
      expect(releaseResult).toEqual({ wasBoosting: true, restoredRate: 1.25 });
      expect(controller.isBoosting).toBe(false);
      expect(playbackRate).toBe(1.25);
      expect(onBoostStateChange).toHaveBeenCalledTimes(2);
      expect(onBoostStateChange).toHaveBeenLastCalledWith(false, 1.25);
    });
  });

  describe('CumulativeSeekController', () => {
    it('accumulates three +5s steps into +15s within 700ms window and commits seek exactly once', () => {
      const commitSeek = vi.fn();
      const onStateChange = vi.fn();
      const controller = new CumulativeSeekController({
        commitSeek,
        onStateChange,
      });

      const s1 = controller.stepSeek(5, 20, 100);
      expect(s1).toEqual({
        isAccumulating: true,
        anchorTime: 20,
        accumulatedDelta: 5,
        targetTime: 25,
      });

      vi.advanceTimersByTime(300);
      // Even if media currentTime is still 20, subsequent steps build on anchorTime (20)
      const s2 = controller.stepSeek(5, 20, 100);
      expect(s2.accumulatedDelta).toBe(10);
      expect(s2.targetTime).toBe(30);

      vi.advanceTimersByTime(300);
      const s3 = controller.stepSeek(5, 20, 100);
      expect(s3.accumulatedDelta).toBe(15);
      expect(s3.targetTime).toBe(35);
      expect(commitSeek).not.toHaveBeenCalled();

      vi.advanceTimersByTime(SEEK_ACCUMULATE_WINDOW_MS - 1);
      expect(commitSeek).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(commitSeek).toHaveBeenCalledTimes(1);
      expect(commitSeek).toHaveBeenCalledWith(35, 15);
      expect(controller.isAccumulating).toBe(false);
    });

    it('clamps accumulated targetTime within [0, duration] and supports explicit flush()', () => {
      const commitSeek = vi.fn();
      const controller = new CumulativeSeekController({ commitSeek });

      // Upper bound clamp
      controller.stepSeek(10, 92, 100);
      const upper = controller.stepSeek(10, 92, 100);
      expect(upper.accumulatedDelta).toBe(20);
      expect(upper.targetTime).toBe(100);
      expect(controller.flush()).toBe(100);
      expect(commitSeek).toHaveBeenCalledTimes(1);
      expect(commitSeek).toHaveBeenLastCalledWith(100, 20);

      // Lower bound clamp
      controller.stepSeek(-10, 6, 100);
      const lower = controller.stepSeek(-10, 6, 100);
      expect(lower.accumulatedDelta).toBe(-20);
      expect(lower.targetTime).toBe(0);
      vi.advanceTimersByTime(SEEK_ACCUMULATE_WINDOW_MS);
      expect(commitSeek).toHaveBeenCalledTimes(2);
      expect(commitSeek).toHaveBeenLastCalledWith(0, -20);
    });
  });

  describe('HoverThumbnailPreviewController', () => {
    it('does not trigger frame decode when pointer leaves before 160ms, and triggers at >=160ms', () => {
      const onDecodeRequest = vi.fn();
      const controller = new HoverThumbnailPreviewController({ onDecodeRequest });

      controller.updateHover({
        pointerOffsetX: 100,
        trackWidth: 400,
        duration: 200,
      });
      expect(controller.isHovering).toBe(true);
      expect(controller.isDecodeActive).toBe(false);

      vi.advanceTimersByTime(HOVER_PREVIEW_DELAY_MS - 10);
      controller.leaveHover();
      vi.advanceTimersByTime(50);
      expect(onDecodeRequest).not.toHaveBeenCalled();
      expect(controller.isDecodeActive).toBe(false);

      // Now hover and stay >= 160ms
      controller.updateHover({
        pointerOffsetX: 200,
        trackWidth: 400,
        duration: 200,
      });
      vi.advanceTimersByTime(HOVER_PREVIEW_DELAY_MS);
      expect(controller.isDecodeActive).toBe(true);
      expect(onDecodeRequest).toHaveBeenCalledTimes(1);
      expect(onDecodeRequest).toHaveBeenCalledWith(100);
    });

    it('caps landscape width at 160px, portrait height at 160px, and clamps horizontal center within track bounds', () => {
      const landscape = computePreviewBoxDimensions(1920, 1080);
      expect(landscape.width).toBe(MAX_PREVIEW_DIMENSION_PX);
      expect(landscape.height).toBe(90);
      expect(landscape.isPortrait).toBe(false);

      const portrait = computePreviewBoxDimensions(1080, 1920);
      expect(portrait.width).toBe(90);
      expect(portrait.height).toBe(MAX_PREVIEW_DIMENSION_PX);
      expect(portrait.isPortrait).toBe(true);

      // Horizontal boundary clamping: 160px wide box on 500px track -> center clamped to [80, 420]
      expect(clampPreviewCenterX(12, 500, 160)).toBe(80);
      expect(clampPreviewCenterX(250, 500, 160)).toBe(250);
      expect(clampPreviewCenterX(495, 500, 160)).toBe(420);
    });
  });

  describe('VideoPlayer & MediaScrubber micro-interaction integration', () => {
    it('uses J/K/L in the focused player without taking modified or composing keys', () => {
      const { container } = render(
        <VideoPlayer src="blob:lesson.mp4" fileName="lesson.mp4" onError={vi.fn()} />,
      );
      const video = container.querySelector('video')!;
      Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
      Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 10 });
      fireEvent.loadedMetadata(video);
      fireEvent.loadedData(video);
      const group = screen.getByRole('group', { name: 'lesson.mp4' });
      fireEvent.keyDown(group, { key: 'l', metaKey: true });
      fireEvent.keyDown(group, { key: 'l', isComposing: true });
      fireEvent.keyDown(group, { key: 'l' });
      act(() => { vi.advanceTimersByTime(SEEK_ACCUMULATE_WINDOW_MS); });
      expect(video.currentTime).toBe(20);
      fireEvent.keyDown(group, { key: 'J' });
      act(() => { vi.advanceTimersByTime(SEEK_ACCUMULATE_WINDOW_MS); });
      expect(video.currentTime).toBe(10);
      fireEvent.keyDown(group, { key: 'k' });
      expect(video.play).toHaveBeenCalledTimes(1);
    });

    it('shows 3.0x speed boost capsule on 450ms hold and restores rate on release, plus accumulates seeks', () => {
      const { container } = render(
        <VideoPlayer src="blob:lesson.mp4" fileName="lesson.mp4" onError={vi.fn()} />,
      );

      const video = container.querySelector('video')!;
      // Before first frame is ready, video has opacity-0 anti-black-flash guard
      expect(video.dataset.firstFrameReady).toBe('false');
      expect(video.className).toContain('opacity-0');

      Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
      Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 10 });
      video.playbackRate = 1.25;
      fireEvent.loadedMetadata(video);
      fireEvent.loadedData(video);

      expect(video.dataset.firstFrameReady).toBe('true');
      expect(video.className).toContain('opacity-100');

      const playerGroup = screen.getByRole('group', { name: 'lesson.mp4' });

      // Hold ArrowRight >= 450ms -> 3.0x speed boost indicator appears
      fireEvent.keyDown(playerGroup, { key: 'ArrowRight' });
      act(() => {
        vi.advanceTimersByTime(BOOST_DELAY_MS);
      });
      const indicator = screen.getByTestId('speed-boost-indicator');
      expect(indicator).toHaveTextContent('3.0x');
      expect(video.playbackRate).toBe(3.0);

      // Release ArrowRight -> restores 1.25x and removes indicator
      fireEvent.keyUp(playerGroup, { key: 'ArrowRight' });
      expect(screen.queryByTestId('speed-boost-indicator')).toBeNull();
      expect(video.playbackRate).toBe(1.25);

      // Short press ArrowRight 3 times within 700ms -> accumulates +30s and commits once
      for (let i = 0; i < 3; i += 1) {
        fireEvent.keyDown(playerGroup, { key: 'ArrowRight' });
        act(() => {
          vi.advanceTimersByTime(100);
        });
        fireEvent.keyUp(playerGroup, { key: 'ArrowRight' });
      }
      expect(container.querySelector('[data-seek-flash="right"]')).toHaveTextContent('+30s');
      expect(video.currentTime).toBe(10);

      act(() => {
        vi.advanceTimersByTime(SEEK_ACCUMULATE_WINDOW_MS);
      });
      expect(video.currentTime).toBe(40);
    });

    it('keeps the play control reachable without masking paused captions', () => {
      const props = { src: 'blob:lecture.mp4', fileName: 'lecture.mp4', onError: vi.fn() };
      const { container, rerender } = render(<VideoPlayer {...props} />);
      const video = container.querySelector('video')!;
      Object.defineProperty(video, 'duration', { configurable: true, value: 40 });
      fireEvent.loadedMetadata(video);
      fireEvent.loadedData(video);
      const center = () => container.querySelector('.media-video-center-play');
      expect(center()).not.toBeNull();
      rerender(<VideoPlayer {...props} captionsVisible />);
      expect(center()).toBeNull();
      const play = container.querySelector('button[aria-keyshortcuts="K"]')!;
      expect(play).toBeEnabled();
      fireEvent.click(play);
      expect(video.play).toHaveBeenCalledTimes(1);
      video.currentTime = 16;
      fireEvent.timeUpdate(video);
      expect(center()).toBeNull();
      expect(container.querySelector('button[aria-keyshortcuts="K"]')).not.toBeNull();
      rerender(<VideoPlayer {...props} captionsVisible={false} />);
      expect(center()).not.toBeNull();
    });

    it('debounces scrubber thumbnail decode by 160ms and keeps preview video opacity-0 until first frame is ready', () => {
      const { container } = render(
        <MediaScrubber
          currentTime={10}
          duration={100}
          ariaLabel="播放进度"
          onSeek={vi.fn()}
          previewSrc="blob:preview.mp4"
        />,
      );

      const slider = screen.getByRole('slider', { name: '播放进度' });
      vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 400,
        bottom: 16,
        width: 400,
        height: 16,
        toJSON: () => ({}),
      });

      fireEvent.pointerMove(slider, { clientX: 20 });
      expect(screen.getByTestId('scrubber-hover-preview').dataset.decodeActive).toBe('false');
      expect(screen.queryByTestId('scrubber-preview-video')).toBeNull();

      act(() => {
        vi.advanceTimersByTime(HOVER_PREVIEW_DELAY_MS);
      });

      const previewVideo = screen.getByTestId('scrubber-preview-video') as HTMLVideoElement;
      expect(previewVideo).toHaveAttribute('data-media-preview', 'true');
      expect(previewVideo).toHaveAttribute('aria-hidden', 'true');
      const previewBox = screen.getByTestId('scrubber-preview-box');
      expect(previewVideo.dataset.ready).toBe('false');
      expect(previewVideo.className).toContain('opacity-0');

      // Portrait metadata -> 90x160 box
      Object.defineProperty(previewVideo, 'videoWidth', { configurable: true, value: 1080 });
      Object.defineProperty(previewVideo, 'videoHeight', { configurable: true, value: 1920 });
      fireEvent.loadedMetadata(previewVideo);
      expect(previewBox.style.width).toBe('90px');
      expect(previewBox.style.height).toBe('160px');

      // First frame decoded -> transitions to opacity-100
      fireEvent.loadedData(previewVideo);
      expect(previewVideo.dataset.ready).toBe('true');
      expect(previewVideo.className).toContain('opacity-100');
      expect(container.querySelectorAll('video').length).toBe(1);
    });

    function previewScrubber() {
      const props = { currentTime: 0, duration: 100, ariaLabel: 'Seek', onSeek: vi.fn(), previewSrc: 'blob:preview' };
      const view = render(<MediaScrubber {...props} />);
      const slider = screen.getByRole('slider', { name: 'Seek' });
      vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 1000 } as DOMRect);
      const move = (clientX: number) => fireEvent(slider, new MouseEvent('pointermove', { bubbles: true, clientX }));
      const video = () => screen.getByTestId('scrubber-preview-video') as HTMLVideoElement;
      move(99);
      act(() => vi.advanceTimersByTime(HOVER_PREVIEW_DELAY_MS));
      return { move, video, setDisabled: (disabled: boolean) => view.rerender(<MediaScrubber {...props} disabled={disabled} />) };
    }

    it('updates the hover clock without seeking the decoder on every small movement', () => {
      const { move, video } = previewScrubber();
      expect(video().currentTime).toBeCloseTo(9.9);
      move(100);
      expect(screen.getByTestId('scrubber-preview-time')).toHaveTextContent('0:10');
      expect(video().currentTime).toBeCloseTo(9.9);
      move(102);
      expect(video().currentTime).toBeCloseTo(10.2);
    });

    it('retries the last requested frame when metadata arrives after more pointer movement', () => {
      const blocked = vi.spyOn(HTMLMediaElement.prototype, 'currentTime', 'set').mockImplementation(() => {
        throw new DOMException('Metadata unavailable', 'InvalidStateError');
      });
      const { move, video } = previewScrubber();
      move(102);
      move(103);
      blocked.mockRestore();
      fireEvent.loadedMetadata(video());
      expect(video().currentTime).toBeCloseTo(10.2);
    });

    it('seeks a remounted preview even when the hover position has not changed', () => {
      const { setDisabled, video } = previewScrubber();
      const first = video();
      setDisabled(true);
      expect(first.isConnected).toBe(false);
      setDisabled(false);
      expect(video().currentTime).toBeCloseTo(9.9);
    });

    it('clears touch scrubber preview on pointerUp/pointerCancel and ignores non-dragging touch pointerEnter', () => {
      render(
        <MediaScrubber
          currentTime={10}
          duration={100}
          ariaLabel="播放进度"
          onSeek={vi.fn()}
          previewSrc="blob:preview.mp4"
        />,
      );

      const slider = screen.getByRole('slider', { name: '播放进度' });
      vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 400,
        bottom: 16,
        width: 400,
        height: 16,
        toJSON: () => ({}),
      });

      // Touch pointerEnter without dragging is ignored
      const touchEnterEvent = new MouseEvent('pointerenter', {
        bubbles: true,
        clientX: 80,
      });
      Object.defineProperty(touchEnterEvent, 'pointerType', { value: 'touch' });
      act(() => {
        slider.dispatchEvent(touchEnterEvent);
      });
      expect(screen.queryByTestId('scrubber-hover-preview')).toBeNull();

      // Touch pointerDown + hold >= 160ms shows preview, pointerUp clears it immediately
      const touchDownEvent = new MouseEvent('pointerdown', {
        bubbles: true,
        clientX: 120,
      });
      Object.defineProperty(touchDownEvent, 'pointerType', { value: 'touch' });
      act(() => {
        slider.dispatchEvent(touchDownEvent);
        vi.advanceTimersByTime(HOVER_PREVIEW_DELAY_MS);
      });
      expect(screen.getByTestId('scrubber-hover-preview')).toBeInTheDocument();

      const touchUpEvent = new MouseEvent('pointerup', {
        bubbles: true,
        clientX: 120,
      });
      Object.defineProperty(touchUpEvent, 'pointerType', { value: 'touch' });
      act(() => {
        slider.dispatchEvent(touchUpEvent);
      });
      expect(screen.queryByTestId('scrubber-hover-preview')).toBeNull();
    });

    it('ignores right-click or paused video hold, and ends speed boost on window pointerup', () => {
      const { container } = render(
        <VideoPlayer src="blob:lesson.mp4" fileName="lesson.mp4" onError={vi.fn()} />,
      );

      const video = container.querySelector('video')!;
      Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
      video.playbackRate = 1.0;
      fireEvent.loadedMetadata(video);
      fireEvent.loadedData(video);

      // Paused video: left pointerDown does not trigger 3.0x boost
      act(() => {
        video.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
        vi.advanceTimersByTime(BOOST_DELAY_MS + 50);
      });
      expect(screen.queryByTestId('speed-boost-indicator')).toBeNull();
      expect(video.playbackRate).toBe(1.0);

      // Start playback
      fireEvent.play(video);

      // Right-click while playing does not trigger 3.0x boost
      act(() => {
        video.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 }));
        vi.advanceTimersByTime(BOOST_DELAY_MS + 50);
      });
      expect(screen.queryByTestId('speed-boost-indicator')).toBeNull();
      expect(video.playbackRate).toBe(1.0);

      // Left-click hold while playing triggers 3.0x boost, and window pointerup releases it
      act(() => {
        video.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
        vi.advanceTimersByTime(BOOST_DELAY_MS);
      });
      expect(screen.getByTestId('speed-boost-indicator')).toHaveTextContent('3.0x');
      expect(video.playbackRate).toBe(3.0);

      act(() => {
        window.dispatchEvent(new Event('pointerup'));
      });
      expect(screen.queryByTestId('speed-boost-indicator')).toBeNull();
      expect(video.playbackRate).toBe(1.0);
    });
  });
});

describe('keyboard and pointer playback controls', () => {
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

  function renderWithTracks() {
    const tracks = new Set<EventTarget>();
    const list = Object.assign(new EventTarget(), { [Symbol.iterator]: () => tracks.values() });
    vi.spyOn(HTMLMediaElement.prototype, 'textTracks', 'get').mockReturnValue(list as unknown as TextTrackList);
    const { container, unmount } = render(<VideoPlayer src="blob:lesson" fileName="lesson.mp4" onError={vi.fn()} />);
    const video = container.querySelector('video')!;
    const measure = vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 360));
    const track = Object.assign(new EventTarget(), { cues: [{ line: 0, size: 100, snapToLines: true }] });
    const cue = track.cues[0];
    const writes = vi.fn();
    let line = cue.line;
    Object.defineProperty(cue, 'line', {
      get: () => line,
      set(value: number) { line = value; writes(value); },
    });
    const change = (type: 'addtrack' | 'removetrack') => {
      if (type === 'addtrack') tracks.add(track);
      else tracks.delete(track);
      list.dispatchEvent(Object.assign(new Event(type), { track }));
    };
    const nextCue = () => track.dispatchEvent(new Event('cuechange'));
    const detach = () => tracks.delete(track);
    return { video, unmount, measure, cue, writes, change, nextCue, detach };
  }

  it('keeps one caption positioner when an asynchronous track outlives repeated control fades', async () => {
    const { video, measure, cue, writes, change, nextCue } = renderWithTracks();
    fireEvent.play(video);
    await act(async () => change('addtrack'));
    const visible = cue.line;
    expect(visible).toBeGreaterThan(0);
    expect(visible).toBeLessThan(94);
    for (let i = 0; i < 3; i++) {
      act(() => vi.advanceTimersByTime(3000));
      expect(cue.line).toBe(94);
      measure.mockClear();
      writes.mockClear();
      for (let j = 0; j < 5; j++) nextCue();
      expect(writes).not.toHaveBeenCalled();
      expect(measure).toHaveBeenCalledTimes(5);
      fireEvent.mouseMove(video);
      expect(writes.mock.calls).toEqual([[visible]]);
    }
  });

  it('detaches removed and unmounted tracks even when they arrived after mount', () => {
    const { change, nextCue, measure, unmount } = renderWithTracks();
    change('addtrack');
    change('removetrack');
    measure.mockClear();
    nextCue();
    expect(measure).not.toHaveBeenCalled();
    change('addtrack');
    measure.mockClear();
    nextCue();
    expect(measure).toHaveBeenCalledTimes(1);
    unmount();
    measure.mockClear();
    nextCue();
    change('addtrack');
    expect(measure).not.toHaveBeenCalled();
  });

  it('skips a detached track while its removetrack event is pending', () => {
    const { change, detach, measure, writes, nextCue } = renderWithTracks();
    change('addtrack');
    detach();
    measure.mockReturnValue(new DOMRect(0, -300, 640, 360));
    writes.mockClear();
    nextCue();
    expect(writes).not.toHaveBeenCalled();
    change('removetrack');
    change('addtrack');
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('repairs other cue settings without rewriting a stable line', () => {
    const { cue, change, writes, nextCue } = renderWithTracks();
    change('addtrack');
    writes.mockClear();
    cue.size = 100;
    nextCue();
    expect(cue.size).toBe(92);
    expect(writes).not.toHaveBeenCalled();
  });

  it('keeps the control bar visible with keyboard focus and describes a long position as a clock', () => {
    const { container } = render(<VideoPlayer src="blob:lesson" fileName="lesson.mp4" onError={vi.fn()} />);
    const video = container.querySelector('video')!;
    Object.defineProperty(video, 'duration', { configurable: true, value: 7200 });
    fireEvent.loadedMetadata(video);
    video.currentTime = 5405;
    fireEvent.timeUpdate(video);
    fireEvent.play(video);
    const slider = screen.getByRole('slider', { name: '播放进度' });
    act(() => slider.focus());
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    act(() => vi.advanceTimersByTime(3000));
    expect(slider).toHaveFocus();
    const controls = slider.closest('.opacity-100, .opacity-0');
    expect(controls).toHaveClass('opacity-100');
    expect(slider.closest('.opacity-0')).toBeNull();
    expect(slider).toHaveAttribute('aria-valuetext', '1:30:00 / 2:00:00');
    act(() => slider.blur());
    act(() => vi.advanceTimersByTime(3000));
    expect(controls).toHaveClass('opacity-0');
  });

  it('ignores secondary clicks, a second finger and motion after losing capture', () => {
    const onSeek = vi.fn();
    render(<MediaScrubber ariaLabel="Seek" currentTime={0} duration={100} onSeek={onSeek} />);
    const slider = screen.getByRole('slider', { name: 'Seek' });
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 100 } as DOMRect);
    const pointer = (type: string, pointerId: number, clientX: number, button = 0) => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button });
      Object.defineProperties(e, { pointerId: { value: pointerId }, pointerType: { value: button ? 'mouse' : 'touch' } });
      fireEvent(slider, e);
    };
    pointer('pointerdown', 5, 10, 2);
    pointer('pointerdown', 1, 20);
    pointer('pointerdown', 2, 90);
    pointer('pointermove', 2, 95);
    pointer('pointerup', 2, 95);
    pointer('pointermove', 1, 55);
    pointer('lostpointercapture', 1, 55);
    pointer('pointermove', 1, 80);
    expect(onSeek.mock.calls).toEqual([[20], [expect.closeTo(55, 9)]]);
    expect(slider).toHaveFocus();
  });

  it('opens without scrolling and keeps focus explicitly moved by a playback rate change', () => {
    render(
      <>
        <PlaybackRateMenu rate={1} onRateChange={() => screen.getByRole('button', { name: 'Other control' }).focus()} />
        <button>Other control</button>
      </>,
    );
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    fireEvent.click(screen.getByRole('button', { name: '播放速度' }));
    const choices = screen.getAllByRole('menuitemradio');
    expect(screen.getByRole('menuitemradio', { name: '1×' })).toHaveFocus();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(choices[3]).toHaveFocus();
    fireEvent.click(choices[3]);
    expect(screen.getByRole('button', { name: 'Other control' })).toHaveFocus();
  });

  it('uses the selected speed as the media element reload default, leaving temporary holds transient', () => {
    const { container } = render(<VideoPlayer src="blob:lesson" fileName="lesson.mp4" onError={vi.fn()} />);
    const video = container.querySelector('video')!;
    const trigger = screen.getByRole('button', { name: '播放速度' });
    const old = localStorage.getItem('dstu-media-player-rate');
    try {
      fireEvent.click(trigger);
      const choices = screen.getAllByRole('menuitemradio');
      fireEvent.keyDown(document.activeElement!, { key: 'End' });
      expect.soft(choices[choices.length - 1]).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: 'Home' });
      expect.soft(choices[0]).toHaveFocus();
      fireEvent.click(screen.getByRole('menuitemradio', { name: '1.75×' }));
      expect(trigger).toHaveFocus();
      expect(video.playbackRate).toBe(1.75);
      expect(video.defaultPlaybackRate).toBe(1.75);
      fireEvent.keyDown(screen.getByRole('group'), { key: 'ArrowRight' });
      act(() => vi.advanceTimersByTime(500));
      expect(video.playbackRate).toBe(3);
      expect(video.defaultPlaybackRate).toBe(1.75);
    } finally {
      if (old == null) localStorage.removeItem('dstu-media-player-rate');
      else localStorage.setItem('dstu-media-player-rate', old);
    }
  });
});
