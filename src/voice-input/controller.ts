import { buildShortcutString, normalizeShortcut } from '@/command-palette/registry/shortcutUtils';

import { buildVoiceInputPrompt, DEFAULT_VOICE_INPUT_CONFIG } from './config';
import { appendVoiceInputHistoryEntry } from './history';
import { startBrowserVoiceRecording } from './audio';
import type {
  RecordedAudioPayload,
  VoiceInputAssignedModelStatus,
  VoiceInputNotifications,
  VoiceInputProvider,
  VoiceInputRuntimeConfig,
  VoiceInputState,
  VoiceInputTarget,
  VoiceRecorderSession,
} from './types';

export interface VoiceInputControllerDeps {
  config?: VoiceInputRuntimeConfig;
  notifications?: VoiceInputNotifications;
  getActiveTarget?: () => VoiceInputTarget | null;
  getProvider?: (providerId: string) => VoiceInputProvider | null;
  createRecorderSession?: (options: {
    onLevel: (level: number) => void;
    onError: () => void;
    pcmWav?: boolean;
    signal?: AbortSignal;
  }) => Promise<VoiceRecorderSession>;
}

function normalizeRuntimeConfig(
  input?: Partial<VoiceInputRuntimeConfig> | null
): VoiceInputRuntimeConfig {
  return {
    ...DEFAULT_VOICE_INPUT_CONFIG,
    ...(input ?? {}),
    assignedModel: input?.assignedModel ?? { status: 'model-assignment-required' },
  };
}

function createInitialState(config: VoiceInputRuntimeConfig): VoiceInputState {
  return {
    phase: 'idle',
    elapsedMs: 0,
    hotkey: config.hotkey,
    level: 0,
    errorCode: null,
  };
}

function getErrorCode(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
      ? error
      : typeof error === 'object' && error && 'message' in error && typeof error.message === 'string'
      ? error.message
      : '';
  const trimmed = raw.trim();

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as { code?: unknown };
      if (typeof parsed.code === 'string' && parsed.code.trim()) {
        return parsed.code.trim();
      }
    } catch {
      // Ignore invalid JSON and keep the fallback heuristics below.
    }
  }

  const lower = trimmed.toLowerCase();
  if (!lower) return 'transcription-failed';
  if (lower.includes('permission') || lower.includes('notallowederror')) return 'permission-denied';
  if (lower.includes('missing-get-user-media')) return 'missing-get-user-media';
  if (lower.includes('insecure-context')) return 'insecure-context';
  if (lower.includes('missing-recorder-backend')) return 'missing-recorder-backend';
  if (lower.includes('microphone-not-found') || lower.includes('notfounderror')) return 'microphone-not-found';
  if (lower.includes('microphone-busy') || lower.includes('notreadableerror') || lower.includes('trackstarterror')) return 'microphone-busy';
  if (lower.includes('recording-unavailable')) return 'recording-unavailable';
  if (lower.includes('timeout')) return 'timeout';
  if (lower.includes('429') || lower.includes('rate')) return 'rate-limited';
  if (lower.includes('401') || lower.includes('403') || lower.includes('auth')) return 'auth-failed';
  if (lower.includes('api key') || lower.includes('settings')) return 'settings-required';
  if (lower.includes('network') || lower.includes('fetch') || lower.includes('econn')) return 'network-failed';
  return 'transcription-failed';
}

function getSeverityForCode(code: string): 'warning' | 'error' {
  if (code === 'permission-denied' || code === 'timeout' || code === 'rate-limited') {
    return 'warning';
  }
  return 'error';
}

