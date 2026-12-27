import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowCounterClockwise,
  CaretDown,
  Check,
  CircleNotch,
  DownloadSimple,
  Eye,
  EyeSlash,
  Lightning,
} from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { ProviderIcon } from '@/components/ui/ProviderIcon';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/shad/Alert';
import { Badge } from '@/components/ui/shad/Badge';
import { Input } from '@/components/ui/shad/Input';
import { TECHNICAL_INPUT_PROPS } from '@/components/ui/shad/technicalInputProps';
import { cn } from '@/utils/cn';
import { readWelcomeModelStatus } from '../welcomeModelStatus';
import { ExternalToolImportPanel } from './ExternalToolImportPanel';
import {
  looksLikeStructuredExternalConfig,
  type ExternalLlmImportResult,
} from './externalImportApi';
import { BYOK_PRESETS } from './keyDetector';
import type {
  ByokAutoProvisionSummary,
  ByokProviderPreset,
} from './types';
import { useByokAutoProvisioner } from './useByokAutoProvisioner';

export interface QuickByokProvisionerCardProps {
  mode?: 'onboarding' | 'settings';
  defaultCollapsed?: boolean;
  externalImportTriggerSeq?: number;
  fetcher?: typeof fetch;
  autoProbeOnPaste?: boolean;
  onCompleted?: (summary: ByokAutoProvisionSummary) => void;
  onReadyStateChange?: (ready: boolean) => void;
  /** 宿主弹窗（如 WelcomeOnboardingDialog）自带底部主导航按钮时，隐藏卡内重复的「前往设置/开始学习」按钮 */
  hideFooterNavigationActions?: boolean;
  onExternalImported?: (result: ExternalLlmImportResult) => void;
  onOpenFullSettings?: () => void;
  className?: string;
}

const SETUP_STEPS = ['detect', 'probe', 'assign'] as const;
const SETUP_PROGRESS = {
  probing: ['done', 'active', 'pending'],
  provisioning: ['done', 'done', 'active'],
  completed: ['done', 'done', 'done'],
  partial_chat_only: ['done', 'done', 'done'],
  error: ['done', 'pending', 'pending'],
} as const;

