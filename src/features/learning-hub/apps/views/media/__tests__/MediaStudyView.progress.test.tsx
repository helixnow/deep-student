import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MEDIA_STUDIO_FOCUS_SCOPE, useMediaStudioNavStore } from '@/features/media-studio/mediaStudioNavigation';
import { clearPendingMediaFocus, requestMediaSeekWithAck } from '../mediaRefEvents';
import { MediaStudyView } from '../MediaStudyView';
import { MediaStudyCompanionContext, MEDIA_STUDY_TRANSCRIPT_TAB } from '../mediaStudyCompanion';
import { mediaTranscriptApi, MediaCommandError } from '../mediaTranscriptApi';

const notify = vi.hoisted(() => vi.fn());
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/features/media-handout', () => ({ HandoutGenerateButton: () => null }));
vi.mock('@/features/learning-hub/useReferenceToChat', () => ({ useReferenceToChat: () => ({ referenceToChat: vi.fn() }) }));
vi.mock('@/features/chat/context/vfsRefApi', () => ({ uploadAttachmentBlob: vi.fn() }));
vi.mock('@/features/workbench/core/workbenchBus', () => ({ workbenchBus: { isEnabled: () => false } }));

const props = { resourceId: 'file_lecture', src: 'blob:lecture', fileName: '线性代数.mp4', onError: vi.fn() };
const ready = async (media: HTMLMediaElement, duration = 78) => {
  Object.defineProperty(media, 'duration', { configurable: true, value: duration });
  Object.defineProperty(media, 'readyState', { configurable: true, value: 4 });
  await act(async () => { fireEvent.loadedMetadata(media); });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(mediaTranscriptApi, 'get').mockResolvedValue({ status: 'none', segments: [], progress: null });
  vi.spyOn(mediaTranscriptApi, 'getProgress').mockResolvedValue(null);
  vi.spyOn(mediaTranscriptApi, 'setProgress').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  useMediaStudioNavStore.getState().closeStudy();
  clearPendingMediaFocus(props.resourceId);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('uses local video blobs without a CORS request and keeps network playback anonymous', async () => {
  const { container, rerender } = render(<MediaStudyView {...props} kind="video" />);
  const video = () => container.querySelector('video')!;
  expect(video()).not.toHaveAttribute('crossorigin');
  expect(video()).not.toHaveAttribute('poster');
  await ready(video());
  rerender(<MediaStudyView {...props} kind="video" src="https://example.org/lecture.mp4" />);
  expect(video()).toHaveAttribute('crossorigin', 'anonymous');
  rerender(<MediaStudyView {...props} kind="video" />);
  expect(video()).not.toHaveAttribute('crossorigin');
  expect(video()).not.toHaveAttribute('poster');
  await ready(video());
  expect(props.onError).not.toHaveBeenCalled();
});

it('replaces the Android WebView play icon while keeping the player controls', async () => {
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
  const { container, rerender } = render(<MediaStudyView {...props} kind="video" />);
  const video = () => container.querySelector('video')!;
  expect(video().poster).toMatch(/^data:image\/svg\+xml,/);
  expect(video()).not.toHaveAttribute('crossorigin');
  await ready(video());
  expect(video().controls).toBe(false);
  rerender(<MediaStudyView {...props} kind="video" src="https://example.org/lecture.mp4" />);
  expect(video().poster).toMatch(/^data:image\/svg\+xml,/);
  expect(video()).toHaveAttribute('crossorigin', 'anonymous');
});

it.each(['video', 'audio'] as const)('counts %s wall time at 2x, skipping buffering and using the pause event position', async kind => {
  const { container, unmount } = render(<MediaStudyView {...props} kind={kind} />);
  const el = container.querySelector(kind)!;
  await ready(el);
  el.playbackRate = 2;
  fireEvent.play(el);
  act(() => vi.advanceTimersByTime(650));
  el.currentTime = 1.3;
  fireEvent.timeUpdate(el);
  fireEvent.waiting(el);
  act(() => vi.advanceTimersByTime(5100));
  fireEvent.playing(el);
  act(() => vi.advanceTimersByTime(350));
  el.currentTime = 2;
  fireEvent.pause(el);
  await act(async () => {});
  expect(mediaTranscriptApi.setProgress).toHaveBeenCalledWith('file_lecture', {
    positionMs: 2000, durationMs: 78000, watchedDeltaMs: 1000, finished: false,
  });
  unmount();
  await act(async () => {});
  expect(mediaTranscriptApi.setProgress).toHaveBeenCalledTimes(1);
});

it('retains a touch seek across pagehide and a keyboard replay after reaching the end', async () => {
  const { container, unmount } = render(<MediaStudyView {...props} kind="video" />);
  const el = container.querySelector('video')!;
  await ready(el);
  const slider = screen.getByRole('slider', { name: '播放进度' });
  vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({ left: 10, width: 320 } as DOMRect);
  for (const [type, clientX] of [['pointerdown', 90], ['pointermove', 250], ['pointerup', 250]] as const) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX });
    Object.defineProperty(event, 'pointerType', { value: 'touch' });
    fireEvent(slider, event);
  }
  expect(el.currentTime).toBe(58.5);
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith('file_lecture', {
    positionMs: 58500, durationMs: 78000, watchedDeltaMs: 0, finished: false,
  });
  window.dispatchEvent(new Event('pageshow'));
  slider.focus();
  fireEvent.keyDown(slider, { key: 'End' });
  await act(async () => { fireEvent.play(el); });
  await act(async () => { fireEvent.ended(el); });
  expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith('file_lecture', expect.objectContaining({
    positionMs: 78000, finished: true,
  }));
  fireEvent.keyDown(slider, { key: 'Home' });
  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  expect(slider).toHaveFocus();
  expect(slider).toHaveAttribute('aria-valuenow', '5');
  unmount();
  expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith('file_lecture', expect.objectContaining({
    positionMs: 5000, finished: false,
  }));
});

