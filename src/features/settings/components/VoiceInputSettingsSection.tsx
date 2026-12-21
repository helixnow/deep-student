/**
 * 听写设置区块
 *
 * 简洁风格：标题 + 精简描述 + GroupTitle/SettingRow 模式。
 * 视觉层次：
 *   1. 状态条（随时可见的"是否可录音 + 申请权限"）
 *   2. ASR 模型分配（一行，异常状态用内联琥珀提示）
 *   3. 触发方式（segmented）/ 快捷键 / 最长时长（SettingRow）
 *   4. 自定义词典（块）
 *   5. 最近听写记录（块，若有内容）
 *   6. 运行时诊断（可折叠，默认收起）
 */

import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Warning,
  ChartBar,
  CaretDown,
  Copy,
  CircleNotch,
  GearSix,
  Trash,
  Wrench,
} from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';

import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { cn } from '@/utils/cn';
import { formatShortcut, buildShortcutString } from '@/command-palette';
import { isMobilePlatform, isWebUiShell } from '@/utils/platform';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { APP_EVENTS, addTypedEventListener, dispatchAppEvent } from '@/events';
import { SettingRow, GroupTitle } from './settingsTabPrimitives';
import { DsButton } from '@/components/ui/DsButton';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Input } from '@/components/ui/shad/Input';
import { Textarea } from '@/components/ui/shad/Textarea';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  DEFAULT_VOICE_INPUT_CONFIG,
  loadVoiceInputConfig,
  saveVoiceInputConfig,
} from '@/voice-input/config';
import {
  VOICE_INPUT_HISTORY_CHANGED_EVENT,
  clearVoiceInputHistory,
  loadVoiceInputHistory,
} from '@/voice-input/history';
import type {
  VoiceInputAssignedModel,
  VoiceInputConfig,
  VoiceInputHistoryEntry,
  VoiceInputHotkeyMode,
} from '@/voice-input/types';
import {
  detectVoiceRecordingSupport,
  requestVoiceRecordingPermission,
  type VoiceRecordingSupport,
} from '@/voice-input/support';

type SettingsTabId = 'apis' | 'models' | 'statistics';

function openSettingsTab(tab: SettingsTabId): void {
  dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab });
}

function serializeVocabularyDraft(entries: string[] | undefined): string {
  return (entries ?? []).join('\n');
}

function parseVocabularyDraft(value: string): string[] {
  const unique = new Set<string>();
  for (const segment of value.split(/\n|,/g)) {
    const trimmed = segment.trim();
    if (!trimmed) {
      continue;
    }
    unique.add(trimmed);
  }
  return Array.from(unique);
}

function formatVoiceHistoryTime(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

// —— 公共小组件 ————————————————————————————————————————————



const Subsection: React.FC<{
  title: string;
  description?: string;
  rightSlot?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, description, rightSlot, children }) => (
  <div className="py-2.5 px-1">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="text-sm text-foreground/90 leading-tight">{title}</div>
        {description && (
          <p className="text-xs text-muted-foreground/70 leading-relaxed mt-0.5">
            {description}
          </p>
        )}
      </div>
      {rightSlot}
    </div>
    <div className="mt-2">{children}</div>
  </div>
);

// —— 顶部状态条 ————————————————————————————————————————————

