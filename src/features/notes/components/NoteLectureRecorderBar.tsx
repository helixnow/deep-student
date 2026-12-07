import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BookmarkSimple,
  CircleNotch,
  Microphone,
  Pause,
  Play,
  Stop,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import {
  detectVoiceRecordingSupport,
  mapGetUserMediaErrorCode,
  type VoiceRecordingSupport,
} from '@/voice-input';
import {
  buildLectureTimestampMarkdownLink,
  createLectureTimelineTracker,
  formatLectureTimestamp,
  type LectureConfusedSpot,
  type LectureRecordingResult,
  type LectureTimelineStatus,
  type LectureTimelineTracker,
} from '../lectureAudioSync';
import './NoteLectureRecorderBar.css';

const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
] as const;

function pickSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  for (const candidate of PREFERRED_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return '';
}

export interface ConfusedSpotInsertionPayload {
  spot: LectureConfusedSpot;
  markdownLink: string;
}

export interface NoteLectureRecorderBarProps {
  open: boolean;
  noteId?: string;
  onClose: () => void;
  onFinishRecording: (result: LectureRecordingResult) => void | Promise<void>;
  onInsertConfusedSpot?: (payload: ConfusedSpotInsertionPayload) => void;
  /** Optional current note markdown used to auto-map newly typed lines to lecture timestamps */
  liveMarkdown?: string;
  /** Optional active heading or selected text attached to confused-spot pins */
  activeContextSnippet?: string;
  audioAssetIdHint?: string;
  preRollMs?: number;
  className?: string;
}