it('notifies once for an actual delayed resume, then leaves a manually selected time alone', async () => {
  let complete!: () => void;
  vi.mocked(mediaTranscriptApi.getProgress).mockImplementation(() => new Promise(resolve => {
    complete = () => resolve({ lastPositionMs: 5405000, durationMs: 7200000, watchedMs: 2700000, finished: false });
  }));
  const { container, unmount } = render(<MediaStudyView {...props} kind="audio" />);
  const el = container.querySelector('audio')!;
  await ready(el, 7200);
  act(() => vi.advanceTimersByTime(1500));
  expect(notify).not.toHaveBeenCalled();
  await act(async () => complete());
  expect(el.currentTime).toBe(5405);
  expect(notify).toHaveBeenCalledWith('info', '已从 1:30:05 继续播放');
  fireEvent.keyDown(screen.getByRole('slider', { name: '播放进度' }), { key: 'ArrowLeft' });
  unmount();
  expect(mediaTranscriptApi.setProgress).toHaveBeenCalledWith('file_lecture', expect.objectContaining({ positionMs: 5400000 }));
});

it('settles progress on background listening and saves the true end even when ended capture unmounts the player', async () => {
  const refresh = vi.fn();
  const value = {
    tabs: [], activeTab: MEDIA_STUDY_TRANSCRIPT_TAB, onActiveTabChange: vi.fn(), ariaLabel: '学习',
    onProgressSettled: refresh,
  };
  function Study({ active }: { active: boolean }) {
    const [listening, setListening] = React.useState(true);
    return listening ? (
      <div hidden={!active} onEndedCapture={() => setListening(false)}>
        <MediaStudyCompanionContext.Provider value={value}>
          <MediaStudyView {...props} kind="audio" isActive={active} />
        </MediaStudyCompanionContext.Provider>
      </div>
    ) : null;
  }
  const { container, rerender } = render(<Study active />);
  const el = container.querySelector('audio')!;
  await ready(el);
  fireEvent.play(el);
  el.currentTime = 70;
  fireEvent.timeUpdate(el);
  await act(async () => rerender(<Study active={false} />));
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith('file_lecture', expect.objectContaining({ positionMs: 70000 }));
  el.currentTime = 78;
  await act(async () => { fireEvent.ended(el); });
  expect(el.isConnected).toBe(false);
  expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith('file_lecture', expect.objectContaining({ positionMs: 78000, finished: true }));
});

