import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowCounterClockwise,
  BookmarkSimple,
  CircleNotch,
  DownloadSimple,
  Microphone,
  Pause,
  Play,
  Stop,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { BACK_PRIORITY, registerVisibilityGuardedBackHandler } from '@/app/navigation/androidBackCoordinator';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import {
  detectVoiceRecordingSupport,
  mapGetUserMediaErrorCode,
  type VoiceRecordingSupport,
} from '@/voice-input';
import { inferLectureAudioExt } from '../inlineCopilotBridge';
import {
  buildLectureTimestampMarkdownLink,
  createLectureTimelineTracker,
  formatLectureTimestamp,
  type LectureConfusedSpot,
  type LectureParagraphAnchor,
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

export interface LectureFinishPersistenceReceipt {
  ok?: boolean;
  savedAsset?: boolean;
  persisted?: boolean;
  assetUrl?: string;
  error?: string;
  markerError?: boolean;
  /** Reuse the archived asset and original prompt. Never send the Blob through storage twice. */
  retryHandoff?: (signal: AbortSignal) => Promise<boolean>;
}

type LectureDelivery =
  | { kind: 'saved'; retry?: LectureFinishPersistenceReceipt['retryHandoff'] }
  | { kind: 'delivered' };

export interface PendingLectureAudioSnapshot {
  sessionId: string;
  blob: Blob;
  mimeType: string;
  durationMs: number;
  markers: {
    paragraphAnchors: LectureParagraphAnchor[];
    confusedSpots: LectureConfusedSpot[];
  };
}

export interface NoteLectureRecorderBarProps {
  open: boolean;
  noteId?: string;
  onClose: () => void;
  onFinishRecording: (
    result: LectureRecordingResult,
  ) => void | LectureFinishPersistenceReceipt | Promise<void | LectureFinishPersistenceReceipt>;
  onInsertConfusedSpot?: (payload: ConfusedSpotInsertionPayload) => void;
  /** Optional current note markdown used to auto-map newly typed lines to lecture timestamps */
  liveMarkdown?: string;
  /** Optional active heading or selected text attached to confused-spot pins */
  activeContextSnippet?: string;
  audioAssetIdHint?: string;
  preRollMs?: number;
  /** Collapse into compact single-line capsule when co-existing with another auxiliary bar */
  compact?: boolean;
  /** Hide redundant close X button when an outer top-bar toggle is already visible */
  hideCloseButton?: boolean;
  /** Keep the bar available while recording, saving or recovering a failed operation. */
  onSessionActiveChange?: (active: boolean) => void;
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
  compact = false,
  hideCloseButton = false,
  onSessionActiveChange,
  className,
}) => {
  const { t } = useTranslation('notes');
  const [support, setSupport] = useState<VoiceRecordingSupport | null>(null);
  const [status, setStatus] = useState<LectureTimelineStatus>('idle');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [confusedCount, setConfusedCount] = useState(0);
  const [starting, setStarting] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [hasPendingBackup, setHasPendingBackup] = useState(false);
  const [delivery, setDelivery] = useState<LectureDelivery | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const barRef = useRef<HTMLDivElement>(null);
  const discardRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const restoreActionFocusRef = useRef(false);
  const startingRef = useRef(false);
  const handoffRef = useRef<AbortController | null>(null);
  const trackerRef = useRef<LectureTimelineTracker | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const pendingBlobRef = useRef<PendingLectureAudioSnapshot | null>(null);
  const backupDownloadUrlsRef = useRef<Set<string>>(new Set());
  const prevMarkdownRef = useRef<string>(liveMarkdown ?? '');
  const finishingRef = useRef(false);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const sessionEpochRef = useRef(0);
  const activeSessionNoteIdRef = useRef<string | undefined>(noteId);

  const revokePendingDownloadUrls = useCallback(() => {
    backupDownloadUrlsRef.current.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors during teardown
      }
    });
    backupDownloadUrlsRef.current.clear();
  }, []);

  const stopTracks = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  }, []);

  const abortRecordingSession = useCallback(() => {
    sessionEpochRef.current += 1;
    handoffRef.current?.abort();
    handoffRef.current = null;
    startingRef.current = false;
    restoreActionFocusRef.current = false;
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
    pendingBlobRef.current = null;
    trackerRef.current = null;
    finishingRef.current = false;
    if (mountedRef.current) {
      setStarting(false);
      setFinishing(false);
      setHasPendingBackup(false);
      setDelivery(null);
      setConfirmDiscard(false);
      setErrorMessage(null);
      setStatus('idle');
      setElapsedSeconds(0);
      setConfusedCount(0);
    }
  }, [stopTracks]);

  const isActiveSession = status === 'recording' || status === 'paused';
  const isSessionProtected = isActiveSession || hasPendingBackup || finishing || delivery?.kind === 'saved';
  const onSessionActiveChangeRef = useRef(onSessionActiveChange);
  onSessionActiveChangeRef.current = onSessionActiveChange;
  useLayoutEffect(() => {
    onSessionActiveChangeRef.current?.(open && isSessionProtected);
  }, [isSessionProtected, open]);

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
  useLayoutEffect(() => {
    const noteSwitched = activeSessionNoteIdRef.current !== noteId;
    activeSessionNoteIdRef.current = noteId;
    if (!open || noteSwitched) abortRecordingSession();
  }, [abortRecordingSession, noteId, open]);

  // Clean up active stream, recorder, and temporary object URLs on unmount
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      revokePendingDownloadUrls();
      abortRecordingSession();
    };
  }, [abortRecordingSession, revokePendingDownloadUrls]);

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

  const collectAudio = useCallback((recorder: MediaRecorder, tracker: LectureTimelineTracker) => {
    stopTracks();
    recorder.ondataavailable = null;
    recorder.onstop = null;
    mediaRecorderRef.current = null;
    trackerRef.current = null;
    const durationMs = tracker.stop();
    setElapsedSeconds(Math.floor(durationMs / 1000));
    const mimeType = recorder.mimeType || chunksRef.current[0]?.type || 'audio/webm';
    const blob = new Blob(chunksRef.current, { type: mimeType });
    chunksRef.current = [];
    if (!blob.size) {
      setStatus('idle');
      setErrorMessage(t('lectureRecorder.errors.emptyAudio'));
      return;
    }
    pendingBlobRef.current = {
      sessionId: tracker.sessionId, blob, mimeType, durationMs,
      markers: {
        paragraphAnchors: tracker.getParagraphAnchors(),
        confusedSpots: tracker.getConfusedSpots(),
      },
    };
  }, [stopTracks, t]);

  const handleStartRecording = useCallback(async () => {
    if (startingRef.current || finishingRef.current || isActiveSession || pendingBlobRef.current) return;
    setErrorMessage(null);
    setDelivery(null);

    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setErrorMessage(resolveSupportReasonText(support?.reasonCode ?? 'missing-recorder-backend'));
      return;
    }

    const requestEpoch = ++sessionEpochRef.current;
    const requestedNoteId = noteId;
    restoreActionFocusRef.current = !!barRef.current?.contains(document.activeElement);
    startingRef.current = true;
    setStarting(true);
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
      streamRef.current = stream;
      const mimeType = pickSupportedAudioMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      chunksRef.current = [];
      pendingBlobRef.current = null;
      setHasPendingBackup(false);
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

      mediaRecorderRef.current = recorder;
      // A device can disappear before Finish is clicked. Retain whatever was
      // captured, without automatically requesting a chat or discarding it.
      recorder.onstop = () => {
        if (sessionEpochRef.current !== requestEpoch || mediaRecorderRef.current !== recorder) return;
        collectAudio(recorder, tracker);
        setConfirmDiscard(false);
        if (pendingBlobRef.current) {
          setHasPendingBackup(true);
          setStatus('stopped');
          setErrorMessage(t('lectureRecorder.errors.interrupted'));
        }
      };
      recorder.start(1000);

      setElapsedSeconds(0);
      setConfusedCount(0);
      setStatus('recording');
    } catch (error) {
      if (sessionEpochRef.current !== requestEpoch || !mountedRef.current || !openRef.current) return;
      abortRecordingSession();
      const mappedCode = mapGetUserMediaErrorCode(error);
      setErrorMessage(resolveSupportReasonText(mappedCode));
    } finally {
      if (sessionEpochRef.current === requestEpoch) {
        startingRef.current = false;
        setStarting(false);
      }
    }
  }, [abortRecordingSession, collectAudio, isActiveSession, liveMarkdown, noteId, preRollMs, resolveSupportReasonText, support?.reasonCode, t]);

  const handleTogglePause = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    const tracker = trackerRef.current;
    if (!recorder || !tracker) return;

    try {
      if (status === 'recording' && recorder.state === 'recording') {
        recorder.pause();
        tracker.pause();
        setElapsedSeconds(Math.floor(tracker.getElapsedMs() / 1000));
        setStatus('paused');
      } else if (status === 'paused' && recorder.state === 'paused') {
        recorder.resume();
        tracker.resume();
        setStatus('recording');
      }
      setErrorMessage(null);
    } catch {
      setErrorMessage(t(status === 'recording' ? 'lectureRecorder.errors.pause' : 'lectureRecorder.errors.resume'));
    }
  }, [status, t]);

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

  // Initial save and disk retries share one snapshot. A saved-only result drops the
  // binary but retains the host's handoff callback, even if chat was cancelled.
  const handleFinishRecording = useCallback(async () => {
    const tracker = trackerRef.current;
    const recorder = mediaRecorderRef.current;
    if ((!tracker && !pendingBlobRef.current) || finishingRef.current) return;
    const epoch = sessionEpochRef.current;
    restoreActionFocusRef.current = !!barRef.current?.contains(document.activeElement);
    finishingRef.current = true;
    setFinishing(true);
    setErrorMessage(null);

    try {
      if (!pendingBlobRef.current && tracker && recorder) {
        await new Promise<void>((resolve) => {
          // Inactive can mean the final dataavailable and stop events are still queued.
          recorder.onstop = () => resolve();
          if (recorder.state !== 'inactive') recorder.stop();
        });
        if (sessionEpochRef.current !== epoch) return;
        collectAudio(recorder, tracker);
      }

      const pending = pendingBlobRef.current;
      if (!pending) return;
      const receipt = await onFinishRecording({
        sessionId: pending.sessionId,
        audioBlob: pending.blob,
        mimeType: pending.mimeType,
        durationMs: pending.durationMs,
        ...pending.markers,
      });
      if (sessionEpochRef.current !== epoch) return;
      if (!receipt || receipt.savedAsset !== true) {
        throw new Error((receipt && receipt.error?.trim()) || t('lectureRecorder.errors.finishFailed'));
      }

      pendingBlobRef.current = null;
      setHasPendingBackup(false);
      setStatus('idle');
      setConfusedCount(0);
      if (receipt.markerError) setErrorMessage(t('lectureRecorder.errors.markers'));
      setDelivery(receipt.ok === true
        ? { kind: 'delivered' }
        : { kind: 'saved', retry: receipt.retryHandoff });
    } catch (error) {
      if (sessionEpochRef.current !== epoch) return;
      if (tracker && recorder && mediaRecorderRef.current === recorder) collectAudio(recorder, tracker);
      if (pendingBlobRef.current) {
        setHasPendingBackup(true);
        setStatus('stopped');
      }
      setErrorMessage(getErrorMessage(error).trim() || t('lectureRecorder.errors.finishFailed'));
    } finally {
      if (sessionEpochRef.current === epoch) {
        finishingRef.current = false;
        setFinishing(false);
      }
    }
  }, [collectAudio, onFinishRecording, t]);

  const retryHandoff = useCallback(async () => {
    if (delivery?.kind !== 'saved' || !delivery.retry || handoffRef.current) return;
    const controller = new AbortController();
    restoreActionFocusRef.current = !!barRef.current?.contains(document.activeElement);
    handoffRef.current = controller;
    setFinishing(true);
    try {
      const ok = await delivery.retry(controller.signal);
      if (!controller.signal.aborted && ok) setDelivery({ kind: 'delivered' });
    } catch {
      // The saved-only feedback and original retry remain available.
    } finally {
      if (handoffRef.current === controller) {
        handoffRef.current = null;
        setFinishing(false);
      }
    }
  }, [delivery]);

  const wasConfirmingRef = useRef(false);
  useLayoutEffect(() => {
    if (confirmDiscard) keepRef.current?.focus();
    else if (wasConfirmingRef.current) discardRef.current?.focus();
    else if (!starting && !finishing && restoreActionFocusRef.current) {
      // Replaced buttons lose focus. Never take it back from the editor or a chat draft.
      restoreActionFocusRef.current = false;
      const bar = barRef.current;
      if (bar && document.activeElement === document.body && !bar.closest('[hidden], [inert], [aria-hidden="true"]')) {
        bar.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
      }
    }
    wasConfirmingRef.current = confirmDiscard;
  }, [confirmDiscard, finishing, starting, status, delivery]);

  const handleBack = useCallback(() => {
    if (handoffRef.current) {
      handoffRef.current.abort();
      handoffRef.current = null;
      setFinishing(false);
    } else if (confirmDiscard) {
      setConfirmDiscard(false);
    } else if (finishingRef.current) {
      // The initial save has already started and cannot be cancelled safely.
      return;
    } else if (isActiveSession || pendingBlobRef.current) {
      setConfirmDiscard(true);
    } else {
      abortRecordingSession();
      onClose();
    }
  }, [abortRecordingSession, confirmDiscard, isActiveSession, onClose]);

  useEffect(() => {
    if (!open) return undefined;
    return registerVisibilityGuardedBackHandler(barRef, () => {
      const bar = barRef.current;
      if (!bar || bar.closest('[hidden], [inert], [aria-hidden="true"], [data-minimized="true"]')) return false;
      const shell = bar.closest<HTMLElement>('.notes-crepe-shell');
      const focusedShell = document.activeElement?.closest('.notes-crepe-shell');
      if (shell && (shell.dataset.noteCommandHost !== 'active' || (focusedShell && shell !== focusedShell))) return false;
      if (compact && !bar.contains(document.activeElement)) return false;
      handleBack();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [compact, handleBack, open]);

  const handleExportAudioBackup = useCallback(() => {
    const pending = pendingBlobRef.current;
    if (!pending) return;
    const anchor = document.createElement('a');
    try {
      const ext = inferLectureAudioExt(pending.mimeType);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const url = URL.createObjectURL(pending.blob);
      backupDownloadUrlsRef.current.add(url);
      anchor.href = url;
      anchor.download = `lecture-audio-${pending.sessionId}-${stamp}.${ext}`;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      window.setTimeout(() => {
        if (backupDownloadUrlsRef.current.delete(url)) {
          try { URL.revokeObjectURL(url); } catch { /* Already revoked. */ }
        }
      }, 1000);
      anchor.click();
    } catch {
      setErrorMessage(t('lectureRecorder.errors.exportFailed'));
    } finally {
      anchor.remove();
    }
  }, [t]);

  if (!open) return null;

  const isSupported = support === null || (support.canRecord && support.hasMediaRecorder);
  const savedOnly = delivery?.kind === 'saved';
  const busy = starting || finishing;
  const statusText = () => {
    if (confirmDiscard) return t(isActiveSession && status === 'recording'
      ? 'lectureRecorder.discardWhileRecording' : 'lectureRecorder.discardWarning');
    if (starting) return t('lectureRecorder.statusStarting');
    if (finishing) return t(savedOnly ? 'lectureRecorder.statusRetrying' : 'lectureRecorder.statusFinishing');
    if (delivery?.kind === 'delivered') return t('lectureRecorder.statusDelivered');
    if (savedOnly) return null;
    if (hasPendingBackup) return t('lectureRecorder.statusSaveFailed');
    if (status === 'paused') return t('lectureRecorder.statusPaused');
    if (status === 'recording') return t('lectureRecorder.statusRecording', { count: confusedCount });
    if (!isSupported) return resolveSupportReasonText(support?.reasonCode ?? 'missing-recorder-backend');
    return errorMessage ? null : t('lectureRecorder.statusReady');
  };
  const alert = [
    savedOnly && !finishing && t('lectureRecorder.statusSavedOnly'),
    errorMessage,
  ].filter(Boolean).join(' ');

  return (
    <div
      ref={barRef}
      role="region"
      aria-label={t('lectureRecorder.regionLabel')}
      aria-busy={busy}
      data-testid="note-lecture-recorder-bar"
      data-recording-status={status}
      data-compact={compact ? 'true' : undefined}
      className={cn('note-lecture-recorder', className)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || isComposingKeyEvent(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) handleBack();
      }}
    >
      <div className="note-lecture-recorder-row">
        <div className="note-lecture-recorder-status">
          {busy ? (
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
          <span className="note-lecture-recorder-timer" role="timer" data-testid="note-lecture-recorder-timer">
            {formatLectureTimestamp(elapsedSeconds)}
          </span>
          <span role="status" className={cn('note-lecture-recorder-meta',
            compact && status === 'recording' && !confirmDiscard && !busy && 'sr-only')}>
            {statusText()}
          </span>
        </div>
        <div className="note-lecture-recorder-actions">
          {confirmDiscard ? (
            <>
              <DsButton ref={keepRef} variant="ghost" size="sm" onClick={() => setConfirmDiscard(false)}>
                {t('lectureRecorder.keepAction')}
              </DsButton>
              <DsButton variant="danger" size="sm" onClick={() => {
                abortRecordingSession();
                onClose();
              }}>
                {t('lectureRecorder.confirmDiscardAction')}
              </DsButton>
            </>
          ) : savedOnly ? (
            <>
              {delivery.retry && (
                <DsButton variant="ghost" size="sm" onClick={finishing ? handleBack : () => void retryHandoff()}>
                  {finishing ? <X size={14} aria-hidden="true" /> : <ArrowCounterClockwise size={14} aria-hidden="true" />}
                  {t(finishing ? 'lectureRecorder.cancelRetryAction' : 'lectureRecorder.retryHandoffAction')}
                </DsButton>
              )}
            </>
          ) : hasPendingBackup ? (
            <>
              <DsButton
                variant="ghost"
                size="sm"
                data-testid="lecture-recorder-retry-btn"
                disabled={finishing}
                onClick={() => void handleFinishRecording()}
              >
                <ArrowCounterClockwise size={14} aria-hidden="true" />
                {t('lectureRecorder.retryFinishAction')}
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                data-testid="lecture-recorder-export-backup-btn"
                disabled={finishing}
                onClick={handleExportAudioBackup}
              >
                <DownloadSimple size={14} aria-hidden="true" />
                {t('lectureRecorder.exportBackupAction')}
              </DsButton>
            </>
          ) : !isActiveSession ? (
            <DsButton variant="ghost" size="sm" disabled={!isSupported || busy} onClick={() => void handleStartRecording()}>
              <Microphone size={14} aria-hidden="true" />
              {t('lectureRecorder.startAction')}
            </DsButton>
          ) : (
            <>
              <DsButton variant="ghost" size="sm" disabled={finishing} onClick={handleMarkConfusedSpot}>
                <BookmarkSimple size={14} aria-hidden="true" />
                {t('lectureRecorder.markConfusedAction')}
              </DsButton>
              <DsButton variant="ghost" size="sm" disabled={finishing} onClick={handleTogglePause}>
                {status === 'paused' ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
                {t(status === 'paused' ? 'lectureRecorder.resumeAction' : 'lectureRecorder.pauseAction')}
              </DsButton>
              <DsButton variant="ghost" size="sm" disabled={finishing} onClick={() => void handleFinishRecording()}>
                <Stop size={14} aria-hidden="true" />
                {t('lectureRecorder.finishAction')}
              </DsButton>
            </>
          )}
          {!confirmDiscard && (hasPendingBackup || isActiveSession) && (
            <DsButton ref={discardRef} variant="ghost" size="sm" disabled={finishing}
              onClick={() => setConfirmDiscard(true)}>
              {t('lectureRecorder.discardAction')}
            </DsButton>
          )}
          {!isActiveSession && !hasPendingBackup && (!hideCloseButton || starting || savedOnly) && !finishing && (
            <DsButton
              variant="ghost"
              size="icon"
              aria-label={t('lectureRecorder.closeAction')}
              title={t('lectureRecorder.closeAction')}
              onClick={handleBack}
            >
              <X size={15} aria-hidden="true" />
            </DsButton>
          )}
        </div>
      </div>
      {alert && !confirmDiscard && (
        <p role="alert" className="note-lecture-recorder-error">
          <WarningCircle size={14} aria-hidden="true" />
          <span>{alert}</span>
        </p>
      )}
    </div>
  );
};

export default NoteLectureRecorderBar;