export function createVoiceInputController(deps: VoiceInputControllerDeps = {}) {
  let config = normalizeRuntimeConfig(deps.config);
  let state = createInitialState(config);
  let recording: {
    session: VoiceRecorderSession;
    target: VoiceInputTarget | null;
    draftUnchanged?: () => boolean;
    config: VoiceInputRuntimeConfig;
    provider: VoiceInputProvider;
  } | null = null;
  let elapsedIntervalId: number | null = null;
  let timeoutId: number | null = null;
  let recordingStartedAt = 0;
  let heldKeys: Set<string> | null = null;
  // One lifetime covers permission, capture, recorder finalization and transcription.
  let activeRequest: AbortController | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    listeners.forEach((listener) => listener());
  };

  const setState = (partial: Partial<VoiceInputState>) => {
    state = { ...state, ...partial };
    emit();
  };

  const clearTimers = () => {
    if (elapsedIntervalId !== null) {
      window.clearInterval(elapsedIntervalId);
      elapsedIntervalId = null;
    }
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
      timeoutId = null;
    }
  };

  const resetToIdle = (errorCode: string | null = state.errorCode) => {
    clearTimers();
    activeRequest = null;
    heldKeys = null;
    setState({
      phase: 'idle',
      awaitingMicrophone: false,
      elapsedMs: 0,
      level: 0,
      errorCode,
      hotkey: config.hotkey,
    });
  };

  const notify = (code: string) => {
    deps.notifications?.show(getSeverityForCode(code), code);
  };

  const getProvider = (settings: VoiceInputRuntimeConfig) => {
    const providerId =
      settings.assignedModel.status === 'ready' ? settings.assignedModel.providerId : undefined;
    return providerId ? deps.getProvider?.(providerId) ?? null : null;
  };
  const getTarget = () => deps.getActiveTarget?.() ?? null;
  const eventTargetsUnrelatedEditable = (event: KeyboardEvent): boolean => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return false;
    }

    const isEditableTarget =
      target.isContentEditable ||
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
      target.getAttribute('role') === 'textbox';

    if (!isEditableTarget) {
      return false;
    }

    return !(getTarget()?.ownsNode?.(target) ?? false);
  };
  const getModelResolutionCode = (settings: VoiceInputRuntimeConfig): VoiceInputAssignedModelStatus | null =>
    settings.assignedModel.status === 'ready' ? null : settings.assignedModel.status;

  const applyTranscript = async (
    payload: RecordedAudioPayload,
    target: VoiceInputTarget | null,
    signal: AbortSignal,
    draftUnchanged?: () => boolean,
    settings = config,
    provider = getProvider(settings)
  ) => {
    if (!target) {
      notify('no-active-target');
      resetToIdle('no-active-target');
      return;
    }

    const modelResolutionCode = getModelResolutionCode(settings);
    if (modelResolutionCode) {
      notify(modelResolutionCode);
      resetToIdle(modelResolutionCode);
      return;
    }

    if (!provider) {
      notify('provider-unavailable');
      resetToIdle('provider-unavailable');
      return;
    }

    setState({ phase: 'transcribing', level: 0, errorCode: null });

    try {
      const result = await provider.transcribeOnce({
        signal,
        blob: payload.blob,
        mimeType: payload.mimeType,
        providerId: settings.assignedModel.providerId!,
        model: settings.assignedModel.model!,
        configId: settings.assignedModel.configId,
        language: settings.language,
        prompt: buildVoiceInputPrompt(settings),
        durationMs: payload.durationMs,
      });
      if (signal.aborted) return;
      const transcript = result.text?.trim() ?? '';
      if (!transcript) {
        deps.notifications?.show('warning', 'empty-transcript');
        resetToIdle('empty-transcript');
        return;
      }

      void appendVoiceInputHistoryEntry({
        text: transcript,
        providerId: result.providerId,
        model: result.model,
        language: result.language,
        durationMs: result.durationMs ?? payload.durationMs,
      }).catch(() => {
        // 历史保存失败时仍可插入或手动复制本次转写。
      });

      let inserted = false;
      try {
        if (getTarget() === target && target.isAvailable?.() !== false && (!draftUnchanged || draftUnchanged())) {
          inserted = await target.insertTranscript(transcript, settings.insertMode);
        }
      } catch {
        // A closing editor can reject the write after recognition has succeeded.
      }
      if (signal.aborted) return;
      if (!inserted) {
        deps.notifications?.show('info', 'target-changed', { transcript });
      }
      resetToIdle(inserted ? null : 'target-changed');
    } catch (error) {
      if (signal.aborted) return;
      const failure = getErrorCode(error);
      // "timeout" in the UI announces that capture stopped and transcription began.
      const code = failure === 'timeout' ? 'network-failed' : failure;
      notify(code);
      resetToIdle(code);
    }
  };

  const startRecording = async () => {
    if (state.phase !== 'idle' || activeRequest) {
      return;
    }

    // 开始录音前先校验 ASR 模型与 Provider 是否就绪，未配置时立即提示并阻止空录，
    // 避免用户说完整段话松手才报错导致语音丢失。
    const modelResolutionCode = getModelResolutionCode(config);
    if (modelResolutionCode) {
      notify(modelResolutionCode);
      resetToIdle(modelResolutionCode);
      return;
    }

    const provider = getProvider(config);
    if (!provider) {
      notify('provider-unavailable');
      resetToIdle('provider-unavailable');
      return;
    }

    // 在权限请求前确定输入目标和转写服务。配置变更只作用于下一次录音。
    const target = getTarget();
    if (target?.isAvailable?.() === false) {
      notify('no-active-target');
      resetToIdle('no-active-target');
      return;
    }
    const draftUnchanged = target?.captureDraftGuard?.();
    const request = new AbortController();
    activeRequest = request;
    const settings = config;
    const assignment = settings.assignedModel;
    const deepseekAsr = assignment.status === 'ready' && assignment.providerId === 'deepseek'
      && assignment.model === 'deepseek-asr';
    setState({ awaitingMicrophone: true, errorCode: null });
    try {
      const session = await (deps.createRecorderSession ?? startBrowserVoiceRecording)({
        signal: request.signal,
        onLevel: (level) => {
          if (request === activeRequest && recording) setState({ level });
        },
        onError: () => {
          if (request !== activeRequest) return;
          request.abort();
          recording = null;
          resetToIdle('recording-unavailable');
          notify('recording-unavailable');
        },
        ...(deepseekAsr ? { pcmWav: true } : {}),
      });
      if (request.signal.aborted) {
        await session.cancel();
        return;
      }
      recording = { session, target, draftUnchanged, config: settings, provider };
      recordingStartedAt = Date.now();
      setState({ phase: 'recording', awaitingMicrophone: false, elapsedMs: 0, level: 0, errorCode: null });

      elapsedIntervalId = window.setInterval(() => {
        setState({ elapsedMs: Date.now() - recordingStartedAt });
      }, 120);

      timeoutId = window.setTimeout(() => {
        deps.notifications?.show('warning', 'timeout');
        void stopRecording();
      }, deepseekAsr ? Math.min(settings.maxDurationMs, 120_000) : settings.maxDurationMs);
    } catch (error) {
      // 取消后迟到的拒绝也不能覆盖用户已经发起的下一次录音。
      if (request.signal.aborted) return;
      const code = getErrorCode(error);
      notify(code);
      resetToIdle(code);
    }
  };

  const stopRecording = async () => {
    if (!recording || !activeRequest) {
      return;
    }

    const { signal } = activeRequest;
    const { session, target, draftUnchanged, config: settings, provider } = recording;
    recording = null;
    clearTimers();
    setState({ phase: 'transcribing', level: 0, errorCode: null });

    try {
      const payload = await session.stop();
      if (signal.aborted) return;
      if (!payload) {
        deps.notifications?.show('warning', 'empty-transcript');
        resetToIdle('empty-transcript');
        return;
      }
      await applyTranscript(payload, target, signal, draftUnchanged, settings, provider);
    } catch (error) {
      if (signal.aborted) return;
      const code = getErrorCode(error);
      notify(code);
      resetToIdle(code);
    }
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return state;
    },
    setNotifications(notifications: VoiceInputNotifications) {
      deps.notifications = notifications;
    },
    setConfig(nextConfig: VoiceInputRuntimeConfig) {
      config = normalizeRuntimeConfig(nextConfig);
      setState({ hotkey: config.hotkey });
    },
    async applyTranscript(payload: RecordedAudioPayload) {
      if (activeRequest) return;
      const target = getTarget();
      activeRequest = new AbortController();
      await applyTranscript(payload, target, activeRequest.signal, target?.captureDraftGuard?.());
    },
    async toggleRecording() {
      if (state.awaitingMicrophone) {
        await this.cancelRecording();
        return;
      }
      if (state.phase === 'recording') {
        await stopRecording();
        return;
      }
      if (state.phase === 'idle') {
        await startRecording();
      }
    },
    async startHoldRecording() {
      if (state.phase === 'idle') {
        await startRecording();
      }
    },
    async stopHoldRecording() {
      if (state.phase === 'recording') {
        await stopRecording();
      } else if (state.awaitingMicrophone) {
        await this.cancelRecording();
      }
    },
    async cancelRecording() {
      if (!activeRequest) return;
      const session = recording?.session;
      recording = null;
      activeRequest.abort();
      resetToIdle(null);
      try {
        await session?.cancel();
      } catch {
        // No late error from a discarded recording should reset the next one.
      }
    },
    handleHotkeyKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && activeRequest) {
        event.preventDefault();
        event.stopPropagation();
        void this.cancelRecording();
        return;
      }
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || eventTargetsUnrelatedEditable(event)) {
        return;
      }

      const shortcut = buildShortcutString(event);
      if (normalizeShortcut(shortcut ?? '') !== normalizeShortcut(config.hotkey)) {
        return;
      }

      if (config.hotkeyMode === 'toggle-to-record') {
        if (event.repeat) {
          event.preventDefault();
          return;
        }
        if (state.phase === 'transcribing') {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        void this.toggleRecording();
        return;
      }

      if (event.repeat || heldKeys) {
        event.preventDefault();
        return;
      }
      if (state.phase !== 'idle' || activeRequest) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      heldKeys = new Set([event.code || event.key]);
      if (event.shiftKey) heldKeys.add('Shift');
      if (event.ctrlKey) heldKeys.add('Control');
      if (event.metaKey) heldKeys.add('Meta');
      if (event.altKey) heldKeys.add('Alt');
      void this.startHoldRecording();
    },
    handleHotkeyKeyUp(event: KeyboardEvent) {
      if (heldKeys?.has(event.code || event.key) || heldKeys?.has(event.key)) {
        heldKeys = null;
        event.preventDefault();
        event.stopPropagation();
        void this.stopHoldRecording();
        return;
      }

      if (config.hotkeyMode === 'toggle-to-record') {
        const shortcut = buildShortcutString(event);
        if (normalizeShortcut(shortcut ?? '') === normalizeShortcut(config.hotkey)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
    },
    handleWindowBlur() {
      heldKeys = null;
      if (recording || state.awaitingMicrophone) {
        void this.cancelRecording();
      }
    },
  };
}