export const NoteLectureRecorderBar: React.FC<NoteLectureRecorderBarProps> = ({
  open,
  noteId,
  onClose,
  onFinishRecording,
  onInsertConfusedSpot,
  liveMarkdown,
  activeContextSnippet,
  audioAssetIdHint,
  preRollMs,
  className,
}) => {
  const { t } = useTranslation('notes');
  const [support, setSupport] = useState<VoiceRecordingSupport | null>(null);
  const [status, setStatus] = useState<LectureTimelineStatus>('idle');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [confusedCount, setConfusedCount] = useState(0);
  const [finishing, setFinishing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const trackerRef = useRef<LectureTimelineTracker | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const prevMarkdownRef = useRef<string>(liveMarkdown ?? '');
  const finishingRef = useRef(false);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const sessionEpochRef = useRef(0);
  const activeSessionNoteIdRef = useRef<string | undefined>(noteId);

  const stopTracks = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  }, []);

  const abortRecordingSession = useCallback(() => {
    sessionEpochRef.current += 1;
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      try {
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
      } catch {
        // Ignore recorder teardown errors during abort/switch
      }
    }
    stopTracks();
    chunksRef.current = [];
    trackerRef.current = null;
    finishingRef.current = false;
    if (mountedRef.current) {
      setFinishing(false);
      setStatus('idle');
      setElapsedSeconds(0);
      setConfusedCount(0);
    }
  }, [stopTracks]);

  // Detect MediaRecorder & microphone capability when bar opens
  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    void detectVoiceRecordingSupport()
      .then((detected) => {
        if (!cancelled) setSupport(detected);
      })
      .catch(() => {
        if (!cancelled) {
          setSupport({
            canRecord: false,
            recorderMode: 'unavailable',
            permissionState: 'unknown',
            reasonCode: 'missing-recorder-backend',
            isSecureContext: true,
            hasGetUserMedia: false,
            hasMediaRecorder: false,
            hasPcmFallback: false,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Immediately release microphone & discard chunks if bar closes or noteId switches
  useEffect(() => {
    const noteSwitched = activeSessionNoteIdRef.current !== noteId;
    activeSessionNoteIdRef.current = noteId;
    if (!open || noteSwitched) {
      if (
        !finishingRef.current &&
        (streamRef.current !== null ||
          mediaRecorderRef.current !== null ||
          chunksRef.current.length > 0 ||
          trackerRef.current !== null)
      ) {
        abortRecordingSession();
      } else if (!open || noteSwitched) {
        sessionEpochRef.current += 1;
      }
    }
  }, [abortRecordingSession, noteId, open]);

  // Clean up active stream and recorder on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRecordingSession();
    };
  }, [abortRecordingSession]);

  // Update displayed timer while recording
  useEffect(() => {
    if (!open || status !== 'recording') return undefined;
    const id = window.setInterval(() => {
      const ms = trackerRef.current?.getElapsedMs() ?? 0;
      setElapsedSeconds(Math.floor(ms / 1000));
    }, 250);
    return () => window.clearInterval(id);
  }, [open, status]);

  // Map newly typed outline paragraphs to lecture timeline automatically
  useEffect(() => {
    const nextMd = liveMarkdown ?? '';
    const prevMd = prevMarkdownRef.current;
    prevMarkdownRef.current = nextMd;
    if (!open || (status !== 'recording' && status !== 'paused')) return;
    if (nextMd === prevMd) return;
    trackerRef.current?.trackMarkdownDiff(prevMd, nextMd);
  }, [liveMarkdown, open, status]);

  // Allow Escape / Android back only when not actively recording (prevent accidental recording loss)
  useEffect(() => {
    if (!open || status === 'recording' || status === 'paused') return undefined;
    return registerBackHandler(() => {
      if (finishingRef.current) return true;
      onClose();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [onClose, open, status]);

  const resolveSupportReasonText = useCallback(
    (code: string | null): string => {
      switch (code) {
        case 'permission-denied':
          return t('lectureRecorder.errors.permissionDenied', {
            defaultValue: '麦克风权限未开启，请在系统或浏览器设置中允许访问麦克风。',
          });
        case 'insecure-context':
          return t('lectureRecorder.errors.insecureContext', {
            defaultValue: '当前连接非安全上下文，浏览器已禁用麦克风录音。',
          });
        case 'microphone-not-found':
          return t('lectureRecorder.errors.noMicrophone', {
            defaultValue: '未检测到可用麦克风设备。',
          });
        case 'microphone-busy':
          return t('lectureRecorder.errors.micBusy', {
            defaultValue: '麦克风正被其他应用占用，请关闭后重试。',
          });
        default:
          return t('lectureRecorder.errors.unsupported', {
            defaultValue: '当前运行环境暂不支持课堂音频录制。',
          });
      }
    },
    [t],
  );

  const handleStartRecording = useCallback(async () => {
    if (finishingRef.current || status === 'recording') return;
    setErrorMessage(null);

    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setErrorMessage(resolveSupportReasonText(support?.reasonCode ?? 'missing-recorder-backend'));
      return;
    }

    const requestEpoch = ++sessionEpochRef.current;
    const requestedNoteId = noteId;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (
        !mountedRef.current ||
        !openRef.current ||
        sessionEpochRef.current !== requestEpoch ||
        activeSessionNoteIdRef.current !== requestedNoteId
      ) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const mimeType = pickSupportedAudioMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      chunksRef.current = [];
      recorder.ondataavailable = (event: BlobEvent) => {
        if (sessionEpochRef.current !== requestEpoch) return;
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      const tracker = createLectureTimelineTracker({ preRollMs });
      tracker.start();
      trackerRef.current = tracker;
      prevMarkdownRef.current = liveMarkdown ?? '';

      streamRef.current = stream;
      mediaRecorderRef.current = recorder;
      recorder.start(1000);

      setElapsedSeconds(0);
      setConfusedCount(0);
      setStatus('recording');
    } catch (error) {
      stopTracks();
      if (!mountedRef.current || !openRef.current) return;
      const mappedCode = mapGetUserMediaErrorCode(error);
      setErrorMessage(resolveSupportReasonText(mappedCode));
    }
  }, [liveMarkdown, noteId, preRollMs, resolveSupportReasonText, status, stopTracks, support?.reasonCode]);

  const handleTogglePause = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    const tracker = trackerRef.current;
    if (!recorder || !tracker) return;

    if (status === 'recording') {
      if (recorder.state === 'recording' && typeof recorder.pause === 'function') {
        recorder.pause();
      }
      tracker.pause();
      setElapsedSeconds(Math.floor(tracker.getElapsedMs() / 1000));
      setStatus('paused');
      return;
    }

    if (status === 'paused') {
      if (recorder.state === 'paused' && typeof recorder.resume === 'function') {
        recorder.resume();
      }
      tracker.resume();
      setStatus('recording');
    }
  }, [status]);

  const handleMarkConfusedSpot = useCallback(() => {
    const tracker = trackerRef.current;
    if (!tracker || (status !== 'recording' && status !== 'paused')) return;

    const spotLabel = t('lectureRecorder.confusedSpotLabel', {
      defaultValue: '此处待复盘',
    });
    const spot = tracker.markConfusedSpot({
      label: spotLabel,
      contextSnippet: activeContextSnippet,
    });
    if (!spot) return;

    setConfusedCount(tracker.getConfusedSpots().length);
    const markdownLink = buildLectureTimestampMarkdownLink({
      seconds: spot.seekSeconds,
      audioAssetId: audioAssetIdHint,
      label: spot.label,
    });
    onInsertConfusedSpot?.({ spot, markdownLink });
  }, [activeContextSnippet, audioAssetIdHint, onInsertConfusedSpot, status, t]);

  const handleFinishRecording = useCallback(async () => {
    const recorder = mediaRecorderRef.current;
    const tracker = trackerRef.current;
    if (!tracker || finishingRef.current) return;

    finishingRef.current = true;
    setFinishing(true);
    setErrorMessage(null);

    try {
      const durationMs = tracker.stop();
      let resolvedMimeType = recorder?.mimeType || 'audio/webm';

      if (recorder && recorder.state !== 'inactive') {
        await new Promise<void>((resolve) => {
          const prevOnStop = recorder.onstop;
          recorder.onstop = (ev) => {
            if (typeof prevOnStop === 'function') prevOnStop.call(recorder, ev);
            resolve();
          };
          recorder.stop();
        });
        if (recorder.mimeType) resolvedMimeType = recorder.mimeType;
      }

      stopTracks();
      mediaRecorderRef.current = null;

      const audioBlob =
        chunksRef.current.length > 0
          ? new Blob(chunksRef.current, { type: resolvedMimeType })
          : null;

      const payload: LectureRecordingResult = {
        sessionId: tracker.sessionId,
        audioBlob,
        mimeType: resolvedMimeType,
        durationMs,
        paragraphAnchors: tracker.getParagraphAnchors(),
        confusedSpots: tracker.getConfusedSpots(),
      };

      await Promise.resolve(onFinishRecording(payload));
      setStatus('idle');
      setElapsedSeconds(0);
      setConfusedCount(0);
      chunksRef.current = [];
    } catch (error) {
      setStatus('stopped');
      setErrorMessage(
        getErrorMessage(error).trim() ||
          t('lectureRecorder.errors.finishFailed', {
            defaultValue: '保存并整理课堂录音失败，请重试。',
          }),
      );
    } finally {
      finishingRef.current = false;
      setFinishing(false);
    }
  }, [onFinishRecording, stopTracks, t]);

  if (!open) return null;

  const isSupported = support === null ? true : support.canRecord && support.hasMediaRecorder;
  const isActiveSession = status === 'recording' || status === 'paused';

  return (
    <div
      role="region"
      aria-label={t('lectureRecorder.regionLabel', { defaultValue: '课堂伴随录音栏' })}
      data-testid="note-lecture-recorder-bar"
      data-recording-status={status}
      className={cn('note-lecture-recorder', className)}
      onKeyDown={(event) => {
        if (event.defaultPrevented || isComposingKeyEvent(event)) return;
        if (event.key === 'Escape' && !isActiveSession && !finishing) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="note-lecture-recorder-row">
        <div className="note-lecture-recorder-status" aria-live="polite">
          {finishing ? (
            <CircleNotch
              size={15}
              className="note-lecture-recorder-mic animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <Microphone
              size={15}
              className="note-lecture-recorder-mic"
              data-recording={status === 'recording' ? 'true' : undefined}
              aria-hidden="true"
            />
          )}

          <span className="note-lecture-recorder-timer" data-testid="note-lecture-recorder-timer">
            {formatLectureTimestamp(elapsedSeconds)}
          </span>

          <span className="note-lecture-recorder-meta">
            {!isSupported
              ? resolveSupportReasonText(support?.reasonCode ?? 'missing-recorder-backend')
              : status === 'recording'
                ? t('lectureRecorder.statusRecording', {
                    count: confusedCount,
                    defaultValue:
                      confusedCount > 0
                        ? '正在同步记录敲字时间轴 · 已标 {{count}} 处困惑点'
                        : '正在同步记录敲字时间轴（回跳自动前移 4 秒）',
                  })
                : status === 'paused'
                  ? t('lectureRecorder.statusPaused', { defaultValue: '录音已暂停' })
                  : t('lectureRecorder.statusReady', {
                      defaultValue: '边听课边敲提纲，课后可回听原话并补全推导',
                    })}
          </span>
        </div>

        <div className="note-lecture-recorder-actions">
          {!isActiveSession ? (
            <>
              <DsButton
                variant="ghost"
                size="sm"
                disabled={!isSupported || finishing}
                onClick={() => void handleStartRecording()}
              >
                <Microphone size={14} aria-hidden="true" />
                {t('lectureRecorder.startAction', { defaultValue: '开始课堂录音' })}
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                disabled={finishing}
                aria-label={t('lectureRecorder.closeAction', { defaultValue: '关闭录音栏' })}
                title={t('lectureRecorder.closeAction', { defaultValue: '关闭录音栏' })}
                onClick={() => {
                  abortRecordingSession();
                  onClose();
                }}
              >
                <X size={15} />
              </DsButton>
            </>
          ) : (
            <>
              <DsButton
                variant="ghost"
                size="sm"
                disabled={finishing}
                onClick={() => handleMarkConfusedSpot()}
              >
                <BookmarkSimple size={14} aria-hidden="true" />
                {t('lectureRecorder.markConfusedAction', { defaultValue: '标记困惑点' })}
              </DsButton>

              <DsButton
                variant="ghost"
                size="sm"
                disabled={finishing}
                onClick={() => handleTogglePause()}
              >
                {status === 'paused' ? (
                  <>
                    <Play size={14} aria-hidden="true" />
                    {t('lectureRecorder.resumeAction', { defaultValue: '继续' })}
                  </>
                ) : (
                  <>
                    <Pause size={14} aria-hidden="true" />
                    {t('lectureRecorder.pauseAction', { defaultValue: '暂停' })}
                  </>
                )}
              </DsButton>

              <DsButton
                variant="danger"
                size="sm"
                disabled={finishing}
                onClick={() => void handleFinishRecording()}
              >
                <Stop size={14} aria-hidden="true" />
                {t('lectureRecorder.finishAction', { defaultValue: '结束并整理' })}
              </DsButton>
            </>
          )}
        </div>
      </div>

      {errorMessage && (
        <p role="alert" className="note-lecture-recorder-error">
          <WarningCircle size={14} aria-hidden="true" />
          <span>{errorMessage}</span>
        </p>
      )}
    </div>
  );
};

export default NoteLectureRecorderBar;