it('reports progress errors without interrupting playback or exposing host details', async () => {
  vi.mocked(mediaTranscriptApi.getProgress).mockRejectedValue(new MediaCommandError('database-failed', 'private-db'));
  vi.mocked(mediaTranscriptApi.setProgress).mockRejectedValue(new MediaCommandError('database-failed', 'private-db'));
  const { container, unmount } = render(<MediaStudyView {...props} kind="video" />);
  const el = container.querySelector('video')!;
  await ready(el);
  expect(notify).toHaveBeenCalledWith('warning', expect.stringContaining('读取'));
  fireEvent.play(el);
  el.currentTime = 20;
  await act(async () => { fireEvent.pause(el); });
  unmount();
  await act(async () => {});
  expect(notify).toHaveBeenLastCalledWith('warning', expect.stringContaining('00:20'));
  expect(notify).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(notify.mock.calls)).not.toContain('private-db');
  expect(props.onError).not.toHaveBeenCalled();
});

it('stops counting when a source fails while the player stays mounted', async () => {
  const view = render(<MediaStudyView {...props} kind="video" />);
  const el = view.container.querySelector('video')!;
  await ready(el);
  fireEvent.play(el);
  act(() => vi.advanceTimersByTime(1500));
  el.currentTime = 1.5;
  fireEvent.timeUpdate(el);
  await act(async () => { fireEvent.error(el); });
  expect(props.onError).toHaveBeenCalled();
  await act(async () => { vi.advanceTimersByTime(30000); });
  view.unmount();
  expect(vi.mocked(mediaTranscriptApi.setProgress).mock.calls.map(([, update]) => update.watchedDeltaMs))
    .toEqual([1500]);
});

it('ignores an old source read and respects a seek before the new source read resolves', async () => {
  let finishOld!: () => void;
  let finishNew!: () => void;
  const position = { lastPositionMs: 25000, durationMs: 78000, watchedMs: 12000, finished: false };
  vi.mocked(mediaTranscriptApi.getProgress)
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = () => resolve(position); }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNew = () => resolve(position); }));
  const view = render(<MediaStudyView {...props} kind="video" />);
  await ready(view.container.querySelector('video')!);
  view.rerender(<MediaStudyView {...props} kind="video" src="blob:replacement" />);
  const replacement = view.container.querySelector('video')!;
  await ready(replacement);
  await act(async () => finishOld());
  expect(replacement.currentTime).toBe(0);
  fireEvent.keyDown(screen.getByRole('slider', { name: '播放进度' }), { key: 'ArrowRight' });
  await act(async () => finishNew());
  expect(replacement.currentTime).toBe(5);
  expect(notify).not.toHaveBeenCalled();
  view.unmount();
  expect(mediaTranscriptApi.setProgress).toHaveBeenCalledWith('file_lecture', expect.objectContaining({ positionMs: 5000 }));
});

it('keeps a newer window’s pause when the older paused drag has not flushed yet', async () => {
  const old = render(<MediaStudyView {...props} kind="audio" focusScopeId="left" />);
  const other = render(<MediaStudyView {...props} kind="audio" focusScopeId="right" />);
  const a = old.container.querySelector('audio')!;
  const b = other.container.querySelector('audio')!;
  await ready(a, 7200);
  await ready(b, 7200);
  a.currentTime = 5400.25;
  fireEvent.timeUpdate(a);
  fireEvent.play(b);
  act(() => vi.advanceTimersByTime(250));
  b.currentTime = 70.25;
  await act(async () => { fireEvent.pause(b); });
  await act(async () => { vi.advanceTimersByTime(1000); });
  old.unmount();
  other.unmount();
  await act(async () => {});
  expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith(props.resourceId, expect.objectContaining({
    positionMs: 70250, watchedDeltaMs: 250,
  }));
});

