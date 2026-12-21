import React from 'react';
import { handleAndroidBack } from '@/app/navigation/androidBackCoordinator';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindPendingLectureMediaRefs,
  buildLectureSynthesisPrompt,
  computeLectureSeekSeconds,
  createLectureTimelineTracker,
  stripPendingLectureMediaRefs,
  type LectureRecordingResult,
} from '../../lectureAudioSync';
import { NoteLectureRecorderBar } from '../NoteLectureRecorderBar';
import { inferLectureAudioExt } from '../../inlineCopilotBridge';

class MockMediaRecorder {
  static isTypeSupported = vi.fn(() => true);
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm;codecs=opus';
  ondataavailable: ((ev: BlobEvent) => void) | null = null;
  onstop: ((ev: Event) => void) | null = null;

  start(): void {
    this.state = 'recording';
  }

  pause(): void {
    this.state = 'paused';
  }

  resume(): void {
    this.state = 'recording';
  }

  stop(): void {
    this.state = 'inactive';
    this.ondataavailable?.({
      data: new Blob(['opus-chunk'], { type: this.mimeType }),
    } as BlobEvent);
    this.onstop?.(new Event('stop'));
  }
}

describe('lectureAudioSync & NoteLectureRecorderBar', () => {
  it('keeps the recorded container even when both streams use Opus', () => {
    expect(inferLectureAudioExt('audio/webm;codecs=opus')).toBe('webm');
    expect(inferLectureAudioExt('audio/ogg;codecs=opus')).toBe('ogg');
    expect(inferLectureAudioExt('audio/mp4;codecs=mp4a.40.2')).toBe('m4a');
  });

  it('binds only this lecture’s markers, including escaped rich editor text, exactly once', () => {
    const tracker = createLectureTimelineTracker();
    tracker.start(0);
    tracker.markConfusedSpot({ nowMs: 9000, label: '此处待复盘' });
    const spots = tracker.getConfusedSpots();
    const asset = 'notes_assets/_global/note_1/clip.webm';
    const input = '先看 \\[00:05 · 此处待复盘] 与 [00:05 · 个人批注] 以及 [00:05 · 此处待复盘](mediaref://file_1?t=5)';
    const bound = bindPendingLectureMediaRefs(input, asset, spots);
    expect(bound).toBe('先看 [00:05 · 此处待复盘](mediaref://notes_assets%2F_global%2Fnote_1%2Fclip.webm?t=5) 与 [00:05 · 个人批注] 以及 [00:05 · 此处待复盘](mediaref://file_1?t=5)');
    expect(bindPendingLectureMediaRefs(bound, asset, spots)).toBe(bound);
  });

  const originalMediaRecorder = globalThis.MediaRecorder;
  const originalMediaDevices = navigator.mediaDevices;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  it('keeps each label paired with its own seek offset when timestamps coincide', () => {
    const spots = [
      { id: 'a', createdElapsedMs: 84_000, seekSeconds: 79, formattedTime: '01:24', label: '01:24 · 波函数' },
      { id: 'b', createdElapsedMs: 84_200, seekSeconds: 80, formattedTime: '01:24', label: '坍缩' },
    ];
    const input = '[01:24 · 波函数] [01:24 · 坍缩] [01:24 · 个人批注]';
    const bound = bindPendingLectureMediaRefs(input, 'file_1', spots);
    expect(bound).toBe('[01:24 · 波函数](mediaref://file_1?t=79) [01:24 · 坍缩](mediaref://file_1?t=80) [01:24 · 个人批注]');
    expect(bindPendingLectureMediaRefs(bound, 'file_1', spots)).toBe(bound);
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: originalMediaRecorder,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    });
    vi.restoreAllMocks();
  });

  it('computes 4-second cognitive pre-roll seek math, tracks paragraph timestamps, and builds Granola synthesis prompt', () => {
    expect(computeLectureSeekSeconds(0)).toBe(0);
    expect(computeLectureSeekSeconds(2800, 4000)).toBe(0);
    expect(computeLectureSeekSeconds(19_400, 4000)).toBe(15);

    const tracker = createLectureTimelineTracker({ sessionId: 'lec_test', preRollMs: 4000 });
    tracker.start(1000);
    // Typed at t = 16.5s -> seek = floor((15500 - 4000)/1000) = 11s ("00:11")
    const anchor = tracker.recordParagraphActivity({
      blockKey: 'blk_1',
      linePreview: '- 拉格朗日中值定理条件：闭区间连续、开区间可导',
      nowMs: 16_500,
    });
    expect(anchor).toMatchObject({
      seekSeconds: 11,
      formattedTime: '00:11',
    });

    // Later typo fix at t = 50s preserves initial 00:11 lecture moment
    const updated = tracker.recordParagraphActivity({
      blockKey: 'blk_1',
      linePreview: '- 拉格朗日中值定理条件：闭区间连续，开区间可导',
      nowMs: 51_000,
    });
    expect(updated?.seekSeconds).toBe(11);

    const spot = tracker.markConfusedSpot({
      label: '此处待复盘',
      contextSnippet: '柯西辅助函数构造',
      nowMs: 69_000, // elapsed 68s -> seek 64s ("01:04")
    });
    expect(spot?.formattedTime).toBe('01:04');

    const prompt = buildLectureSynthesisPrompt({
      roughOutlineMarkdown: '## 中值定理\n- 闭区间连续、开区间可导',
      transcriptText: '大家注意，构造辅助函数 phi(x) 的几何意义是减去割线斜率……',
      courseTitle: '数学分析（上）',
      audioAssetId: 'file_lec_09',
      paragraphAnchors: tracker.getParagraphAnchors(),
      confusedSpots: tracker.getConfusedSpots(),
    });

    expect(prompt).toContain('最高优先级的章节骨架');
    expect(prompt).toContain('[媒体@file_lec_09:mm:ss]');
    expect(prompt).toContain('[00:11]');
    expect(prompt).toContain('[01:04] 此处待复盘（上下文：柯西辅助函数构造）');

    const rebound = bindPendingLectureMediaRefs(
      '重点见 [01:04 · 此处待复盘](mediaref://pending-lecture-audio?t=64) 与 [00:11 · 边界条件]',
      'file_lec_09',
    );
    expect(rebound).toBe(
      '重点见 [01:04 · 此处待复盘](mediaref://file_lec_09?t=64) 与 [00:11 · 边界条件](mediaref://file_lec_09?t=11)',
    );
    expect(
      stripPendingLectureMediaRefs('残留 [01:04 · 此处待复盘](mediaref://pending-lecture-audio?t=64)'),
    ).toBe('残留 [01:04 · 此处待复盘]');
  });

  function installRecorder(Recorder = MockMediaRecorder) {
    const stop = vi.fn();
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
    Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: Recorder });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    return { stop, getUserMedia };
  }

  async function startLecture() {
    const start = await screen.findByRole('button', { name: '开始课堂录音' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    return screen.findByRole('button', { name: '结束并整理' });
  }

  it('keeps a saved-only receipt visible in compact mode and retries only the handoff, including after cancellation', async () => {
    installRecorder();
    let complete!: (success: boolean) => void;
    const retryHandoff = vi.fn((_signal: AbortSignal) => new Promise<boolean>(resolve => { complete = resolve; }));
    const onFinishRecording = vi.fn(async () => ({
      savedAsset: true, ok: false, error: 'chat unavailable', retryHandoff,
    }));
    const onSessionActiveChange = vi.fn();
    render(<NoteLectureRecorderBar open compact onClose={vi.fn()} noteId="A"
      onFinishRecording={onFinishRecording} onSessionActiveChange={onSessionActiveChange} />);
    fireEvent.click(await startLecture());
    expect(await screen.findByRole('alert')).toHaveTextContent('录音已保存');
    expect(screen.getByRole('alert')).toHaveTextContent('尚未确认整理请求是否已放入对话草稿');
    expect(onSessionActiveChange).toHaveBeenLastCalledWith(true);
    expect(screen.queryByTestId('lecture-recorder-retry-btn')).toBeNull();
    expect(screen.queryByTestId('lecture-recorder-export-backup-btn')).toBeNull();
    const retry = screen.getByRole('button', { name: '重试送到对话' });
    fireEvent.click(retry);
    expect(screen.getByRole('region')).toHaveAttribute('aria-busy', 'true');
    fireEvent.keyDown(screen.getByRole('button', { name: '取消重试' }), { key: 'Escape' });
    expect(retryHandoff.mock.calls[0][0].aborted).toBe(true);
    await act(async () => { complete(true); });
    expect(screen.getByRole('alert')).toHaveTextContent('尚未确认整理请求是否已放入对话草稿');
    fireEvent.click(screen.getByRole('button', { name: '重试送到对话' }));
    await act(async () => { complete(true); });
    expect(screen.getByRole('status')).toHaveTextContent('对话草稿');
    expect(onSessionActiveChange).toHaveBeenLastCalledWith(false);
    expect(onFinishRecording).toHaveBeenCalledTimes(1);
    expect(retryHandoff).toHaveBeenCalledTimes(2);
  });

  it('never reports delivery without an explicit acknowledgment or suggests saving an archived asset again', async () => {
    installRecorder();
    render(<NoteLectureRecorderBar open onClose={vi.fn()} noteId="A"
      onFinishRecording={() => ({ savedAsset: true })} />);
    fireEvent.click(await startLecture());
    expect(await screen.findByRole('alert')).toHaveTextContent('录音已保存');
    expect(screen.queryByTestId('lecture-recorder-retry-btn')).toBeNull();
    expect(screen.queryByText(/已送达/)).toBeNull();
  });

  it('preserves unsaved audio until discard is explicitly confirmed, including when the outer toggle is shown', async () => {
    installRecorder();
    const close = vi.fn();
    const onFinishRecording = vi.fn(async () => ({ ok: true, savedAsset: false }));
    render(<NoteLectureRecorderBar open hideCloseButton onClose={close} onFinishRecording={onFinishRecording} />);
    fireEvent.click(await startLecture());
    expect(await screen.findByTestId('lecture-recorder-retry-btn')).toBeInTheDocument();
    const discard = screen.getByRole('button', { name: '放弃录音' });
    fireEvent.click(discard);
    const keep = screen.getByRole('button', { name: '保留录音' });
    expect(keep).toHaveFocus();
    fireEvent.keyDown(keep, { key: 'Escape' });
    expect(screen.getByRole('button', { name: '放弃录音' })).toHaveFocus();
    expect(screen.getByTestId('lecture-recorder-export-backup-btn')).toBeEnabled();
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '放弃录音' }));
    fireEvent.click(screen.getByRole('button', { name: '确认放弃' }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(onFinishRecording).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('lecture-recorder-export-backup-btn')).toBeNull();
  });

  it('isolates late permission errors from a new recording and suppresses duplicate start requests', async () => {
    const { stop, getUserMedia } = installRecorder();
    let rejectOld!: (error: Error) => void;
    getUserMedia.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    const props = { open: true, onClose: vi.fn(), onFinishRecording: vi.fn() };
    const view = render(<NoteLectureRecorderBar {...props} noteId="A" />);
    const start = screen.getByRole('button', { name: '开始课堂录音' });
    fireEvent.click(start);
    fireEvent.click(start);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    view.rerender(<NoteLectureRecorderBar {...props} noteId="B" />);
    await startLecture();
    await act(async () => { rejectOld(new Error('old denial')); });
    expect(stop).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    view.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('releases acquired tracks when constructing the recorder fails', async () => {
    const { stop } = installRecorder(class extends MockMediaRecorder {
      constructor() { super(); throw new Error('unsupported encoding'); }
    });
    render(<NoteLectureRecorderBar open onClose={vi.fn()} onFinishRecording={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '开始课堂录音' }));
    await screen.findByRole('alert');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('does not offer note A’s failed audio to note B when the save returns late', async () => {
    const { stop } = installRecorder();
    let fail!: () => void;
    const finishA = vi.fn(() => new Promise<{ savedAsset: boolean; ok: boolean }>(resolve => {
      fail = () => resolve({ savedAsset: false, ok: false });
    }));
    const props = { open: true, onClose: vi.fn() };
    const view = render(<NoteLectureRecorderBar {...props} noteId="A" onFinishRecording={finishA} />);
    fireEvent.click(await startLecture());
    await waitFor(() => expect(finishA).toHaveBeenCalledTimes(1));
    const finishB = vi.fn(async () => ({ ok: true, savedAsset: true }));
    view.rerender(<NoteLectureRecorderBar {...props} noteId="B" onFinishRecording={finishB} />);
    await act(async () => { fail(); });
    expect(screen.queryByTestId('lecture-recorder-retry-btn')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(await startLecture());
    await waitFor(() => expect(finishB).toHaveBeenCalledTimes(1));
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('reports an empty capture without requesting synthesis or claiming an audio file was saved', async () => {
    installRecorder(class extends MockMediaRecorder {
      stop() { this.state = 'inactive'; this.onstop?.(new Event('stop')); }
    });
    const onFinishRecording = vi.fn();
    render(<NoteLectureRecorderBar open onClose={vi.fn()} onFinishRecording={onFinishRecording} />);
    fireEvent.click(await startLecture());
    await act(async () => {});
    expect(onFinishRecording).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('未录到音频');
    expect(screen.getByRole('button', { name: '开始课堂录音' })).toBeEnabled();
  });

  it('preserves captured chunks if the microphone stream ends unexpectedly and waits for an explicit save', async () => {
    const recorders: MockMediaRecorder[] = [];
    const { stop } = installRecorder(class extends MockMediaRecorder {
      start() { super.start(); recorders.push(this); }
    });
    const save = vi.fn(async (_result: LectureRecordingResult) => ({ savedAsset: true, ok: true }));
    render(<NoteLectureRecorderBar open onClose={vi.fn()} onFinishRecording={save} />);
    await startLecture();
    act(() => recorders[0].stop());
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent('录音意外中断');
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('lecture-recorder-retry-btn'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0].audioBlob?.size).toBe(10);
    expect(screen.getByRole('status')).toHaveTextContent('对话草稿');
  });

  it('shows an export failure without clearing the only copy of the recording', async () => {
    installRecorder();
    const save = vi.fn(async () => ({ savedAsset: false, ok: false, error: 'disk full' }));
    render(<NoteLectureRecorderBar open onClose={vi.fn()} onFinishRecording={save} />);
    fireEvent.click(await startLecture());
    const backup = await screen.findByTestId('lecture-recorder-export-backup-btn');
    const original = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    try {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: undefined });
      fireEvent.click(backup);
      expect(screen.getByRole('alert')).toHaveTextContent('未能导出');
      expect(screen.getByTestId('lecture-recorder-retry-btn')).toBeEnabled();
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(URL, 'createObjectURL', original);
      else Reflect.deleteProperty(URL, 'createObjectURL');
    }
  });

  it('allows Android back to cancel discard and skips background or inert bars', async () => {
    const { stop } = installRecorder();
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 390, 90)] as unknown as DOMRectList);
    const close = vi.fn();
    const hiddenClose = vi.fn();
    render(<NoteLectureRecorderBar open onClose={close} onFinishRecording={vi.fn()} />);
    await startLecture();
    render(<div aria-hidden="true"><NoteLectureRecorderBar open onClose={hiddenClose} onFinishRecording={vi.fn()} /></div>);
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(hiddenClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '保留录音' })).toHaveFocus();
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(screen.getByRole('button', { name: '放弃录音' })).toHaveFocus();
    expect(stop).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('routes Android back to the focused editor when two visible windows have recorder bars', () => {
    installRecorder();
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 390, 90)] as unknown as DOMRectList);
    const closeLeft = vi.fn();
    const closeRight = vi.fn();
    render(<>
      <div className="notes-crepe-shell" data-note-command-host="active">
        <NoteLectureRecorderBar open onClose={closeLeft} onFinishRecording={vi.fn()} />
      </div>
      <div className="notes-crepe-shell" data-note-command-host="active">
        <NoteLectureRecorderBar open onClose={closeRight} onFinishRecording={vi.fn()} />
      </div>
    </>);
    act(() => screen.getAllByRole('button', { name: '开始课堂录音' })[0].focus());
    act(() => { expect(handleAndroidBack()).toBe(true); });
    expect(closeLeft).toHaveBeenCalledTimes(1);
    expect(closeRight).not.toHaveBeenCalled();
  });

  it('keeps the microphone state truthful when pause fails and allows finishing', async () => {
    installRecorder(class extends MockMediaRecorder {
      pause() { throw new Error('pause unavailable'); }
    });
    const save = vi.fn(async () => ({ savedAsset: true, ok: true }));
    render(<NoteLectureRecorderBar open onClose={vi.fn()} onFinishRecording={save} />);
    const finish = await startLecture();
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));
    expect(screen.getByRole('alert')).toHaveTextContent('暂停失败');
    expect(screen.getByRole('button', { name: '暂停' })).toBeEnabled();
    fireEvent.click(finish);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  });

  it('degrades safely when MediaRecorder is unavailable and disables recording without silent no-ops', async () => {
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: undefined,
    });

    render(
      <NoteLectureRecorderBar
        open
        onClose={vi.fn()}
        onFinishRecording={vi.fn()}
      />,
    );

    const startBtn = await screen.findByRole('button', { name: '开始课堂录音' });
    await waitFor(() => expect(startBtn).toBeDisabled());
  });

  it('records lecture audio, inserts pre-roll compensated Confused Spot markers, and emits audio + anchors on finish', async () => {
    const stopTrackSpy = vi.fn();
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: MockMediaRecorder,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: stopTrackSpy }],
        })),
      },
    });

    const onInsertConfusedSpot = vi.fn();
    const onFinishRecording = vi.fn(async (_result: LectureRecordingResult) => ({ ok: true, savedAsset: true }));

    const { rerender } = render(
      <NoteLectureRecorderBar
        open
        liveMarkdown="# 傅里叶级数"
        activeContextSnippet="狄利克雷收敛条件"
        onClose={vi.fn()}
        onInsertConfusedSpot={onInsertConfusedSpot}
        onFinishRecording={onFinishRecording}
      />,
    );

    const startBtn = await screen.findByRole('button', { name: '开始课堂录音' });
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    fireEvent.click(startBtn);

    await screen.findByRole('button', { name: '标记困惑点' });

    act(() => {
      vi.advanceTimersByTime(12_500);
    });

    // Simulate student typing a new outline bullet at 12.5s (seek -> 8s "00:08")
    rerender(
      <NoteLectureRecorderBar
        open
        liveMarkdown={'# 傅里叶级数\n- 周期延拓在间断点收敛于左右极限均值'}
        activeContextSnippet="狄利克雷收敛条件"
        onClose={vi.fn()}
        onInsertConfusedSpot={onInsertConfusedSpot}
        onFinishRecording={onFinishRecording}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '标记困惑点' }));
    expect(onInsertConfusedSpot).toHaveBeenCalledTimes(1);
    expect(onInsertConfusedSpot.mock.calls[0]![0].spot.seekSeconds).toBe(8);
    expect(onInsertConfusedSpot.mock.calls[0]![0].markdownLink).toBe('[00:08 · 此处待复盘]');
    expect(onInsertConfusedSpot.mock.calls[0]![0].markdownLink).not.toContain(
      'pending-lecture-audio',
    );

    fireEvent.click(screen.getByRole('button', { name: '结束并整理' }));
    await waitFor(() => expect(onFinishRecording).toHaveBeenCalledTimes(1));

    const result = onFinishRecording.mock.calls[0]![0];
    expect(result.audioBlob).toBeInstanceOf(Blob);
    expect(result.confusedSpots).toHaveLength(1);
    expect(result.paragraphAnchors).toHaveLength(1);
    expect(result.paragraphAnchors[0].formattedTime).toBe('00:08');
    expect(stopTrackSpy).toHaveBeenCalled();
  });

  it('releases microphone tracks and discards buffered chunks immediately when bar closes, noteId switches, or getUserMedia resolves after close', async () => {
    const stopTrackA = vi.fn();
    const stopTrackLate = vi.fn();
    let resolvePendingMedia: ((stream: unknown) => void) | null = null;
    let callIndex = 0;

    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: MockMediaRecorder,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        getUserMedia: vi.fn(() => {
          callIndex += 1;
          if (callIndex === 1) {
            return Promise.resolve({ getTracks: () => [{ stop: stopTrackA }] });
          }
          if (callIndex === 2) {
            return new Promise((resolve) => {
              resolvePendingMedia = resolve;
            });
          }
          return Promise.resolve({ getTracks: () => [{ stop: vi.fn() }] });
        }),
      },
    });

    const onFinishRecording = vi.fn();
    const { rerender } = render(
      <NoteLectureRecorderBar
        open
        noteId="note-a"
        onClose={vi.fn()}
        onFinishRecording={onFinishRecording}
      />,
    );

    const startBtn = await screen.findByRole('button', { name: '开始课堂录音' });
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    fireEvent.click(startBtn);
    await screen.findByRole('button', { name: '标记困惑点' });

    // Switching noteId while recording must immediately stop Note A's microphone track
    rerender(
      <NoteLectureRecorderBar
        open={false}
        noteId="note-b"
        onClose={vi.fn()}
        onFinishRecording={onFinishRecording}
      />,
    );
    expect(stopTrackA).toHaveBeenCalledTimes(1);

    // Reopen on Note B, start recording, then close bar BEFORE getUserMedia resolves
    rerender(
      <NoteLectureRecorderBar
        open
        noteId="note-b"
        onClose={vi.fn()}
        onFinishRecording={onFinishRecording}
      />,
    );
    const startBtnB = await screen.findByRole('button', { name: '开始课堂录音' });
    await waitFor(() => expect(startBtnB).not.toBeDisabled());
    fireEvent.click(startBtnB);

    rerender(
      <NoteLectureRecorderBar
        open={false}
        noteId="note-b"
        onClose={vi.fn()}
        onFinishRecording={onFinishRecording}
      />,
    );

    await act(async () => {
      resolvePendingMedia?.({ getTracks: () => [{ stop: stopTrackLate }] });
    });
    expect(stopTrackLate).toHaveBeenCalledTimes(1);
    expect(onFinishRecording).not.toHaveBeenCalled();
  });

  it('degrades honestly when no ASR transcript exists and uses parseable mediaref:// links for relative asset paths', async () => {
    const { parseMediaRefHref } = await import('@/components/crepe/plugins/mediaRef/protocol');

    const honestPrompt = buildLectureSynthesisPrompt({
      roughOutlineMarkdown: '## 格林公式\n- 正向边界曲线规定',
      transcriptText: '',
      courseTitle: '高等数学（下）',
      audioAssetId: 'notes_assets/note_1/lec_01.webm',
      durationSeconds: 95,
    });

    expect(honestPrompt).toContain('未提供逐字语音转写文本');
    expect(honestPrompt).toContain('严禁凭空编造');
    expect(honestPrompt).not.toContain('【课堂录音转写稿】');
    expect(honestPrompt).toContain('mediaref://notes_assets%2Fnote_1%2Flec_01.webm?t=');
    expect(honestPrompt).not.toContain('[媒体@notes_assets/');

    expect(parseMediaRefHref('mediaref://notes_assets%2Fnote_1%2Flec_01.webm?t=84')).toEqual({
      resourceId: 'notes_assets/note_1/lec_01.webm',
      seconds: 84,
    });
  });

  it('retains encapsulated audio in pendingBlobRef when saveAsset fails, supports local backup download without URL leak, and clears only after retry succeeds', async () => {
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: MockMediaRecorder,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn() }],
        })),
      },
    });

    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const createObjectUrlSpy = vi.fn(() => 'blob:ds-lecture-backup');
    const revokeObjectUrlSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlSpy,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlSpy,
    });
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);

    let attempt = 0;
    const onFinishRecording = vi.fn(async (_result: LectureRecordingResult) => {
      attempt += 1;
      if (attempt === 1) {
        return { ok: false, savedAsset: false, error: 'ENOSPC: disk full' };
      }
      return { ok: true, savedAsset: true, assetId: 'notes_assets/lec_recovered.webm' };
    });

    render(
      <NoteLectureRecorderBar
        open
        noteId="note-recover"
        liveMarkdown="# 概率论"
        onClose={vi.fn()}
        onFinishRecording={onFinishRecording}
      />,
    );

    const startBtn = await screen.findByRole('button', { name: '开始课堂录音' });
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    fireEvent.click(startBtn);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    fireEvent.click(await screen.findByRole('button', { name: '结束并整理' }));
    await waitFor(() => expect(onFinishRecording).toHaveBeenCalledTimes(1));

    // Persistence failed -> pending audio is retained, retry & local backup buttons appear
    const retryBtn = await screen.findByTestId('lecture-recorder-retry-btn');
    const backupBtn = await screen.findByTestId('lecture-recorder-export-backup-btn');
    expect(retryBtn).toBeInTheDocument();
    expect(backupBtn).toBeInTheDocument();

    // Local backup downloads blob and revokes object URL
    fireEvent.click(backupBtn);
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(1_100);
    });
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:ds-lecture-backup');

    // Retry re-sends retained audioBlob and clears pending state once savedAsset: true
    fireEvent.click(retryBtn);
    await waitFor(() => expect(onFinishRecording).toHaveBeenCalledTimes(2));
    expect(onFinishRecording.mock.calls[1]![0].audioBlob).toBeInstanceOf(Blob);
    await waitFor(() => {
      expect(screen.queryByTestId('lecture-recorder-retry-btn')).toBeNull();
      expect(screen.queryByTestId('lecture-recorder-export-backup-btn')).toBeNull();
    });

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: originalCreateObjectUrl,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: originalRevokeObjectUrl,
    });
  });
});