export const QuickByokProvisionerCard: React.FC<QuickByokProvisionerCardProps> = ({
  mode = 'settings',
  defaultCollapsed = false,
  externalImportTriggerSeq,
  fetcher,
  autoProbeOnPaste = false,
  onCompleted,
  onReadyStateChange,
  hideFooterNavigationActions = false,
  onExternalImported,
  onOpenFullSettings,
  className,
}) => {
  const { t } = useTranslation(['settings', 'common', 'onboarding']);
  const [isCollapsed, setIsCollapsed] = useState<boolean>(
    mode === 'settings' ? defaultCollapsed : false,
  );
  const [userToggledCollapse, setUserToggledCollapse] = useState(false);
  const addressId = React.useId();
  const errorId = React.useId();
  const keyRef = useRef<HTMLInputElement>(null);
  const collapseToggleRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [revealed, setRevealed] = useState(false);
  const [showCustomUrl, setShowCustomUrl] = useState(false);
  const [entryTab, setEntryTab] = useState<'key' | 'import'>('key');
  const [externalInitialText, setExternalInitialText] = useState('');
  const [panelTriggerSeq, setPanelTriggerSeq] = useState(0);
  const [importing, setImporting] = useState(false);
  const [importedChatReady, setImportedChatReady] = useState<boolean | null>(null);
  const [externalImportDone, setExternalImportDone] = useState<ExternalLlmImportResult | null>(null);

  const handleExternalImported = (result: ExternalLlmImportResult) => {
    onExternalImported?.(result);
    if (mode === 'onboarding') {
      setExternalImportDone(result);
    } else {
      setEntryTab('key');
      setExternalInitialText('');
      setUserToggledCollapse(true);
      setIsCollapsed(true);
    }
  };

  const provisioner = useByokAutoProvisioner({
    fetcher,
    mode,
    autoProbeOnPaste,
  });

  const {
    state,
    rawApiKey,
    customBaseUrl,
    selectedPresetId,
    detection,
    summary,
    error,
    isBusy,
    setRawApiKey,
    handlePasteApiKey,
    setCustomBaseUrl,
    setSelectedPresetId,
    submitProvision,
    cancelProbe,
    reset,
  } = provisioner;

  const openExternalImport = useCallback((snippet = '') => {
    if (importing || state === 'provisioning') return;
    if (state === 'completed' || state === 'partial_chat_only') reset();
    else cancelProbe();
    setRevealed(false);
    setUserToggledCollapse(true);
    setIsCollapsed(false);
    setExternalInitialText(snippet);
    setEntryTab('import');
    setPanelTriggerSeq((prev) => prev + 1);
  }, [cancelProbe, importing, reset, state]);

  const previousTrigger = useRef(0);
  useEffect(() => {
    if (!externalImportTriggerSeq || externalImportTriggerSeq === previousTrigger.current) return;
    previousTrigger.current = externalImportTriggerSeq;
    openExternalImport();
  }, [externalImportTriggerSeq, openExternalImport]);

  const returnToKey = (clear = false) => {
    restoreFocus.current = true;
    setRevealed(false);
    setEntryTab('key');
    setExternalInitialText('');
    if (clear) {
      setShowCustomUrl(false);
      setExternalImportDone(null);
      setImportedChatReady(null);
      reset();
    } else {
      cancelProbe();
    }
  };

  useEffect(() => {
    if (restoreFocus.current && !isBusy) {
      restoreFocus.current = false;
      (keyRef.current ?? collapseToggleRef.current)?.focus();
    }
  }, [entryTab, isBusy, state, isCollapsed]);

  useEffect(() => {
    if (mode === 'settings' && !userToggledCollapse && state === 'idle' && !rawApiKey) {
      setIsCollapsed(defaultCollapsed);
    }
  }, [defaultCollapsed, mode, rawApiKey, state, userToggledCollapse]);

  useEffect(() => {
    if (error && (error.code === 'network_timeout' || error.code === 'auth_failed')) {
      if (detection.isAmbiguous) {
        setShowCustomUrl(true);
      }
    }
  }, [detection.isAmbiguous, error]);

  // 导入可以只保存服务商，也可以复用已有模型，数量本身无法说明对话是否可用。
  useEffect(() => {
    if (!externalImportDone) return;
    let cancelled = false;
    void readWelcomeModelStatus().then(
      ({ chatLabel }) => { if (!cancelled) setImportedChatReady(Boolean(chatLabel)); },
      () => { if (!cancelled) setImportedChatReady(false); },
    );
    return () => { cancelled = true; };
  }, [externalImportDone]);

  const isProvisionFinished = state === 'completed' || state === 'partial_chat_only';
  useEffect(() => {
    onReadyStateChange?.(isProvisionFinished || importedChatReady === true);
  }, [importedChatReady, isProvisionFinished, onReadyStateChange]);

  const getLocalizedPresetName = (preset: ByokProviderPreset): string => {
    if (preset.i18nProviderKey) {
      return t(preset.i18nProviderKey, { defaultValue: preset.displayName });
    }
    return preset.displayName;
  };

  if (mode === 'settings' && isCollapsed && !isBusy && entryTab === 'key') {
    return (
      <div
        data-testid="byok-provisioner-collapsed"
        className={cn(
          'flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-card)] border border-border/35 bg-[var(--surface-elevated)] px-3.5 py-2.5',
          className,
        )}
      >
        <p className="min-w-0 flex-1 basis-64 text-xs text-muted-foreground">
          {t('onboarding:setup.collapsedPrompt')}
        </p>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          <DsButton
            variant="ghost"
            size="sm"
            data-testid="byok-external-import-collapsed-btn"
            onClick={() => openExternalImport('')}
          >
            <DownloadSimple size={14} />
            <span>{t('settings:external_import.entry_short')}</span>
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            data-testid="byok-expand-button"
            ref={collapseToggleRef}
            className="shrink-0 rounded-control border-primary/35 bg-primary/12 px-3 font-medium text-primary hover:bg-primary/20"
            onClick={() => {
              restoreFocus.current = true;
              setUserToggledCollapse(true);
              setIsCollapsed(false);
            }}
          >
            {t('onboarding:setup.expand')}
          </DsButton>
        </div>
      </div>
    );
  }

  const isFinished = isProvisionFinished || externalImportDone !== null;
  const showDisambiguationPills =
    !isFinished &&
    detection.sanitizedApiKey.length > 0 &&
    detection.candidates.length > 0 &&
    !detection.usedCustomBaseUrl;

  return (
    <div
      data-testid="byok-provisioner-card"
      className={cn(
        '@container/byok rounded-[var(--radius-card)] border border-border/35 bg-[var(--surface-elevated)]',
        mode === 'onboarding' ? 'p-3.5 space-y-2.5' : 'p-4 space-y-3',
        className,
      )}
    >
      {/* Header */}
      <div className="flex flex-col items-start gap-2 @[410px]/byok:flex-row @[410px]/byok:justify-between @[410px]/byok:gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground leading-snug">
            {isFinished
              ? t('onboarding:setup.resultTitle')
              : mode === 'onboarding'
                ? t('onboarding:setup.optionalTitle')
                : t('onboarding:setup.title')}
          </h2>
          {!isFinished && (
            <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
              {entryTab === 'import'
                ? t('settings:external_import.description')
                : t('onboarding:setup.description')}
            </p>
          )}
        </div>

        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
          {!isFinished && (
            <SegmentedControl<'key' | 'import'>
              ariaLabel={t('onboarding:setup.method')}
              size="compact"
              value={entryTab}
              onValueChange={(next) => {
                if (next === 'import') openExternalImport();
                else {
                  setEntryTab('key');
                  setExternalInitialText('');
                }
              }}
              options={[
                { value: 'key', label: t('onboarding:setup.pasteKey'), disabled: importing },
                { value: 'import', label: t('settings:external_import.entry_short'), disabled: state === 'provisioning' },
              ]}
            />
          )}
          {mode === 'settings' && !isBusy && !importing && (
            <DsButton
              variant="ghost"
              size="sm"
              data-testid="byok-collapse-button"
              ref={collapseToggleRef}
              onClick={() => {
                restoreFocus.current = true;
                setEntryTab('key');
                setRevealed(false);
                setExternalInitialText('');
                setUserToggledCollapse(true);
                setIsCollapsed(true);
              }}
            >
              {t('settings:byok.collapseAction')}
            </DsButton>
          )}
        </div>
      </div>

      {/* Inline External Tool Import Panel */}
      {!isFinished && entryTab === 'import' && (
        <ExternalToolImportPanel
          initialTextInput={externalInitialText}
          triggerSeq={panelTriggerSeq}
          externalImportTriggerSeq={externalImportTriggerSeq}
          onCancel={() => returnToKey()}
          onImported={handleExternalImported}
          onImportingChange={setImporting}
        />
      )}

      {/* Input Form */}
      {!isFinished && entryTab === 'key' && (
        <form
          className="space-y-2.5"
          aria-busy={isBusy}
          onSubmit={(event) => {
            event.preventDefault();
            if (isBusy) return;
            if (looksLikeStructuredExternalConfig(rawApiKey)) {
              const snippet = rawApiKey;
              setRawApiKey('');
              openExternalImport(snippet);
              return;
            }
            void submitProvision();
          }}
        >
          <div data-input-actions className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1 min-w-0">
              <Input
                {...TECHNICAL_INPUT_PROPS}
                ref={keyRef}
                data-testid="byok-key-input"
                type={revealed ? 'text' : 'password'}
                value={rawApiKey}
                disabled={isBusy}
                required
                aria-invalid={error?.code === 'auth_failed' || undefined}
                aria-describedby={error ? errorId : undefined}
                aria-label={t('settings:api.modal.fields.api_key')}
                placeholder={t('settings:external_import.quick_input_placeholder')}
                onChange={(event) => setRawApiKey(event.target.value)}
                onPaste={(event) => {
                  const text = event.clipboardData?.getData('text');
                  if (text) {
                    event.preventDefault();
                    if (looksLikeStructuredExternalConfig(text)) {
                      openExternalImport(text);
                      return;
                    }
                    handlePasteApiKey(text);
                  }
                }}
                className="pr-12 font-mono text-lg md:text-xs [@media(pointer:coarse)]:text-lg truncate"
              />
              <DsButton
                type="button"
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={revealed ? t('settings:byok.hideKey') : t('settings:byok.showKey')}
                onClick={() => setRevealed((prev) => !prev)}
                className="absolute right-0.5 top-1/2 -translate-y-1/2 lg:h-8 lg:w-8 lg:min-h-8 lg:min-w-8 text-muted-foreground hover:text-foreground"
              >
                {revealed ? <EyeSlash size={15} /> : <Eye size={15} />}
              </DsButton>
            </div>

            <DsButton
              type="submit"
              variant="ghost"
              size="sm"
              data-testid="byok-submit-button"
              disabled={isBusy || !detection.sanitizedApiKey}
              className="lg:h-9 shrink-0 max-w-full !whitespace-normal gap-1.5 rounded-control !border-transparent !bg-foreground px-3.5 text-xs font-medium !text-background hover:!bg-foreground/90 hover:!text-background"
            >
              {isBusy ? (
                <CircleNotch size={14} className="animate-spin" />
              ) : (
                <Lightning size={14} weight="fill" />
              )}
              <span>{isBusy ? t('onboarding:setup.connecting') : t('onboarding:setup.connect')}</span>
            </DsButton>
          </div>

          {state === 'probing' && (
            <DsButton type="button" variant="ghost" size="sm" onClick={() => returnToKey()}>
              {t('common:actions.cancel')}
            </DsButton>
          )}

          {/* Detected Provider Chip + Custom URL Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              {detection.sanitizedApiKey.length > 0 &&
                detection.preset &&
                !detection.isAmbiguous && (
                  <div
                    data-testid="byok-detected-chip"
                    className="inline-flex items-center gap-1.5 rounded-md border border-border/35 bg-background/70 px-2 py-1 text-foreground/90"
                  >
                    <ProviderIcon
                      modelId={detection.preset.iconModelId}
                      size={14}
                      showTooltip={false}
                      variant="color"
                    />
                    <span className="truncate">
                      {t('onboarding:setup.detectedProvider', { provider: getLocalizedPresetName(detection.preset) })}
                    </span>
                  </div>
                )}

              {detection.sanitizedApiKey.length > 0 && detection.isAmbiguous && (
                <div
                  data-testid="byok-ambiguous-chip"
                  className="inline-flex items-center gap-1.5 text-muted-foreground"
                >
                  <span>{t('onboarding:setup.chooseProvider')}</span>
                </div>
              )}
            </div>

            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid="byok-toggle-custom-url"
              onClick={() => setShowCustomUrl((prev) => !prev)}
              aria-expanded={showCustomUrl}
              className="!h-auto min-h-6 max-w-full min-w-0 !whitespace-normal !gap-[4px] border-0 bg-transparent !px-[4px] text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
            >
              <span className="min-w-0 break-words text-left leading-snug">
                {t('onboarding:setup.customAddress')}
              </span>
              <CaretDown
                size={12}
                className={cn('transition-transform', showCustomUrl && 'rotate-180')}
              />
            </DsButton>
          </div>

          {/* Ambiguous sk-* Provider Pills */}
          {showDisambiguationPills && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="byok-candidate-pills">
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={selectedPresetId === null}
                onClick={() => setSelectedPresetId(null)}
                disabled={isBusy}
                className={cn(
                  'lg:h-7 gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors',
                  selectedPresetId === null
                    ? 'border-foreground/40 bg-foreground/[0.07] font-medium text-foreground'
                    : 'border-border/35 bg-background/50 font-normal text-muted-foreground hover:text-foreground',
                )}
              >
                <span>{t('onboarding:setup.autoDetect')}</span>
              </DsButton>

              {detection.candidates.map((candidate) => {
                const isSelected = selectedPresetId === candidate.id;
                return (
                  <DsButton
                    key={candidate.id}
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`byok-pill-${candidate.id}`}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedPresetId(candidate.id)}
                    disabled={isBusy}
                    className={cn(
                      'lg:h-7 gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors',
                      isSelected
                        ? 'border-foreground/40 bg-foreground/[0.07] font-medium text-foreground'
                        : 'border-border/35 bg-background/50 font-normal text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <ProviderIcon
                      modelId={candidate.iconModelId}
                      size={13}
                      showTooltip={false}
                      variant="color"
                    />
                    <span>{getLocalizedPresetName(candidate)}</span>
                  </DsButton>
                );
              })}
            </div>
          )}

          {/* Expandable Custom Base URL Input */}
          {showCustomUrl && (
            <div className="space-y-1.5 pt-2 border-t border-border/35">
              <label
                htmlFor={addressId}
                className="block text-xs text-muted-foreground"
              >
                {t('onboarding:setup.optionalAddress')}
              </label>
              <Input
                {...TECHNICAL_INPUT_PROPS}
                id={addressId}
                data-testid="byok-custom-base-url"
                value={customBaseUrl}
                disabled={isBusy}
                onChange={(event) => setCustomBaseUrl(event.target.value)}
                placeholder="https://api.example.com/v1"
                className="font-mono text-lg md:text-xs [@media(pointer:coarse)]:text-lg"
              />
            </div>
          )}
        </form>
      )}

      {/* Live 3-Step Progress Stepper */}
      {entryTab === 'key' && state !== 'idle' && state !== 'detecting' && (
        <div
          role="status"
          data-testid="byok-progress-stepper"
          className="grid grid-cols-1 divide-y divide-border/35 rounded-md border border-border/35 bg-background/60 @[410px]/byok:grid-cols-3 @[410px]/byok:divide-x @[410px]/byok:divide-y-0"
        >
          {SETUP_PROGRESS[state].map((status, index) => (
            <div
              key={SETUP_STEPS[index]}
              aria-current={status === 'active' ? 'step' : undefined}
              className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs min-w-0"
            >
              {status === 'done' ? (
                <Check size={12} weight="bold" className="shrink-0 text-success" />
              ) : status === 'active' ? (
                <CircleNotch size={12} className="shrink-0 text-primary animate-spin motion-reduce:animate-none" />
              ) : <span aria-hidden="true" className="w-[12px] shrink-0" />}
              <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                {index + 1}.
              </span>
              <span
                className={cn(
                  'min-w-0 whitespace-normal leading-snug [overflow-wrap:anywhere]',
                  status === 'pending' ? 'text-muted-foreground' : 'text-foreground',
                )}
              >
                {t(`onboarding:setup.steps.${SETUP_STEPS[index]}`)}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Error State */}
      {entryTab === 'key' && state === 'error' && error && (
        <Alert
          variant="destructive"
          id={errorId}
          data-testid="byok-error-alert"
          className="border border-destructive/30 px-3 py-2.5"
        >
          <AlertDescription className="text-xs text-destructive leading-relaxed">
            {error.message}
          </AlertDescription>
        </Alert>
      )}

      {/* Completed Full Study Features Summary */}
      {state === 'completed' && summary && (
        <div role="status" data-testid="byok-completed-summary" className="space-y-3 pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <ProviderIcon
                modelId={summary.preset.iconModelId}
                size={15}
                showTooltip={false}
                variant="color"
              />
              <span className="text-xs font-medium text-foreground">
                {t('onboarding:setup.ready')}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant="secondary"
                data-testid="byok-vector-dimension-badge"
                className="gap-1.5 border border-success/25 bg-success/10 text-success font-normal"
              >
                {summary.dimension !== null && (
                  <span className="font-mono tabular-nums">{summary.dimension}</span>
                )}
                <span>{t('onboarding:setup.searchReady')}</span>
              </Badge>
            </div>
          </div>

          <p className="text-xs text-muted-foreground leading-relaxed">
            {t('onboarding:setup.fullSummary', {
              models: summary.enabledModelCount,
              features: summary.assignedSlotCount,
            })}
          </p>

          {summary.keptExistingDefaultDimension !== null && (
            <p className="text-xs text-muted-foreground">
              {t('onboarding:setup.searchPreserved')}
            </p>
          )}
        </div>
      )}

      {/* Chat-Only Fallback Banner */}
      {state === 'partial_chat_only' && summary && (
        <Alert
          data-testid="byok-chat-only-banner"
          className="border border-warning/25 bg-warning/[0.06] px-3.5 py-3"
        >
          <div className="min-w-0 space-y-1">
            <AlertTitle className="text-xs font-medium text-foreground">
              {t('onboarding:setup.chatReady')}
            </AlertTitle>
            <AlertDescription className="text-xs text-muted-foreground leading-relaxed">
              {t('onboarding:setup.chatSummary', { features: summary.assignedSlotCount })}
            </AlertDescription>
          </div>
        </Alert>
      )}

      {/* Compact Study Feature Assignment List */}
      {isFinished && summary && (
        <div
          data-testid="byok-slots-grid"
          className="divide-y divide-border/35 border-t border-border/35 pt-1"
        >
          {summary.slots.map((slot) => (
            <div
              key={slot.roleId}
              className="flex items-center justify-between gap-2 px-1 py-1.5 text-xs"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="font-mono tabular-nums text-muted-foreground">
                  {slot.slotNumber}.
                </span>
                <span className={cn('truncate', slot.configId ? 'text-foreground/90' : 'text-muted-foreground')}>
                  {t(`onboarding:roles.${slot.roleId}`)}
                </span>
              </div>
              <span className="max-w-[48%] truncate font-mono tabular-nums text-2xs text-muted-foreground">
                {slot.modelLabel ??
                  (slot.preservedExisting && slot.configId
                    ? t('settings:config_status.configured')
                    : t('onboarding:setup.inactive'))}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Onboarding External Import Completed State */}
      {externalImportDone !== null && !summary && (
        <div aria-live="polite" data-testid="byok-external-import-summary" className="space-y-3 pt-1">
          <div className="flex items-center gap-2">
            <Check size={14} weight="bold" className="shrink-0 text-success" />
            <span className="text-xs font-medium text-foreground">
              {t('settings:external_import.notifications.import_success_title')}
            </span>
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {t('settings:external_import.notifications.import_success_desc', {
              vendorCount:
                externalImportDone.importedVendorCount + externalImportDone.updatedVendorCount,
              modelCount: externalImportDone.importedModelCount,
              slotCount: externalImportDone.assignedSlotCount,
            })}
          </p>
          {importedChatReady !== true && (
            <p role="status" className="text-xs leading-relaxed text-muted-foreground">
              {importedChatReady === null
                ? t('onboarding:setup.checkingModels')
                : t('onboarding:setup.unconfirmed')}
            </p>
          )}
        </div>
      )}
      {isFinished && (summary || externalImportDone) && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-border/35">
          <DsButton
            variant="ghost"
            size="sm"
            data-testid={summary ? 'byok-reset-button' : undefined}
            onClick={() => returnToKey(true)}
          >
            <ArrowCounterClockwise size={14} />
            <span>{summary ? t('onboarding:setup.anotherKey') : t('settings:external_import.actions.import_more_or_reset')}</span>
          </DsButton>
          {mode === 'onboarding' && !hideFooterNavigationActions && (onOpenFullSettings || onCompleted) && (
            <div className="flex items-center gap-2">
              {onOpenFullSettings && (
                <DsButton variant="ghost" size="sm" onClick={onOpenFullSettings}>
                  {t('onboarding:openSettings')}
                </DsButton>
              )}
              {onCompleted && (
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={summary ? 'byok-enter-app-button' : 'byok-external-enter-app-button'}
                  className="lg:h-9 rounded-control !border-transparent !bg-foreground px-4 text-xs font-medium !text-background hover:!bg-foreground/90 hover:!text-background active:!bg-foreground/85"
                  onClick={() => {
                    if (summary) onCompleted(summary);
                    else if (externalImportDone) onCompleted({
                      status: 'completed',
                      preset: BYOK_PRESETS.custom,
                      baseUrl: '',
                      probedModelCount: externalImportDone.importedModelCount,
                      enabledModelCount: externalImportDone.importedModelCount,
                      assignedSlotCount: externalImportDone.assignedSlotCount,
                      slots: [],
                      dimension: null,
                      keptExistingDefaultDimension: null,
                      latencyMs: 0,
                    });
                  }}
                >
                  {t('onboarding:setup.startLearning')}
                </DsButton>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default QuickByokProvisionerCard;