it('preserves a manual Home at zero while the long recording resume request is in flight', async () => {
  let finish!: () => void;
  vi.mocked(mediaTranscriptApi.getProgress).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ lastPositionMs: 5400000, durationMs: 7200000, watchedMs: 9000, finished: false });
  }));
  const page = render(<MediaStudyView {...props} kind="audio" />);
  const el = page.container.querySelector('audio')!;
  await ready(el, 7200);
  fireEvent.keyDown(screen.getByRole('slider', { name: '播放进度' }), { key: 'Home' });
  await act(async () => finish());
  expect(el.currentTime).toBe(0);
  expect(notify).not.toHaveBeenCalled();
  page.unmount();
  expect(mediaTranscriptApi.setProgress).toHaveBeenCalledWith(props.resourceId, expect.objectContaining({
    positionMs: 0, watchedDeltaMs: 0, finished: false,
  }));
});

it('settles an accumulated video rewind on immediate exit before the decoder seek', async () => {
  const page = render(<MediaStudyView {...props} kind="video" />);
  const el = page.container.querySelector('video')!;
  await ready(el, 7200);
  el.currentTime = 5405.25;
  fireEvent.timeUpdate(el);
  const group = screen.getByRole('group', { name: props.fileName });
  fireEvent.keyDown(group, { key: 'j' });
  fireEvent.keyDown(group, { key: 'j' });
  expect(el.currentTime).toBe(5405.25);
  page.unmount();
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(mediaTranscriptApi.setProgress).toHaveBeenLastCalledWith(props.resourceId, expect.objectContaining({
    positionMs: 5385250, watchedDeltaMs: 0,
  }));
});

it('does not let an accumulated rewind replace a later slider seek or scoped reference', async () => {
  const page = render(<MediaStudyView {...props} kind="video" focusScopeId="reader" />);
  const el = page.container.querySelector('video')!;
  await ready(el, 7200);
  el.currentTime = 5405;
  fireEvent.timeUpdate(el);
  const group = screen.getByRole('group', { name: props.fileName });
  const slider = screen.getByRole('slider', { name: '播放进度' });
  fireEvent.keyDown(group, { key: 'j' });
  fireEvent.keyDown(slider, { key: 'Home' });
  await act(async () => { vi.advanceTimersByTime(750); });
  expect.soft(el.currentTime).toBe(0);
  fireEvent.keyDown(group, { key: 'l' });
  fireEvent(document, new CustomEvent('media-ref:focus', {
    detail: { resourceId: props.resourceId, seconds: 90, play: false, targetScopeId: 'reader' },
  }));
  expect(el.currentTime).toBe(90);
  await act(async () => { vi.advanceTimersByTime(750); });
  expect(el.currentTime).toBe(90);
});

it.each(['ready', 'loading'])('applies an acknowledged seek once with a second player %s', async state => {
  const { container } = render(<>
    <MediaStudyView {...props} kind="audio" />
    <MediaStudyView {...props} kind="audio" focusScopeId={MEDIA_STUDIO_FOCUS_SCOPE} />
  </>);
  const [file, studio] = container.querySelectorAll('audio');
  await ready(file);
  if (state === 'ready') await ready(studio);

  const seek = (targetScopeId?: string) => {
    let receipt!: Promise<boolean>;
    act(() => {
      receipt = requestMediaSeekWithAck({ resourceId: props.resourceId, seconds: 42, targetScopeId });
    });
    return receipt;
  };
  await expect(seek()).resolves.toBe(true);
  if (state === 'loading') await ready(studio);
  expect([file.currentTime, studio.currentTime]).toEqual([42, 0]);
  expect(vi.mocked(HTMLMediaElement.prototype.play).mock.contexts).toEqual([file]);

  // A later request to the same timestamp can still target the other player.
  await expect(seek(MEDIA_STUDIO_FOCUS_SCOPE)).resolves.toBe(true);
  expect(studio.currentTime).toBe(42);
  expect(vi.mocked(HTMLMediaElement.prototype.play).mock.contexts).toEqual([file, studio]);
});