function StatusBar({
  support,
  requestError,
  requestingAccess,
  onRequestAccess,
  t,
}: {
  support: VoiceRecordingSupport | null;
  requestError: string | null;
  requestingAccess: boolean;
  onRequestAccess: () => void;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  const { tone, label } = useMemo(() => {
    if (requestingAccess) {
      return {
        tone: 'muted' as const,
        label: t('chatV2:inputBar.voiceInput.awaitingMicrophone', { defaultValue: 'Waiting for microphone access' }),
      };
    }
    if (requestError) {
      return { tone: 'warn' as const, label: translatePermissionFailure(t, requestError) };
    }
    if (!support) {
      return {
        tone: 'muted' as const,
        label: t('settings:voice_input.status.checking', { defaultValue: 'Checking microphone support…' }),
      };
    }
    if (support.canRecord && support.permissionState === 'prompt') {
      return {
        tone: 'muted' as const,
        label: t('settings:voice_input.permission_states.prompt', { defaultValue: 'Not requested yet' }),
      };
    }
    if (support.canRecord) {
      return {
        tone: 'ok' as const,
        label:
          support.recorderMode === 'pcm-wav'
            ? t('settings:voice_input.status.ready_fallback', {
                defaultValue: 'Ready with PCM/WAV fallback',
              })
            : t('settings:voice_input.status.ready', { defaultValue: 'Ready to record' }),
      };
    }
    const code = support.reasonCode;
    const map: Record<string, string> = {
      'permission-denied': t('settings:voice_input.status.permission_denied', {
        defaultValue: 'Microphone permission denied',
      }),
      'insecure-context': t('settings:voice_input.status.insecure_context', {
        defaultValue: 'Runtime is not exposing a secure recording context',
      }),
      'missing-get-user-media': t('settings:voice_input.status.missing_get_user_media', {
        defaultValue: 'Runtime does not expose getUserMedia',
      }),
    };
    return {
      tone: 'warn' as const,
      label:
        (code && map[code]) ??
        t('settings:voice_input.status.unavailable', { defaultValue: 'Recording backend unavailable' }),
    };
  }, [support, requestError, requestingAccess, t]);

  const labelClass =
    tone === 'ok'
      ? 'text-success'
      : tone === 'warn'
        ? 'text-warning'
        : 'text-muted-foreground/70';

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-2.5 px-1 rounded">
      <div role="status" aria-atomic="true" className="min-w-0 flex-[1_1_12rem]">
        <span className={cn('text-sm [overflow-wrap:anywhere]', labelClass)}>{label}</span>
      </div>
      <DsButton
        type="button"
        variant="primary"
        size="sm"
        onClick={() => { if (!requestingAccess) onRequestAccess(); }}
        aria-disabled={requestingAccess}
        aria-busy={requestingAccess}
        className="max-w-full !h-auto !whitespace-normal py-2 rounded-xl border-primary/40 bg-primary/12 px-3 font-medium text-primary hover:bg-primary/20"
      >
        {requestingAccess && <CircleNotch size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
        {t('settings:voice_input.request_access', { defaultValue: 'Request microphone access' })}
      </DsButton>
    </div>
  );
}

// —— ASR 模型状态内联提示 ————————————————————————————————————

function ModelStatusHint({
  assignedModel,
  t,
}: {
  assignedModel: VoiceInputAssignedModel;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  if (assignedModel.status === 'ready') return null;

  const map: Record<Exclude<VoiceInputAssignedModel['status'], 'ready'>, string> = {
    'model-assignment-required': t('settings:voice_input.assignment_required_message', {
      defaultValue:
        'Voice input is enabled at the app layer, but it still needs a model assignment in Settings > Models before recordings can be transcribed.',
    }),
    'model-config-missing': t('settings:voice_input.assignment_missing_message', {
      defaultValue:
        'The saved assignment no longer points to a valid voice-capable model. Reassign it in Settings > Models.',
    }),
    'model-disabled': t('settings:voice_input.assignment_disabled_message', {
      defaultValue:
        'Enable the assigned model or pick another ASR model in Settings > Models before using voice input.',
    }),
    'provider-unavailable': t('settings:voice_input.assignment_provider_unavailable_message', {
      defaultValue:
        'This model has no usable recognition endpoint. Transcription needs an OpenAI-compatible request/response ASR API; Anthropic or Gemini native APIs and realtime- or file-job-only models (such as qwen3-asr-flash-realtime / -filetrans) cannot be used. Pick another ASR model.',
    }),
  };

  return (
    <div className="mx-1 my-1 rounded-md border border-warning/25 bg-warning/5 px-3 py-2 text-xs leading-relaxed text-warning">
      <div className="flex items-start gap-2">
        <Warning className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
        <span>{map[assignedModel.status]}</span>
      </div>
    </div>
  );
}

// —— Segmented control (触发方式) ——————————————————————————————

function HotkeyModeSegmented({
  value,
  disabled,
  onChange,
  t,
}: {
  value: VoiceInputHotkeyMode;
  disabled: boolean;
  onChange: (mode: VoiceInputHotkeyMode) => void;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  const segments: Array<{
    mode: VoiceInputHotkeyMode;
    label: string;
    ariaLabel: string;
  }> = [
    {
      mode: 'hold-to-talk',
      label: t('settings:voice_input.hold_mode_short', { defaultValue: 'Hold' }),
      ariaLabel: t('settings:voice_input.hold_mode_title', {
        defaultValue: 'Press and hold the dictation shortcut',
      }),
    },
    {
      mode: 'toggle-to-record',
      label: t('settings:voice_input.toggle_mode_short', { defaultValue: 'Toggle' }),
      ariaLabel: t('settings:voice_input.toggle_mode_title', {
        defaultValue: 'Tap once to start, tap once to stop',
      }),
    },
  ];

  return (
    <SegmentedControl
      ariaLabel={t('settings:voice_input.trigger_mode_title', { defaultValue: 'Trigger Mode' })}
      value={value}
      onValueChange={onChange}
      options={segments.map((segment) => ({
        value: segment.mode,
        label: segment.label,
        ariaLabel: segment.ariaLabel,
        disabled,
      }))}
    />
  );
}

// —— 历史记录条目 —————————————————————————————————————————

function HistoryEntryCard({
  entry,
  onCopy,
  copyLabel,
}: {
  entry: VoiceInputHistoryEntry;
  onCopy: (entry: VoiceInputHistoryEntry) => void;
  copyLabel: string;
}) {
  const metadataId = React.useId();
  return (
    <div className="py-2.5 px-1 rounded">
      <div className="mb-1 flex items-start justify-between gap-3">
        <div id={metadataId} className="min-w-0 text-xs text-muted-foreground/70 [overflow-wrap:anywhere]">
          {formatVoiceHistoryTime(entry.createdAt)}
          {entry.providerId ? ` · ${entry.providerId}` : ''}
          {entry.model ? ` · ${entry.model}` : ''}
          {typeof entry.durationMs === 'number'
            ? ` · ${Math.max(1, Math.round(entry.durationMs / 1000))}s`
            : ''}
        </div>
        <DsButton type="button" variant="outline" size="sm" aria-describedby={metadataId} onClick={() => onCopy(entry)} className="shrink-0">
          <Copy size={14} />
          {copyLabel}
        </DsButton>
      </div>
      <p className="whitespace-pre-wrap break-words text-sm leading-6 text-foreground">
        {entry.text}
      </p>
    </div>
  );
}

// —— 主组件 ———————————————————————————————————————————————

interface VoiceInputSettingsSectionProps {
  assignedModel: VoiceInputAssignedModel;
  embedded?: boolean;
}

export function VoiceInputSettingsSection({ assignedModel, embedded = false }: VoiceInputSettingsSectionProps) {
  const { t } = useTranslation(['settings', 'common']);
  const { isSmallScreen } = useBreakpoint();
  const [config, setConfig] = useState<VoiceInputConfig>(DEFAULT_VOICE_INPUT_CONFIG);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [requestingAccess, setRequestingAccess] = useState(false);
  const [support, setSupport] = useState<VoiceRecordingSupport | null>(null);
  const [historyEntries, setHistoryEntries] = useState<VoiceInputHistoryEntry[]>([]);
  const [vocabularyDraft, setVocabularyDraft] = useState('');
  const [hotkeyEditing, setHotkeyEditing] = useState(false);
  const [hotkeyDraft, setHotkeyDraft] = useState(DEFAULT_VOICE_INPUT_CONFIG.hotkey);
  const hotkeyDirty = useRef(false);
  const [maxDurationDraft, setMaxDurationDraft] = useState(
    () => String(DEFAULT_VOICE_INPUT_CONFIG.maxDurationMs),
  );
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const savedConfigRef = useRef<VoiceInputConfig>(DEFAULT_VOICE_INPUT_CONFIG);

  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [historyState, setHistoryState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [clearing, setClearing] = useState(false);
  const versions = useRef({ support: 0, history: 0 });

  const refreshSupport = useCallback(async () => {
    const version = ++versions.current.support;
    try {
      const next = await detectVoiceRecordingSupport();
      if (version !== versions.current.support) return;
      setSupport(next);
      setRequestError(null);
    } catch {
      if (version === versions.current.support) setRequestError('recording-unavailable');
    }
  }, []);

  useRefreshOnReturn(refreshSupport, !requestingAccess);

  const refreshHistory = useCallback(async () => {
    const version = ++versions.current.history;
    try {
      const entries = await loadVoiceInputHistory();
      if (version !== versions.current.history) return;
      setHistoryEntries(entries);
      setHistoryState('ready');
    } catch {
      if (version === versions.current.history) setHistoryState('failed');
    }
  }, []);

  useEffect(() => {
    const current = versions.current;
    void refreshSupport();
    void refreshHistory();
    const off = addTypedEventListener(VOICE_INPUT_HISTORY_CHANGED_EVENT, () => {
      void refreshHistory();
    });
    return () => {
      current.support++;
      current.history++;
      off();
    };
  }, [refreshHistory, refreshSupport]);

  useEffect(() => {
    let disposed = false;
    setLoading(true);
    void loadVoiceInputConfig().then(loaded => {
      if (disposed) return;
      savedConfigRef.current = loaded;
      setConfig(loaded);
      setHotkeyDraft(loaded.hotkey);
      setMaxDurationDraft(String(loaded.maxDurationMs));
      setVocabularyDraft(serializeVocabularyDraft(loaded.dictationVocabulary));
      setLoadFailed(false);
    }).catch(() => {
      if (!disposed) setLoadFailed(true);
    }).finally(() => {
      if (!disposed) setLoading(false);
    });
    return () => { disposed = true; };
  }, [reload]);

  const persist = useCallback(
    async (nextConfig: VoiceInputConfig) => {
      setSaving(true);
      try {
        const savedConfig = await saveVoiceInputConfig(nextConfig);
        savedConfigRef.current = savedConfig;
        setConfig(savedConfig);
        setHotkeyDraft(savedConfig.hotkey);
        setMaxDurationDraft(String(savedConfig.maxDurationMs));
        setVocabularyDraft(serializeVocabularyDraft(savedConfig.dictationVocabulary));
      } catch {
        const fallbackConfig = savedConfigRef.current;
        setConfig(fallbackConfig);
        setHotkeyDraft(fallbackConfig.hotkey);
        setMaxDurationDraft(String(fallbackConfig.maxDurationMs));
        setVocabularyDraft(serializeVocabularyDraft(fallbackConfig.dictationVocabulary));
        showGlobalNotification(
          'error',
          t('settings:voice_input.save_failed', {
            defaultValue: 'Failed to save voice input settings.',
          })
        );
      } finally {
        setSaving(false);
      }
    },
    [t]
  );

  const handleSelectHotkeyMode = useCallback(
    (mode: VoiceInputHotkeyMode) => {
      const nextConfig = { ...config, hotkeyMode: mode };
      setConfig(nextConfig);
      void persist(nextConfig);
    },
    [config, persist]
  );

  const handlePersistVocabulary = useCallback(
    (value: string) => {
      const nextConfig = {
        ...config,
        dictationVocabulary: parseVocabularyDraft(value),
      };
      setConfig(nextConfig);
      setVocabularyDraft(value);
      void persist(nextConfig);
    },
    [config, persist]
  );

  const handleCopyHistoryEntry = useCallback(
    async (entry: VoiceInputHistoryEntry) => {
      try {
        await copyTextToClipboard(entry.text);
        showGlobalNotification(
          'success',
          t('settings:voice_input.history_copy_success', { defaultValue: 'Dictation text copied.' })
        );
      } catch {
        showGlobalNotification(
          'error',
          t('settings:voice_input.history_copy_failed', {
            defaultValue: 'Unable to copy this dictation entry.',
          })
        );
      }
    },
    [t]
  );

  const handleClearHistory = useCallback(async () => {
    setClearing(true);
    try {
      await clearVoiceInputHistory();
      versions.current.history++;
      setHistoryEntries([]);
      setHistoryState('ready');
      showGlobalNotification(
        'success',
        t('settings:voice_input.history_clear_success', {
          defaultValue: 'Recent dictation history cleared.',
        })
      );
    } catch {
      showGlobalNotification(
        'error',
        t('settings:voice_input.history_clear_failed', {
          defaultValue: 'Unable to clear recent dictation history.',
        })
      );
    } finally {
      setClearing(false);
    }
  }, [t]);

  const requestMicrophoneAccess = useCallback(async () => {
    const version = ++versions.current.support;
    setRequestingAccess(true);
    setRequestError(null);
    try {
      const nextSupport = await requestVoiceRecordingPermission();
      if (version !== versions.current.support) return;
      setSupport(nextSupport);
      if (nextSupport.canRecord) {
        showGlobalNotification(
          'success',
          t('settings:voice_input.permission_request_success', {
            defaultValue: 'Microphone access is ready. You can start voice input now.',
          })
        );
      } else {
        const reasonCode = nextSupport.reasonCode ?? 'recording-unavailable';
        // Note: 'microphone-not-found' / 'microphone-busy' / 'permission-denied' are
        // runtime-only sentinels coming from async recorder errors (see catch block below).
        // They are not part of the static `reasonCode` union, so we only check the dynamic path here.
        showGlobalNotification('error', translatePermissionFailure(t, reasonCode));
      }
    } catch (error) {
      if (version !== versions.current.support) return;
      const code = error instanceof Error ? error.message : 'recording-unavailable';
      setRequestError(code);
      if (code === 'permission-denied') {
        setSupport(current => current && {
          ...current, canRecord: false, permissionState: 'denied', reasonCode: 'permission-denied',
        });
      }
      showGlobalNotification(
        code === 'permission-denied' || code === 'microphone-not-found' || code === 'microphone-busy'
          ? 'warning'
          : 'error',
        translatePermissionFailure(t, code)
      );
    } finally {
      if (version === versions.current.support) setRequestingAccess(false);
    }
  }, [t]);

  const retryLoad = (retry: () => void) => (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      {t('settings:voice_input.load_failed', { defaultValue: 'Failed to load voice input settings.' })}
      <DsButton type="button" variant="outline" size="sm" onClick={retry}>
        {t('common:actions.retry', { defaultValue: 'Retry' })}
      </DsButton>
    </div>
  );

  const heading = (
    <div className="flex flex-wrap items-start justify-between gap-x-3">
      <div className="min-w-0 flex-[1_1_12rem]">
        <GroupTitle
          title={t('settings:voice_input.title', { defaultValue: 'Dictation' })}
          description={t('settings:voice_input.description_short', {
            defaultValue: 'Shortcuts, vocabulary, and history for dictation.',
          })}
        />
      </div>
      <div className="mb-3 flex max-w-full flex-wrap items-center gap-2 px-1">
        <DsButton
          type="button"
          variant="outline"
          size="sm"
          onClick={() => openSettingsTab('models')}
          className="rounded-lg border-border/65 bg-background/50 px-2.5 text-foreground hover:bg-muted/50"
        >
          <GearSix size={14} />
          {t('settings:voice_input.open_model_settings', { defaultValue: 'Open Model Assignments' })}
        </DsButton>
        <DsButton
          type="button"
          variant="outline"
          size="sm"
          onClick={() => openSettingsTab('apis')}
          className="rounded-lg border-border/65 bg-background/50 px-2.5 text-foreground hover:bg-muted/50"
        >
          <Wrench size={14} />
          {t('settings:voice_input.open_api_settings', { defaultValue: 'Open API Settings' })}
        </DsButton>
        <DsButton
          type="button"
          variant="outline"
          size="sm"
          onClick={() => openSettingsTab('statistics')}
          className="rounded-lg border-border/65 bg-background/50 px-2.5 text-foreground hover:bg-muted/50"
        >
          <ChartBar size={14} />
          {t('settings:voice_input.open_usage_statistics', { defaultValue: 'Open Usage Statistics' })}
        </DsButton>
      </div>
    </div>
  );

  if (loading) {
    return (
      <section className={embedded ? undefined : 'mt-8'}>
        {heading}
        <div className="rounded-2xl bg-muted px-3 py-3 sm:px-4">
          <div role="status" aria-busy="true" className="flex items-center gap-2 py-3 px-1 text-sm text-muted-foreground">
            <CircleNotch size={16} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            <span>
              {t('settings:voice_input.loading', {
                defaultValue: 'Loading voice input settings…',
              })}
            </span>
          </div>
        </div>
      </section>
    );
  }

  if (loadFailed) {
    return (
      <section className={embedded ? undefined : 'mt-8'}>
        {heading}
        {retryLoad(() => setReload(current => current + 1))}
      </section>
    );
  }

  const showDesktopHotkeyControls = !isMobilePlatform() && !(isWebUiShell() && isSmallScreen);
  const vocabularyCount = parseVocabularyDraft(vocabularyDraft).length;
  const activeHotkeyMode = config.hotkeyMode ?? DEFAULT_VOICE_INPUT_CONFIG.hotkeyMode;
  const assignedLabel =
    assignedModel.modelLabel ??
    assignedModel.model ??
    t('settings:voice_input.not_configured', { defaultValue: 'Not configured' });
  const assignedProvider = assignedModel.providerLabel ?? null;

  return (
    <section className={embedded ? undefined : 'mt-8'}>
      {heading}

      <div className="rounded-2xl bg-muted px-3 py-3 sm:px-4 [container-type:inline-size]">
      <div className="space-y-px">
        <StatusBar
          support={support}
          requestError={requestError}
          requestingAccess={requestingAccess}
          onRequestAccess={() => {
            void requestMicrophoneAccess();
          }}
          t={t}
        />

        <SettingRow
          title={t('settings:voice_input.assigned_model', { defaultValue: 'Assigned ASR Model' })}
          description={assignedProvider ?? undefined}
          controlClassName="[@container_(min-width:600px)]:!max-w-[60%]"
        >
          <div className="min-w-0 text-sm text-foreground/80 [overflow-wrap:anywhere] [@container_(min-width:600px)]:text-right">{assignedLabel}</div>
        </SettingRow>
        <ModelStatusHint assignedModel={assignedModel} t={t} />

        {showDesktopHotkeyControls && (
        <>
        <SettingRow
          title={t('settings:voice_input.trigger_mode_title', { defaultValue: 'Trigger Mode' })}
          description={t('settings:voice_input.trigger_mode_description', {
            defaultValue:
              'Hold the hotkey to speak, or tap once to toggle. Dictation inserts at the cursor without auto-sending.',
          })}
        >
          <HotkeyModeSegmented
            value={activeHotkeyMode}
            disabled={saving}
            onChange={handleSelectHotkeyMode}
            t={t}
          />
        </SettingRow>

        <SettingRow title={t('settings:voice_input.hotkey', { defaultValue: 'Hotkey' })}>
          <Input
            disabled={saving}
            aria-label={t('settings:voice_input.hotkey', { defaultValue: 'Hotkey' })}
            value={hotkeyEditing ? hotkeyDraft : formatShortcut(config.hotkey)}
            onFocus={() => {
              setHotkeyEditing(true);
              setHotkeyDraft(config.hotkey);
              hotkeyDirty.current = false;
            }}
            onKeyDown={(event) => {
              if (event.key === 'Tab' || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.stopPropagation();
              if (event.key === 'Escape') {
                event.preventDefault();
                setHotkeyEditing(false);
                hotkeyDirty.current = false;
                setHotkeyDraft(savedConfigRef.current.hotkey);
                setConfig((current) => ({ ...current, hotkey: savedConfigRef.current.hotkey }));
                event.currentTarget.blur();
                return;
              }
              const captured = buildShortcutString(event.nativeEvent);
              if (captured) {
                event.preventDefault();
                const nextConfig = { ...config, hotkey: captured };
                setConfig(nextConfig);
                setHotkeyDraft(captured);
                hotkeyDirty.current = false;
                setHotkeyEditing(false);
                void persist(nextConfig);
                event.currentTarget.blur();
              }
            }}
            onChange={(event) => {
              const value = event.target.value;
              setHotkeyEditing(true);
              hotkeyDirty.current = true;
              setHotkeyDraft(value);
              setConfig((current) => ({ ...current, hotkey: value }));
            }}
            onBlur={(event) => {
              const shouldPersist = hotkeyDirty.current;
              const rawValue = event.currentTarget.value;
              setHotkeyEditing(false);
              hotkeyDirty.current = false;
              if (!shouldPersist) {
                setHotkeyDraft(config.hotkey);
                return;
              }
              const nextConfig = { ...config, hotkey: rawValue };
              setConfig(nextConfig);
              void persist(nextConfig);
            }}
            className="w-40 font-mono"
          />
        </SettingRow>
        </>
        )}

        <SettingRow
          title={t('settings:voice_input.max_duration_ms', { defaultValue: 'Max Duration (ms)' })}
        >
          <Input
            disabled={saving}
            type="number"
            aria-label={t('settings:voice_input.max_duration_ms', { defaultValue: 'Max Duration (ms)' })}
            min={1000}
            max={600000}
            inputMode="numeric"
            value={maxDurationDraft}
            onChange={(event) => {
              setMaxDurationDraft(event.target.value);
            }}
            onBlur={(event) => {
              const raw = event.currentTarget.value.trim();
              const parsed = parseInt(raw, 10);
              const clamped = Number.isFinite(parsed)
                ? Math.min(600000, Math.max(1000, parsed))
                : savedConfigRef.current.maxDurationMs;
              setMaxDurationDraft(String(clamped));
              const nextConfig = {
                ...config,
                maxDurationMs: clamped,
              };
              setConfig(nextConfig);
              if (clamped !== savedConfigRef.current.maxDurationMs) {
                void persist(nextConfig);
              }
            }}
            className="w-32"
          />
        </SettingRow>

        <Subsection
          title={t('settings:voice_input.dictionary_title', { defaultValue: 'Dictation Vocabulary' })}
          description={t('settings:voice_input.dictionary_description', {
            defaultValue: 'Words or short phrases dictation should prefer. One per line.',
          })}
        >
          <Textarea
            className="scroll-area--native"
            aria-label={t('settings:voice_input.dictionary_title', { defaultValue: 'Dictation Vocabulary' })}
            disabled={saving}
            value={vocabularyDraft}
            onChange={(event) => setVocabularyDraft(event.target.value)}
            onBlur={(event) => handlePersistVocabulary(event.currentTarget.value)}
            rows={4}
            placeholder={t('settings:voice_input.dictionary_placeholder', {
              defaultValue: 'Photosynthesis\nAnkylosing spondylitis\nDeepStudent',
            })}
          />
          <div className="mt-1.5 text-xs text-muted-foreground/70">
            {t('settings:voice_input.dictionary_count', {
              defaultValue: '{{count}} phrase hints',
              count: vocabularyCount,
            })}
          </div>
        </Subsection>

        <Subsection
          title={t('settings:voice_input.history_title', {
            defaultValue: 'Recent Dictation History',
          })}
          description={
            historyState === 'ready' && historyEntries.length === 0
              ? t('settings:voice_input.history_empty', {
                  defaultValue: 'Your recent dictation transcripts will appear here.',
                })
              : undefined
          }
          rightSlot={
            historyEntries.length > 0 ? (
              <DsButton
                type="button"
                variant="outline"
                size="sm"
                className="!text-destructive"
                disabled={clearing}
                aria-busy={clearing}
                onClick={() => void handleClearHistory()}
              >
                <Trash size={14} />
                {t('settings:voice_input.history_clear', { defaultValue: 'Clear' })}
              </DsButton>
            ) : null
          }
        >
          {historyState === 'loading' && (
            <span role="status" className="text-xs text-muted-foreground">{t('common:loading')}</span>
          )}
          {historyState === 'failed' && retryLoad(() => void refreshHistory())}
          {historyEntries.length > 0 && (
            <div className="space-y-px">
              {historyEntries.map((entry) => (
                <HistoryEntryCard
                  key={entry.id}
                  entry={entry}
                  onCopy={handleCopyHistoryEntry}
                  copyLabel={t('settings:voice_input.history_copy', { defaultValue: 'Copy' })}
                />
              ))}
            </div>
          )}
        </Subsection>

        {/* 诊断（默认折叠） */}
        <div className="px-1">
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => setDiagnosticsOpen((prev) => !prev)}
            aria-expanded={diagnosticsOpen}
            className="!h-auto !px-0 !py-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <CaretDown
              className={cn(
                'h-3.5 w-3.5 transition-transform',
                diagnosticsOpen ? 'rotate-0' : '-rotate-90'
              )}
            />
            {t('settings:voice_input.diagnostics_title', { defaultValue: 'Diagnostics' })}
          </DsButton>
          {diagnosticsOpen && (
            <div className="pl-5 pb-2 space-y-2">
              <div className="grid gap-1.5 grid-cols-2 xl:grid-cols-4">
                <DiagnosticItem
                  label={t('settings:voice_input.diagnostics.permission', {
                    defaultValue: 'Permission',
                  })}
                  value={
                    support?.permissionState
                      ? t(`settings:voice_input.permission_states.${support.permissionState}`, {
                          defaultValue: support.permissionState,
                        })
                      : t('settings:voice_input.permission_states.unknown', {
                          defaultValue: 'unknown',
                        })
                  }
                />
                <DiagnosticItem
                  label={t('settings:voice_input.diagnostics.capture_api', {
                    defaultValue: 'Capture API',
                  })}
                  value={
                    support?.hasGetUserMedia === undefined
                      ? t('settings:voice_input.diagnostics.unknown', { defaultValue: 'Unknown' })
                      : support.hasGetUserMedia
                        ? 'getUserMedia'
                        : t('settings:voice_input.diagnostics.missing', { defaultValue: 'Missing' })
                  }
                />
                <DiagnosticItem
                  label={t('settings:voice_input.diagnostics.recorder_backend', {
                    defaultValue: 'Recorder Backend',
                  })}
                  value={
                    support?.recorderMode === 'media-recorder'
                      ? 'MediaRecorder'
                      : support?.recorderMode === 'pcm-wav'
                        ? 'PCM/WAV fallback'
                        : t('settings:voice_input.diagnostics.unavailable', {
                            defaultValue: 'Unavailable',
                          })
                  }
                />
                <DiagnosticItem
                  label={t('settings:voice_input.diagnostics.secure_context', {
                    defaultValue: 'Secure Context',
                  })}
                  value={
                    support?.isSecureContext === undefined
                      ? t('settings:voice_input.diagnostics.unknown', { defaultValue: 'Unknown' })
                      : support.isSecureContext
                        ? t('settings:voice_input.diagnostics.available', { defaultValue: 'Available' })
                        : t('settings:voice_input.diagnostics.missing', { defaultValue: 'Missing' })
                  }
                />
              </div>
              <p className="text-xs leading-5 text-muted-foreground/70">
                {t('settings:voice_input.runtime_hint', {
                  defaultValue:
                    'If recording support is unavailable, the app build is still missing platform microphone capability, the runtime is not exposing getUserMedia, or OS permission is blocked.',
                })}
              </p>
            </div>
          )}
        </div>
      </div>
      </div>
    </section>
  );
}

function DiagnosticItem({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0 [overflow-wrap:anywhere]">
      <div className="text-2xs uppercase tracking-wide text-muted-foreground/60">{label}</div>
      <div className="mt-0.5 text-xs text-foreground/80">{value}</div>
    </div>
  );
}

function translatePermissionFailure(
  t: ReturnType<typeof useTranslation>['t'],
  code: string
): string {
  const map: Record<string, string> = {
    'permission-denied': t('settings:voice_input.permission_request_denied', {
      defaultValue: 'Microphone access was denied. Allow it in the system dialog or OS settings.',
    }),
    'missing-get-user-media': t('settings:voice_input.permission_request_missing_runtime', {
      defaultValue: 'This runtime is not exposing getUserMedia, so microphone capture cannot start yet.',
    }),
    'microphone-not-found': t('settings:voice_input.permission_request_no_device', {
      defaultValue: 'No microphone was found. Connect or enable a microphone first.',
    }),
    'microphone-busy': t('settings:voice_input.permission_request_busy', {
      defaultValue: 'The microphone is busy in another app. Close the other app and try again.',
    }),
    'missing-recorder-backend': t('settings:voice_input.permission_request_missing_backend', {
      defaultValue:
        'Microphone access is granted, but this runtime still lacks a usable recording backend.',
    }),
    'insecure-context': t('settings:voice_input.permission_request_insecure_context', {
      defaultValue:
        'Microphone access is granted, but this runtime is not exposing a secure recording context yet.',
    }),
  };
  return (
    map[code] ??
    t('settings:voice_input.permission_request_failed', {
      defaultValue: 'Unable to activate microphone access in this environment.',
    })
  );
}

export default VoiceInputSettingsSection;