it('retires an undelivered seek when its player becomes inactive before metadata', async () => {
  const acknowledge = vi.fn();
  const page = render(<MediaStudyView {...props} kind="video" focusScopeId="reader" />);
  const el = page.container.querySelector('video')!;
  fireEvent(document, new CustomEvent('media-ref:focus', {
    detail: { resourceId: props.resourceId, seconds: 12, targetScopeId: 'reader', acknowledge },
  }));
  page.rerender(<MediaStudyView {...props} kind="video" focusScopeId="reader" isActive={false} />);
  await ready(el);
  page.rerender(<MediaStudyView {...props} kind="video" focusScopeId="reader" />);
  expect(el.currentTime).toBe(0);
  expect(el.play).not.toHaveBeenCalled();
  expect(acknowledge).toHaveBeenCalledWith(false);
});

it('does not pulse a stale citation when subtitles arrive after a manual seek', async () => {
  let finish!: () => void;
  vi.mocked(mediaTranscriptApi.get).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ status: 'completed', progress: null, segments: [
      { idx: 0, startMs: 10000, endMs: 14000, text: '第一句', status: 'done' },
      { idx: 1, startMs: 15000, endMs: 20000, text: '第二句', status: 'done' },
    ] });
  }));
  const page = render(<MediaStudyView {...props} kind="audio" focusScopeId="reader" />);
  const el = page.container.querySelector('audio')!;
  await ready(el);
  fireEvent(document, new CustomEvent('media-ref:focus', {
    detail: { resourceId: props.resourceId, seconds: 11, play: false, targetScopeId: 'reader' },
  }));
  expect(el.currentTime).toBe(11);
  fireEvent.keyDown(screen.getByRole('slider', { name: '播放进度' }), { key: 'ArrowRight' });
  await act(async () => finish());
  expect(el.currentTime).toBe(16);
  expect(page.container.querySelector('[aria-current="true"]')).toHaveTextContent('第二句');
  expect(page.container.querySelector('[data-cue-pulse]')).toBeNull();
});

it('keeps system seek and pause with the playing window when another window opens and closes', async () => {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
  const session = {
    metadata: null,
    playbackState: 'none',
    setPositionState: vi.fn(),
    setActionHandler: (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      handlers.set(action, handler);
    },
  };
  const original = navigator.mediaSession;
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session });
  try {
    const a = render(<MediaStudyView {...props} kind="audio" focusScopeId="first" />);
    const audio = a.container.querySelector('audio')!;
    await ready(audio, 7200);
    audio.currentTime = 5400.5;
    fireEvent.play(audio);
    fireEvent.timeUpdate(audio);
    const b = render(<MediaStudyView {...props} kind="video" focusScopeId="second" resourceId="file_other" />);
    const video = b.container.querySelector('video')!;
    await ready(video, 100);
    act(() => { handlers.get('seekbackward')?.({ action: 'seekbackward', seekOffset: 10 }); });
    expect.soft(audio.currentTime).toBe(5390.5);
    expect.soft(video.currentTime).toBe(0);
    expect.soft(session.playbackState).toBe('playing');
    expect.soft(session.setPositionState).toHaveBeenLastCalledWith(expect.objectContaining({
      duration: 7200, position: 5390.5,
    }));
    b.unmount();
    const pause = vi.spyOn(audio, 'pause');
    act(() => { handlers.get('pause')?.({ action: 'pause' }); });
    expect(pause).toHaveBeenCalledTimes(1);
    a.unmount();
    expect(handlers.get('seekbackward')).toBeNull();
  } finally {
    Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: original });
  }
});

it('moves the system controls to the playing window and restores the previous one after close', async () => {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
  const original = navigator.mediaSession;
  Object.defineProperty(navigator, 'mediaSession', {
    configurable: true,
    value: {
      setActionHandler: (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
        handlers.set(action, handler);
      },
    },
  });
  try {
    const a = render(<MediaStudyView {...props} kind="audio" focusScopeId="first" />);
    const b = render(<MediaStudyView {...props} kind="audio" focusScopeId="second" />);
    const one = a.container.querySelector('audio')!;
    const two = b.container.querySelector('audio')!;
    await ready(one);
    await ready(two);
    fireEvent.play(one);
    act(() => { handlers.get('seekto')?.({ action: 'seekto', seekTime: 22 }); });
    expect.soft([one.currentTime, two.currentTime]).toEqual([22, 0]);
    fireEvent.pause(one);
    fireEvent.play(two);
    act(() => { handlers.get('seekto')?.({ action: 'seekto', seekTime: 34 }); });
    b.unmount();
    act(() => { handlers.get('seekto')?.({ action: 'seekto', seekTime: 50 }); });
    expect([one.currentTime, two.currentTime]).toEqual([50, 34]);
    a.unmount();
  } finally {
    Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: original });
  }
});

it('does not let a failed first play replace an already playing source with a fallback', async () => {
  let rejectFirst!: () => void;
  vi.mocked(HTMLMediaElement.prototype.play).mockImplementationOnce(() => new Promise<void>((_, reject) => {
    rejectFirst = () => reject(new DOMException('blocked', 'NotAllowedError'));
  }));
  const page = render(<MediaStudyView {...props} kind="audio" />);
  const el = page.container.querySelector('audio')!;
  await ready(el);
  const play = screen.getByRole('button', { name: '播放' });
  fireEvent.click(play);
  fireEvent.click(play);
  await act(async () => { fireEvent.playing(el); });
  await act(async () => rejectFirst());
  expect(el.play).toHaveBeenCalledTimes(2);
  expect(props.onError).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '暂停' })).toBeEnabled();
});

it('does not start the delayed single tap when a video is covered before the double tap deadline', async () => {
  const page = render(<MediaStudyView {...props} kind="video" />);
  const el = page.container.querySelector('video')!;
  await ready(el);
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 360 } as DOMRect);
  const tap = new MouseEvent('pointerdown', { bubbles: true, clientX: 35 });
  Object.defineProperty(tap, 'pointerType', { value: 'touch' });
  fireEvent(el, tap);
  fireEvent.pointerUp(el);
  fireEvent.click(el, { clientX: 35 });
  page.rerender(<MediaStudyView {...props} kind="video" isActive={false} />);
  await act(async () => { vi.advanceTimersByTime(450); });
  expect(el.play).not.toHaveBeenCalled();
});

it('drops the temporary speed boost when leaving the player, even without a keyup or blur', async () => {
  const page = render(<MediaStudyView {...props} kind="video" />);
  const el = page.container.querySelector('video')!;
  await ready(el);
  el.playbackRate = 1.5;
  fireEvent.play(el);
  fireEvent.keyDown(screen.getByRole('group', { name: props.fileName }), { key: 'ArrowRight' });
  act(() => vi.advanceTimersByTime(500));
  expect(el.playbackRate).toBe(3);
  page.rerender(<MediaStudyView {...props} kind="video" isActive={false} />);
  expect(el.playbackRate).toBe(1.5);
  expect(screen.queryByTestId('speed-boost-indicator')).toBeNull();
});

it.each(['cold', 'ready', 'closed'] as const)('hands off playback only to the requested studio view (%s)', async scenario => {
  const preview = render(<MediaStudyView {...props} kind="audio" focusScopeId="preview" />);
  const from = preview.container.querySelector('audio')!;
  await ready(from, 7200);
  Object.defineProperty(from, 'paused', { configurable: true, value: false });
  from.currentTime = 5400.75;
  fireEvent.play(from);
  fireEvent.timeUpdate(from);
  const studio = render(<MediaStudyView {...props} kind="audio" focusScopeId={MEDIA_STUDIO_FOCUS_SCOPE} />);
  const destination = studio.container.querySelector('audio')!;
  if (scenario === 'ready') await ready(destination, 7200);
  fireEvent.click(within(preview.container).getByRole('button', { name: '在音视频中学习' }));
  expect(useMediaStudioNavStore.getState().activeResourceId).toBe(props.resourceId);
  expect(from.pause).toHaveBeenCalled();
  if (scenario === 'closed') {
    useMediaStudioNavStore.getState().closeStudy();
    useMediaStudioNavStore.getState().openStudy(props.resourceId);
  }
  if (scenario === 'cold') {
    const another = render(<MediaStudyView {...props} kind="audio" focusScopeId="other" />);
    const unrelated = another.container.querySelector('audio')!;
    await ready(unrelated, 7200);
    expect.soft(unrelated.currentTime).toBe(0);
  }
  if (scenario !== 'ready') await ready(destination, 7200);
  await act(async () => { vi.advanceTimersByTime(5100); });
  expect(destination.currentTime).toBe(scenario === 'closed' ? 0 : 5400.75);
  const plays = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts;
  expect(plays).toHaveLength(scenario === 'closed' ? 0 : 1);
  if (scenario !== 'closed') expect(plays[0]).toBe(destination);
});

it('keeps a replaced video paused if it finished loading after the user switched away', async () => {
  const page = render(<MediaStudyView {...props} kind="video" />);
  const el = page.container.querySelector('video')!;
  await ready(el, 7200);
  el.currentTime = 5400.25;
  fireEvent.play(el);
  fireEvent.timeUpdate(el);
  page.rerender(<MediaStudyView {...props} kind="video" src="blob:new" isActive={false} />);
  const next = page.container.querySelector('video')!;
  expect(next).not.toBe(el);
  await ready(next, 7200);
  expect(next.currentTime).toBe(5400.25);
  expect(next.play).not.toHaveBeenCalled();
});

it('restores the displayed rewind when changing video sources before seek commit', async () => {
  const page = render(<MediaStudyView {...props} kind="video" />);
  const el = page.container.querySelector('video')!;
  await ready(el, 7200);
  el.currentTime = 5400.25;
  fireEvent.timeUpdate(el);
  fireEvent.keyDown(screen.getByRole('group', { name: props.fileName }), { key: 'j' });
  page.rerender(<MediaStudyView {...props} kind="video" src="blob:replacement" />);
  const next = page.container.querySelector('video')!;
  await ready(next, 7200);
  expect(next.currentTime).toBe(5390.25);
});

it('saves a new paused seek even when this player previously submitted the same position', async () => {
  const a = render(<MediaStudyView {...props} kind="audio" />);
  const b = render(<MediaStudyView {...props} kind="audio" />);
  const first = a.container.querySelector('audio')!;
  const second = b.container.querySelector('audio')!;
  await ready(first, 120);
  await ready(second, 120);
  first.currentTime = 20;
  fireEvent.timeUpdate(first);
  await act(async () => { vi.advanceTimersByTime(1000); });
  second.currentTime = 90;
  fireEvent.timeUpdate(second);
  await act(async () => { vi.advanceTimersByTime(1000); });
  const slider = within(a.container).getByRole('slider', { name: '播放进度' });
  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  fireEvent.keyDown(slider, { key: 'ArrowLeft' });
  await act(async () => { vi.advanceTimersByTime(1000); });
  b.unmount();
  a.unmount();
  await act(async () => {});
  expect(vi.mocked(mediaTranscriptApi.setProgress).mock.calls.map(([, write]) => write.positionMs))
    .toEqual([20000, 90000, 20000]);
});

it('waits for a newer pause queued while the reopened player is still waiting for an earlier write', async () => {
  let released = 0;
  const release: Array<() => void> = [];
  vi.mocked(mediaTranscriptApi.setProgress).mockImplementation((_id, update) => new Promise(resolve => {
    release.push(() => { released = update.positionMs ?? 0; resolve(); });
  }));
  vi.mocked(mediaTranscriptApi.getProgress).mockImplementation(async () => ({
    lastPositionMs: released, durationMs: 7200000, watchedMs: 0, finished: false,
  }));
  const a = render(<MediaStudyView {...props} kind="audio" />);
  const writer = a.container.querySelector('audio')!;
  await ready(writer, 7200);
  fireEvent.play(writer);
  writer.currentTime = 5400;
  fireEvent.pause(writer);
  const b = render(<MediaStudyView {...props} kind="audio" />);
  const reopened = b.container.querySelector('audio')!;
  await ready(reopened, 7200);
  fireEvent.play(writer);
  writer.currentTime = 5390;
  fireEvent.pause(writer);
  await act(async () => release[0]());
  expect.soft(reopened.currentTime).toBe(0);
  await act(async () => release[1]());
  expect(reopened.currentTime).toBe(5390);
});
