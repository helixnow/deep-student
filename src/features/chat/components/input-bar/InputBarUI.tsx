/**
 * Chat V2 - InputBarUI 壳体与交互编排组件
 *
 * 只通过 props 接收数据和回调，不订阅业务 Store。
 * 附件流水线、草稿/粘贴胶囊、斜杠命令与发送控制已拆分至独立 Hook。
 */

import React, { useRef, useState, useCallback, useEffect, useLayoutEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  UploadSimple,
  Info,
  Key,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import { DsButton } from '@/components/ui/DsButton';
import { recordComposerEdit } from '@/shared/chat/composerEdits';
import { supportsDesktopControl } from '@/utils/platform';
import { DesktopPanel } from './DesktopPanel';
import type { InputBarUIProps } from './types';
import { buildAnswerFirstQuizDraft } from '../../commands/slashCommandProtocol';
import { confirmChatPrefillRender, isAwaitingChatPrefill } from '../../navigation/pendingChatNavigation';
import { useChatInputInbox } from '../../context/chatInputInbox';
import { sessionManager } from '../../core/session/sessionManager';
import { COMPOSER_PANEL_KEYS, type PanelStates } from '../../core/types/common';
const LazyModelMentionPopover = React.lazy(() =>
  import('./ModelMentionPopover').then((m) => ({ default: m.ModelMentionPopover })),
);
const LazySkillSlashPopover = React.lazy(() =>
  import('./SkillSlashPopoverView').then((m) => ({ default: m.SkillSlashPopover })),
);
import { ModelMentionChips } from './ModelMentionChip';
import { ContextRefChips } from './ContextRefChips';
import { PageRefChips } from './PageRefChips';
import { AttachmentPreviewChips } from './AttachmentPreviewChips';
import { StudyScopeChip } from './StudyScopeChip';
import { BoundSkillChipsBar } from '../../skills/components/BoundSkillChipsBar';
import { useMobileLayoutSafe } from '@/components/layout/MobileLayoutContext';
import { useOverlayCoordinator } from '@/components/shared/OverlayCoordinator';
import { canCapturePhoto as detectCanCapturePhoto } from './inputBarCapabilities';
const LazyBlockingInteractionBar = React.lazy(() =>
  import('./BlockingInteractionBar').then((m) => ({ default: m.BlockingInteractionBar })),
);
import { ComposerPanelOverlay } from './ComposerPanelOverlay';
import { ComposerInlinePanel } from './ComposerInlinePanel';
import './MobileComposer.css';
import { ThreadContentShell } from '../ui/ThreadContentShell';
import { activatePdfPageRefSession, getSoleComposerSession } from './pdfPageRefRouting';
import { COMMAND_EVENTS } from '@/command-palette/hooks/useCommandEvents';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { addChatEventListener, CHAT_EVENTS } from '@/events/chat';
import { watchComposerFocus } from '../../utils/watchComposerFocus';
import { setPendingSettingsTab } from '@/utils/pendingSettingsTab';
import { useVoiceInputIntegration } from '@/voice-input';
import { registerBackHandler, BACK_PRIORITY, hasOpenRadixOverlayBesides } from '@/app/navigation/androidBackCoordinator';
import { useKeyboardInset, useIsKeyboardShown, isEditableElement } from '@/hooks/useKeyboardHeight';
import { setComposerDockHeight } from '@/hooks/useComposerDockHeight';
import { ComposerTextarea, type ComposerTextareaProps } from './ComposerTextarea';
import { ComposerToolbar } from './ComposerToolbar';
import { AttachmentPanelBody } from './AttachmentPanelBody';
import { INPUT_BAR_CONFIG } from './inputBarConfig';
import {
  computeSendAvailability,
  resolveSendBlockedReason,
  resolveInlineSendHint,
} from './sendAvailability';
import {
  MOBILE_DOCK_CLEARANCE_CSS_EXPR,
  readMobileDockClearanceSnapshot,
  scheduleIdle,
  shouldShowFloatingPreemptControl,
  useDeferredOpen,
  type DeferredPanelState,
  type MobileDockClearanceSnapshot,
  type PastedTextPill,
} from './composerDraftAndPaste';
import { useComposerAttachmentPipeline } from './useComposerAttachmentPipeline';
import { useComposerSlashAndSend } from './useComposerSlashAndSend';

export {
  LARGE_PASTE_PILL_CHAR_THRESHOLD,
  LARGE_PASTE_PILL_LINE_THRESHOLD,
  MAX_PASTED_PILLS,
  MOBILE_DOCK_CLEARANCE_CSS_EXPR,
  MOBILE_DOCK_REVEALED_FALLBACK_PX,
  SessionDraftLruStore,
  createPastedTextPill,
  expandInputWithPills,
  globalSessionDraftLru,
  isCameraImageFile,
  readMobileDockClearanceSnapshot,
  shouldCollapsePasteAsPill,
  shouldShowFloatingPreemptControl,
  type ComposerDraftInput,
  type ComposerDraftRecord,
  type FloatingPreemptControlState,
  type PastedTextPill,
} from './composerDraftAndPaste';

const DESKTOP_DOCK_GAP_PX = INPUT_BAR_CONFIG.gaps.desktop;
const MOBILE_DOCK_GAP_PX = INPUT_BAR_CONFIG.gaps.mobile;
const MOBILE_BREAKPOINT_PX = INPUT_BAR_CONFIG.breakpoints.mobile;
const INITIAL_PLACEHOLDER_HEIGHT = INPUT_BAR_CONFIG.heights.placeholder;
const HEIGHT_CHANGE_THRESHOLD = INPUT_BAR_CONFIG.heights.changeThreshold;
const HEAVY_UI_DELAY_MS = INPUT_BAR_CONFIG.delays.heavyUI;

const COMPOSER_OVERLAY_OWNER_ID = 'input-bar-composer';
const COMPOSER_OWNED_OVERLAY_SELECTOR = '[data-app-menu-id]';

export interface InputBarUIExtendedProps extends InputBarUIProps {
  compositionRef?: ComposerTextareaProps['compositionRef'];
  queueLength?: number;
  onResumeQueue?: (isComposerReady: () => boolean) => Promise<void>;
  collapsedQueueControl?: React.ReactNode;
  allowSteer?: boolean;
  onSteerSend?: () => void | Promise<void>;
  suppressDraftRestore?: boolean;
  latestPersistedUserText?: string | null;
}

const InputBarUIInner: React.FC<InputBarUIExtendedProps> = ({
  inputValue,
  compositionRef,
  canSend,
  queueEnabled = false,
  queueFull = false,
  queueLength = 0,
  onResumeQueue,
  collapsedQueueControl,
  allowSteer = true,
  canSubmit,
  canAbort,
  isStreaming,
  disabledReason,
  attachments,
  panelStates,
  sessionUsage,
  contextWindowUsage,
  sessionSwitchKey = 0,
  onInputChange,
  onSend,
  onSteerSend,
  onAbort,
  onAddAttachment,
  onUpdateAttachment,
  onRemoveAttachment,
  onClearAttachments,
  onFilesUpload,
  onSetPanelState,
  onCompactContext,
  isCompactingContext = false,
  compactContextStatus = null,
  getCompactionInfo,
  placeholder,
  sendShortcut = 'enter',
  leftAccessory,
  extraButtonsRight,
  inputToolSlot,
  composerInlinePanel,
  className,
  autoFocus = false,
  renderModelPanel,
  renderAdvancedPanel,
  renderMcpPanel,
  renderSkillPanel,
  onOpenRuntimeModelPanel,
  textbookOpen,
  onTextbookToggle,
  modelMentionState,
  modelMentionActions,
  runtimeModelLabel,
  runtimeModelProviderLabel,
  runtimeModelIconId,
  runtimeCurrentModelId,
  runtimeModelOptions = [],
  onSelectRuntimeModel,
  runtimeModelMultiSelect,
  enableThinking,
  thinkingStateLabel,
  thinkingUnsupported,
  thinkingCanDisable = true,
  thinkingDepthOptions,
  thinkingDepthValue,
  onToggleThinking,
  onSetThinkingDepth,
  activeSkillIds,
  hasLoadedSkills,
  onToggleSkill,
  onDeactivateSkill,
  onClearAllSkills,
  selectedMcpServerCount = 0,
  pendingContextRefs,
  onRemoveContextRef,
  onClearContextRefs,
  onOpenResourceLibrary,
  onContextRefCreated,
  pendingApprovalRequest,
  sessionId,
  permissionPreset = 'relaxed',
  onPermissionPresetChange,
  knowledgeBaseProactive = false,
  onKnowledgeBaseProactiveChange,
  ragEnabled = true,
  onRagEnabledChange,
  webSearchEnabled = true,
  onWebSearchEnabledChange,
  browserTabs,
  onAttachBrowserTab,
  onAttachAllBrowserTabs,
  onRefreshBrowserTabs,
  studyScope,
  pdfPageRefs,
  onRemovePdfPageRef,
  onClearPdfPageRefs,
  effectiveChatModelId,
  desktopModelId,
  missingApiKey = false,
  onOpenApiSettings,
  slashRuntimeStatus,
  onExecuteBuiltinSlashCommand,
  slashOverlayCard,
  suppressDraftRestore = false,
  latestPersistedUserText = null,
}) => {
  const { t } = useTranslation(['analysis', 'common', 'chatV2', 'settings', 'skills']);
  const mobileLayout = useMobileLayoutSafe();
  const isMobile = mobileLayout?.isMobile ?? false;
  const globalKeyboardInset = useKeyboardInset();
  const keyboardShown = useIsKeyboardShown();

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaScrollViewportRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const inputContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const configureApiKeyBtnRef = useRef<HTMLButtonElement>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);
  const panelContainerRef = useRef<HTMLDivElement>(null);
  const composerPanelOverlayRef = useRef<HTMLDivElement | null>(null);
  const runtimeModelTriggerRef = useRef<HTMLSpanElement | null>(null);

  const [missingApiKeyAttention, setMissingApiKeyAttention] = useState(false);
  useEffect(() => {
    if (!missingApiKey) setMissingApiKeyAttention(false);
  }, [missingApiKey]);

  const handleOpenApiSettingsClick = useCallback(() => {
    if (onOpenApiSettings) {
      onOpenApiSettings();
      return;
    }
    setPendingSettingsTab('apis');
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'apis' });
  }, [onOpenApiSettings]);

  const [inputContainerHeight, setInputContainerHeight] = useState<number>(INITIAL_PLACEHOLDER_HEIGHT);
  const [textareaViewportHeight, setTextareaViewportHeight] = useState<number>(40);
  const lastMeasuredHeightRef = useRef<number>(INITIAL_PLACEHOLDER_HEIGHT);
  const [bottomGapPx, setBottomGapPx] = useState(DESKTOP_DOCK_GAP_PX);
  const [mobileDockClearance, setMobileDockClearance] = useState<MobileDockClearanceSnapshot>(() =>
    readMobileDockClearanceSnapshot(null),
  );
  const [composerEditableFocused, setComposerEditableFocused] = useState(false);
  const [composerTextareaFocused, setComposerTextareaFocused] = useState(false);
  const [isAttachmentMenuOpen, setIsAttachmentMenuOpen] = useState(false);
  const [composerCaretPos, setComposerCaretPos] = useState(0);
  const [isReady, setIsReady] = useState(false);
  const prevSessionSwitchKeyRef = useRef(sessionSwitchKey);

  const [pastedPills, setPastedPills] = useState<PastedTextPill[]>([]);
  const pastedPillsRef = useRef<PastedTextPill[]>(pastedPills);
  pastedPillsRef.current = pastedPills;

  const panelStatesRef = useRef(panelStates);
  useEffect(() => {
    panelStatesRef.current = panelStates;
  }, [panelStates]);

  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const hasSessionDraft = Boolean(sessionId && sessionManager.peek(sessionId));

  // Standalone composers have no session store to release their preview URLs.
  useEffect(() => {
    if (hasSessionDraft) return;
    return () => {
      attachmentsRef.current.forEach(att => {
        if (att.previewUrl?.startsWith('blob:')) {
          URL.revokeObjectURL(att.previewUrl);
        }
      });
    };
  }, [hasSessionDraft]);

  const commitComposerEdit = useCallback((value: string) => {
    recordComposerEdit(sessionId);
    onInputChange(value);
  }, [sessionId, onInputChange]);

  const attPipeline = useComposerAttachmentPipeline({
    t,
    sessionId,
    sessionSwitchKey,
    isReady,
    isMobile,
    inputValue,
    onInputChange: commitComposerEdit,
    setComposerCaretPos,
    textareaRef,
    dropZoneRef,
    attachments,
    attachmentsRef,
    pendingContextRefs,
    effectiveChatModelId,
    onAddAttachment,
    onUpdateAttachment,
    onRemoveAttachment,
    onFilesUpload,
    onContextRefCreated,
    pastedPillsRef,
    setPastedPills,
  });

  const { processFilesToAttachments } = attPipeline;
  useChatInputInbox(sessionId, isReady, processFilesToAttachments);

  useEffect(() => {
    if (!sessionId || !isAwaitingChatPrefill(sessionId, inputValue)) return;
    const field = textareaRef.current;
    if (!field) return;
    const confirm = () => {
      if (!field.isConnected || field.value !== inputValue
        || sessionManager.getCurrentSessionId() !== sessionId
        || field.checkVisibility?.({ visibilityProperty: true }) === false) return;
      confirmChatPrefillRender(sessionId, inputValue);
    };
    confirm();
    if (!isAwaitingChatPrefill(sessionId, inputValue) || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(confirm);
    observer.observe(field);
    return () => observer.disconnect();
  }, [sessionId, inputValue]);

  const canCapturePhoto = useMemo(() => detectCanCapturePhoto(), []);
  const handleCameraClick = useCallback(() => {
    if (cameraInputRef.current) {
      cameraInputRef.current.value = '';
      cameraInputRef.current.click();
    }
  }, []);

  const attachmentCount = attachments.length;
  const runtimeModelTitle = t('chatV2:inputBar.runtimeModelTitle');
  const hasText = inputValue.trim().length > 0;
  const hasPastedPills = pastedPills.length > 0;
  const hasAttachments = attachmentCount > 0;
  const hasContent = hasText || hasPastedPills || hasAttachments;
  const isComposerEmpty = !hasContent;
  const canShowQueueButton = Boolean(queueEnabled);
  const canShowSteerButton = Boolean(canAbort && allowSteer !== false);
  const showFloatingPreemptBar =
    shouldShowFloatingPreemptControl({
      isStreaming,
      hasDraftText: hasText || hasPastedPills,
      isExecutingCommand: false,
    }) && (canShowQueueButton || canShowSteerButton);

  const canSendWithAttachments = hasText || hasPastedPills || attPipeline.hasSendableAttachments;
  const showStop = isStreaming;
  const effectiveCanSubmit = canSubmit ?? (canSend || (hasPastedPills && !isStreaming));
  const blockingAttachmentInfo = useMemo(() => (
    attPipeline.firstBlockingAttachment
      ? {
          name: attPipeline.firstBlockingAttachment.name,
          missingModesLabel: attPipeline.formatModeList(attPipeline.firstBlockingAttachment.missingModes),
        }
      : null
  ), [attPipeline.firstBlockingAttachment, attPipeline.formatModeList]);

  const sendAvailability = useMemo(() => computeSendAvailability({
    showStop,
    queueFull,
    externalReason: disabledReason,
    hasUploadingAttachments: attPipeline.hasUploadingAttachments,
    hasProcessingMedia: attPipeline.hasProcessingMedia,
    firstBlockingAttachment: blockingAttachmentInfo,
    hasSendableContent: canSendWithAttachments,
    canSubmit: effectiveCanSubmit,
  }), [
    showStop,
    queueFull,
    disabledReason,
    attPipeline.hasUploadingAttachments,
    attPipeline.hasProcessingMedia,
    blockingAttachmentInfo,
    canSendWithAttachments,
    effectiveCanSubmit,
  ]);
  const disabledSend = sendAvailability.disabled;
  // Keep empty Enter disabled. Only a deliberate press on the primary button
  // can resume a queue, including one that has no room for another submission.
  const canResume = Boolean(onResumeQueue && queueEnabled && !showStop && canSend && effectiveCanSubmit &&
    isComposerEmpty && !inputValue && !missingApiKey && !disabledReason && !isCompactingContext &&
    !pendingContextRefs?.some(ref => !ref.isSticky) && !pdfPageRefs?.pages.length &&
    !attPipeline.hasUploadingAttachments && !attPipeline.hasProcessingMedia && !blockingAttachmentInfo);
  // Removing a paste pill can restore the same button while its old check is pending.
  const resumeVersion = useRef(0);
  React.useLayoutEffect(() => () => { resumeVersion.current += 1; }, [canResume]);
  const resumeQueue = canResume && onResumeQueue ? () => {
    const version = resumeVersion.current;
    void onResumeQueue(() => resumeVersion.current === version && !!textareaRef.current?.isConnected &&
      !textareaRef.current.value && !pastedPillsRef.current.length);
  } : undefined;
  const sendBlockedReason = useMemo(
    () => resolveSendBlockedReason(t, sendAvailability.code, {
      externalReason: disabledReason,
      firstBlockingAttachment: blockingAttachmentInfo,
    }),
    [t, sendAvailability.code, disabledReason, blockingAttachmentInfo],
  );
  const sendBlockedInlineHint = useMemo(
    () => resolveInlineSendHint(t, sendAvailability, {
      externalReason: disabledReason,
      firstBlockingAttachment: blockingAttachmentInfo,
    }),
    [t, sendAvailability, disabledReason, blockingAttachmentInfo],
  );

  const closeAllPanels = useCallback(() => {
    COMPOSER_PANEL_KEYS.forEach((panel) => {
      if (panelStates[panel]) {
        onSetPanelState(panel, false);
      }
    });
  }, [onSetPanelState, panelStates]);

  const togglePanel = useCallback((panelName: keyof PanelStates) => {
    const currentState = panelStates[panelName];
    setIsAttachmentMenuOpen(false);
    modelMentionActions?.closeAutoComplete();
    if (!currentState) {
      COMPOSER_PANEL_KEYS.forEach((p) => {
        if (p !== panelName && panelStates[p]) onSetPanelState(p, false);
      });
    }
    onSetPanelState(panelName, !currentState);
  }, [modelMentionActions, panelStates, onSetPanelState]);

  const toggleAttachmentPanel = useCallback(() => {
    togglePanel('attachment');
  }, [togglePanel]);

  const handleOpenRuntimeModelPanel = useCallback((mode: 'single' | 'compare' = 'single') => {
    setIsAttachmentMenuOpen(false);
    modelMentionActions?.closeAutoComplete();
    if (onOpenRuntimeModelPanel) {
      onOpenRuntimeModelPanel(mode);
      return;
    }
    togglePanel('model');
  }, [modelMentionActions, onOpenRuntimeModelPanel, togglePanel]);

  const handleAttachmentMenuOpenChange = useCallback((open: boolean) => {
    setIsAttachmentMenuOpen(open);
    if (open) {
      modelMentionActions?.closeAutoComplete();
      closeAllPanels();
    }
  }, [closeAllPanels, modelMentionActions]);

  const handleThinkingMenuWillOpen = useCallback(() => {
    setIsAttachmentMenuOpen(false);
    modelMentionActions?.closeAutoComplete();
    closeAllPanels();
  }, [closeAllPanels, modelMentionActions]);

  const handleAddAttachmentAction = useCallback(() => {
    setIsAttachmentMenuOpen(false);
    fileInputRef.current?.click();
  }, []);

  const handleOpenResourceLibrary = useCallback(() => {
    setIsAttachmentMenuOpen(false);
    if (onOpenResourceLibrary) {
      onOpenResourceLibrary();
      return;
    }
    const status = { handled: false };
    dispatchTypedEvent('chat:open-resource-attach-picker', status);
    if (!status.handled) {
      dispatchTypedEvent(COMMAND_EVENTS.CHAT_TOGGLE_PANEL);
    }
  }, [onOpenResourceLibrary]);

  const handleActivatePdfPageRefSession = useCallback(() => {
    if (sessionId) activatePdfPageRefSession(sessionId);
  }, [sessionId]);

  const handleOpenCameraAction = useCallback(() => {
    setIsAttachmentMenuOpen(false);
    handleCameraClick();
  }, [handleCameraClick]);

  const handleDraftAnswerFirstQuiz = useCallback(() => {
    setIsAttachmentMenuOpen(false);
    const textarea = textareaRef.current;
    if (!textarea) return;
    const draft = buildAnswerFirstQuizDraft(textarea.value);
    onInputChange(draft);
    setComposerCaretPos(draft.length);
  }, [onInputChange]);

  const handleOpenSkillPanelAction = useCallback(() => {
    togglePanel('skill');
  }, [togglePanel]);
  const handleOpenMcpPanelAction = useCallback(() => {
    togglePanel('mcp');
  }, [togglePanel]);
  const handleToggleAdvancedPanel = useCallback(() => {
    togglePanel('advanced');
  }, [togglePanel]);

  const slashAndSend = useComposerSlashAndSend({
    t,
    sessionId,
    inputValue,
    onInputChange,
    composerCaretPos,
    setComposerCaretPos,
    isStreaming,
    queueEnabled,
    queueFull,
    allowSteer,
    canAbort,
    hasSendableAttachments: attPipeline.hasSendableAttachments,
    disabledSend,
    sendBlockCode: sendAvailability.code,
    sendBlockedReason,
    missingApiKey,
    setMissingApiKeyAttention,
    configureApiKeyBtnRef,
    suppressDraftRestore,
    latestPersistedUserText,
    pastedPills,
    setPastedPills,
    pastedPillsRef,
    setLongPasteCandidate: attPipeline.setLongPasteCandidate,
    panelStatesRef,
    onSetPanelState,
    onSend,
    onSteerSend,
    onAbort,
    textareaRef,
    textareaScrollViewportRef: isMobile ? textareaRef : textareaScrollViewportRef,
    ghostRef,
    inputContainerRef,
    setTextareaViewportHeight,
    setInputContainerHeight,
    enableThinking,
    thinkingStateLabel,
    thinkingDepthValue,
    permissionPreset,
    webSearchEnabled,
    ragEnabled,
    knowledgeBaseProactive,
    runtimeModelLabel,
    runtimeCurrentModelId,
    runtimeModelOptions,
    activeSkillIds,
    textbookOpen,
    hasTextbookToggle: Boolean(onTextbookToggle),
    selectedMcpServerCount,
    slashRuntimeStatus,
    onExecuteBuiltinSlashCommand,
    modelMentionShowAutoComplete: modelMentionState?.showAutoComplete,
    togglePanel,
    onToggleThinking,
    hasAdvancedPanel: Boolean(renderAdvancedPanel),
    hasMcpPanel: Boolean(renderMcpPanel),
    hasSkillPanel: Boolean(renderSkillPanel),
    setIsAttachmentMenuOpen,
  });

  const { inputToolSlot: voiceInputToolSlot } = useVoiceInputIntegration({
    targetId: sessionId ? `chat-v2-input:${sessionId}` : 'chat-v2-input',
    textareaRef,
    inputValue,
    onInputChange: commitComposerEdit,
    afterInsert: slashAndSend.adjustTextareaHeight,
    disabled: isStreaming || !!disabledReason,
    t,
  });
  const resolvedInputToolSlot =
    inputToolSlot || voiceInputToolSlot ? (
      <>
        {inputToolSlot}
        {voiceInputToolSlot}
      </>
    ) : null;

  const attachmentPanelMotion = useDeferredOpen(panelStates.attachment);
  const modelPanelMotion = useDeferredOpen(panelStates.model);
  const advancedPanelMotion = useDeferredOpen(panelStates.advanced);
  const mcpPanelMotion = useDeferredOpen(panelStates.mcp);
  const skillPanelMotion = useDeferredOpen(panelStates.skill);

  const hasAnyPanelOpen = COMPOSER_PANEL_KEYS.some((panel) => panelStates[panel]);
  const activeComposerPanel = COMPOSER_PANEL_KEYS.find((panel) => panelStates[panel]) ?? null;

  const composerPanelMotions: Partial<Record<keyof PanelStates, DeferredPanelState>> = {
    attachment: attachmentPanelMotion,
    model: modelPanelMotion,
    advanced: advancedPanelMotion,
    mcp: mcpPanelMotion,
    skill: skillPanelMotion,
  };
  const lastComposerPanelRef = useRef<keyof PanelStates | null>(null);
  if (activeComposerPanel && composerPanelMotions[activeComposerPanel]) {
    lastComposerPanelRef.current = activeComposerPanel;
  }
  const inlineRenderPanel: keyof PanelStates | null = activeComposerPanel && composerPanelMotions[activeComposerPanel]
    ? activeComposerPanel
    : (lastComposerPanelRef.current && composerPanelMotions[lastComposerPanelRef.current]?.shouldRender
        ? lastComposerPanelRef.current
        : null);

  const { registerOwnedOverlay, isOwnedOverlayTarget } = useOverlayCoordinator();
  useEffect(() => {
    if (!hasAnyPanelOpen) return;
    return registerOwnedOverlay({
      ownerId: COMPOSER_OVERLAY_OWNER_ID,
      selector: COMPOSER_OWNED_OVERLAY_SELECTOR,
    });
  }, [hasAnyPanelOpen, registerOwnedOverlay]);

  const isWithinComposerTerritory = useCallback((node: Node | null): boolean => {
    if (!node) return false;
    return !!(
      inputContainerRef.current?.contains(node)
      || panelContainerRef.current?.contains(node)
      || composerPanelOverlayRef.current?.contains(node)
      || isOwnedOverlayTarget(COMPOSER_OVERLAY_OWNER_ID, node)
      || (node instanceof Element && node.closest(COMPOSER_OWNED_OVERLAY_SELECTOR))
    );
  }, [isOwnedOverlayTarget]);

  useEffect(() => {
    if (!isMobile) {
      setComposerEditableFocused(false);
      return;
    }
    const evaluate = () => {
      const active = document.activeElement;
      setComposerEditableFocused(isWithinComposerTerritory(active) && isEditableElement(active));
    };
    evaluate();
    const handleFocusIn = () => evaluate();
    const handleFocusOut = () => {
      requestAnimationFrame(evaluate);
    };
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    return () => {
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, [isMobile, sessionSwitchKey, isWithinComposerTerritory]);

  useEffect(() => {
    if (!hasAnyPanelOpen) return;
    const handleClickOutside = (e: PointerEvent) => {
      if (isWithinComposerTerritory(e.target as Node)) {
        return;
      }
      closeAllPanels();
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      closeAllPanels();
    };
    document.addEventListener('pointerdown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [hasAnyPanelOpen, closeAllPanels, isWithinComposerTerritory]);

  const closeAllPanelsRef = useRef(closeAllPanels);
  closeAllPanelsRef.current = closeAllPanels;
  useEffect(() => {
    if (!isMobile || !hasAnyPanelOpen) return;
    return registerBackHandler(() => {
      if (hasOpenRadixOverlayBesides(null)) return false;
      closeAllPanelsRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isMobile, hasAnyPanelOpen]);

  useEffect(() => {
    if (!hasAnyPanelOpen) return;
    const handleViewSwitched = () => closeAllPanelsRef.current();
    window.addEventListener('app:view-switched', handleViewSwitched);
    return () => window.removeEventListener('app:view-switched', handleViewSwitched);
  }, [hasAnyPanelOpen]);

  useEffect(() => {
    return addTypedEventListener<{ sessionId?: string }>('CHAT_V2_OPEN_ATTACHMENT_PANEL', (detail) => {
      const targetSessionId = detail?.sessionId ?? getSoleComposerSession();
      if (!targetSessionId || targetSessionId !== sessionId) return;
      const anchor = inputContainerRef.current;
      if (!anchor) return;
      const visible = typeof anchor.checkVisibility === 'function'
        ? anchor.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true })
        : getComputedStyle(anchor).visibility !== 'hidden';
      if (!visible) return;
      const isNarrowMobileViewport = isMobile
        || (typeof window !== 'undefined' && window.innerWidth <= 640);
      if (isNarrowMobileViewport) return;
      if (!panelStatesRef.current.attachment) {
        onSetPanelState('attachment', true);
      }
    });
  }, [onSetPanelState, isMobile, sessionId]);

  useEffect(() => {
    if (prevSessionSwitchKeyRef.current !== sessionSwitchKey) {
      prevSessionSwitchKeyRef.current = sessionSwitchKey;
      setIsReady(false);
    }
    let delayTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const cancelIdle = scheduleIdle(() => {
      if (cancelled) return;
      delayTimer = setTimeout(() => {
        if (!cancelled) setIsReady(true);
      }, HEAVY_UI_DELAY_MS);
    });
    return () => {
      cancelled = true;
      cancelIdle();
      if (delayTimer) clearTimeout(delayTimer);
    };
  }, [sessionSwitchKey]);

  useEffect(() => {
    const handleResize = () => {
      const mobile = mobileLayout?.isMobile ?? (window.innerWidth < MOBILE_BREAKPOINT_PX);
      setBottomGapPx(mobile ? MOBILE_DOCK_GAP_PX : DESKTOP_DOCK_GAP_PX);
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [mobileLayout?.isMobile]);

  useEffect(() => {
    if (!isMobile || typeof document === 'undefined') {
      setMobileDockClearance((prev) =>
        prev.revealed || prev.clearancePx !== 0 ? { revealed: false, clearancePx: 0 } : prev,
      );
      return;
    }
    const syncClearance = () => {
      const next = readMobileDockClearanceSnapshot(dropZoneRef.current);
      setMobileDockClearance((prev) =>
        prev.revealed === next.revealed && prev.clearancePx === next.clearancePx ? prev : next,
      );
    };
    syncClearance();
    if (typeof MutationObserver !== 'function') return;
    const observer = new MutationObserver(syncClearance);
    const observed = new Set<HTMLElement>([document.documentElement]);
    const wbDesktop = dropZoneRef.current?.closest<HTMLElement>('[data-wb-desktop]');
    const wbRoot = dropZoneRef.current?.closest<HTMLElement>('[data-wb-workbench-root]');
    if (wbDesktop) observed.add(wbDesktop);
    if (wbRoot) observed.add(wbRoot);
    for (const target of observed) {
      observer.observe(target, {
        attributes: true,
        attributeFilter: ['data-wb-dock-revealed', 'style'],
      });
    }
    return () => observer.disconnect();
  }, [isMobile]);

  useEffect(() => {
    if (!autoFocus || !isMobile) return;
    let disposed = false;
    const focusTextarea = () => {
      if (disposed) return;
      const textarea = textareaRef.current;
      if (!textarea) return;
      try {
        textarea.focus({ preventScroll: true });
      } catch {
        textarea.focus();
      }
      const selectionEnd = textarea.value.length;
      try {
        textarea.setSelectionRange(selectionEnd, selectionEnd);
      } catch {
        // Ignore selection failures during mobile keyboard startup.
      }
    };
    const frame = requestAnimationFrame(focusTextarea);
    const timer = window.setTimeout(focusTextarea, 250);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [autoFocus, isMobile, sessionSwitchKey]);

  useLayoutEffect(() => {
    const focusTextarea = () => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      try {
        textarea.focus({ preventScroll: true });
      } catch {
        textarea.focus();
      }
      const selectionEnd = textarea.value.length;
      try {
        textarea.setSelectionRange(selectionEnd, selectionEnd);
      } catch {
        // Ignore selection failures from restrictive WebViews.
      }
    };
    let cancelPending: (() => void) | undefined;
    const stop = addChatEventListener(CHAT_EVENTS.FOCUS_INPUT, ({ detail }) => {
      if (detail?.sessionId && detail.sessionId !== sessionId) {
        return;
      }
      cancelPending?.();
      const shell = textareaRef.current?.closest<HTMLElement>('[data-wb-window-id]');
      const isActive = () => !shell || shell.dataset.focused === 'true';
      if (detail?.immediate) {
        if (detail.windowId && shell?.dataset.wbWindowId !== detail.windowId) return;
        const input = textareaRef.current;
        if (input && isActive() && !input.closest('[inert], [data-wb-chat-session-window]')
          && document.activeElement !== input) focusTextarea();
        return;
      }
      if (detail?.windowId) {
        // 工作台已等待目标输入框挂载。同步完成选区定位，避免延迟重试抢回焦点。
        if (shell?.dataset.wbWindowId === detail.windowId) focusTextarea();
        return;
      }
      // An inert composer can become available between the zero-delay task and the frame.
      let remaining = 2;
      const retry = () => {
        if (cancelPending !== cancel) return;
        const input = textareaRef.current;
        if (input && isActive() && !input.closest('[inert]') && document.activeElement !== input) focusTextarea();
        if (--remaining === 0 || document.activeElement === input) cancel();
      };
      const frame = requestAnimationFrame(retry);
      const timer = window.setTimeout(retry, 0);
      const cancel = () => {
        if (cancelPending !== cancel) return;
        cancelPending = undefined;
        cancelAnimationFrame(frame);
        window.clearTimeout(timer);
        stopWatching();
      };
      cancelPending = cancel;
      const stopWatching = watchComposerFocus(shell, cancel);
    });
    return () => {
      cancelPending?.();
      stop();
    };
  }, [sessionId]);

  useEffect(() => {
    const el = inputContainerRef.current;
    if (!el) return;
    let observer: ResizeObserver | null = null;
    let isDisposed = false;
    scheduleIdle(() => {
      if (isDisposed || !el) return;
      const initialHeight = el.offsetHeight;
      lastMeasuredHeightRef.current = initialHeight;
      setInputContainerHeight(initialHeight);
      slashAndSend.syncGhostStyles();
      observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        const h = Math.round(entry?.contentRect?.height || el.offsetHeight);
        slashAndSend.syncGhostStyles();
        slashAndSend.adjustTextareaHeight();
        const delta = Math.abs(h - lastMeasuredHeightRef.current);
        if (delta >= HEIGHT_CHANGE_THRESHOLD) {
          lastMeasuredHeightRef.current = h;
          setInputContainerHeight(h);
        }
      });
      observer.observe(el);
    });
    return () => {
      isDisposed = true;
      if (observer) observer.disconnect();
    };
  }, [slashAndSend.syncGhostStyles, slashAndSend.adjustTextareaHeight]);

  const keyboardInsetPx = isMobile && composerEditableFocused ? globalKeyboardInset : 0;
  // Android adjustResize already shortens the layout viewport (zero inset).
  // Overlay keyboards still need the actual obscured height.
  const isMobileKeyboardActive = isMobile && composerEditableFocused && (keyboardShown || keyboardInsetPx > 0);
  const effectiveBottomGapPx = isMobileKeyboardActive ? 4 : bottomGapPx;
  const safeAreaExpr = 'var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px))';
  const effectiveMobileDockClearancePx =
    isMobile && !isMobileKeyboardActive ? mobileDockClearance.clearancePx : 0;
  const mobileDockClearanceExpr =
    effectiveMobileDockClearancePx > 0
      ? `max(${MOBILE_DOCK_CLEARANCE_CSS_EXPR}, ${effectiveMobileDockClearancePx}px)`
      : MOBILE_DOCK_CLEARANCE_CSS_EXPR;
  const bottomGapValue = isMobileKeyboardActive
    ? `${keyboardInsetPx + effectiveBottomGapPx}px`
    : isMobile
      ? `calc(max(${safeAreaExpr}, 8px) + ${effectiveBottomGapPx}px + ${mobileDockClearanceExpr})`
      : `calc(${safeAreaExpr} + ${effectiveBottomGapPx}px)`;
  const measuredInputHeight = inputContainerHeight || INITIAL_PLACEHOLDER_HEIGHT;
  const dockedHeightWithGap = Math.max(
    0,
    Math.round(measuredInputHeight + effectiveBottomGapPx + keyboardInsetPx + effectiveMobileDockClearancePx),
  );
  const dockedHeightVarValue = `${dockedHeightWithGap}px`;

  useEffect(() => {
    setComposerDockHeight(dockedHeightVarValue);
    return () => setComposerDockHeight(null);
  }, [dockedHeightVarValue]);

  const renderSkillPanelMenuVariant = useMemo(() => {
    if (!renderSkillPanel) return undefined;
    return () => renderSkillPanel({
      variant: 'menu',
      onClose: () => setIsAttachmentMenuOpen(false),
    });
  }, [renderSkillPanel]);
  const pluginWorkshopActive = Boolean(activeSkillIds?.includes('dstu-plugin-development'));
  const handleTogglePluginWorkshop = useCallback(() => {
    if (!onToggleSkill) return;
    return onToggleSkill('dstu-plugin-development');
  }, [onToggleSkill]);

  const handlePickFiles = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const renderAttachmentPanelBody = () => (
    <AttachmentPanelBody
      attachments={attachments}
      isMobile={isMobile}
      isMobileEnv={canCapturePhoto}
      pdfStatusMap={attPipeline.pdfStatusMap}
      formatModeList={attPipeline.formatModeList}
      onPickFiles={handlePickFiles}
      onOpenResourceLibrary={handleOpenResourceLibrary}
      onOpenCamera={handleCameraClick}
      onClose={toggleAttachmentPanel}
      onRetryAttachment={attPipeline.handleRetryAttachmentChip}
      onInjectModesChange={attPipeline.handleInjectModesChange}
      onRemoveAttachment={onRemoveAttachment}
      onClearAttachments={onClearAttachments}
    />
  );

  let inlineComposerPanelNode: React.ReactNode = null;
  if (isMobile && inlineRenderPanel) {
    const inlineMotion = composerPanelMotions[inlineRenderPanel];
    if (inlineMotion?.shouldRender) {
      let inlineContent: React.ReactNode = null;
      let inlineHeightMode: 'content' | 'available' = 'content';
      let inlineMaxHeight = 420;
      let inlineAriaLabel = '';
      switch (inlineRenderPanel) {
        case 'attachment':
          inlineContent = renderAttachmentPanelBody();
          inlineMaxHeight = 400;
          inlineAriaLabel = t('analysis:input_bar.attachments.title');
          break;
        case 'model':
          inlineContent = renderModelPanel ? renderModelPanel() : null;
          inlineHeightMode = 'available';
          inlineMaxHeight = 520;
          inlineAriaLabel = runtimeModelTitle;
          break;
        case 'mcp':
          inlineContent = renderMcpPanel ? renderMcpPanel() : null;
          inlineHeightMode = 'available';
          inlineMaxHeight = 460;
          inlineAriaLabel = t('analysis:input_bar.mcp.title');
          break;
        case 'advanced':
          inlineContent = renderAdvancedPanel ? renderAdvancedPanel() : null;
          inlineHeightMode = 'available';
          inlineMaxHeight = 460;
          inlineAriaLabel = t('common:chat_controls');
          break;
        case 'skill':
          inlineContent = renderSkillPanel ? renderSkillPanel() : null;
          inlineHeightMode = 'available';
          inlineMaxHeight = 480;
          inlineAriaLabel = t('skills:title');
          break;
        default:
          break;
      }
      if (inlineContent) {
        inlineComposerPanelNode = (
          <div className="-mx-3 -mt-2.5 overflow-hidden rounded-t-[inherit]">
            <ComposerInlinePanel
              panelKey={inlineRenderPanel}
              motionState={inlineMotion.motionState}
              heightMode={inlineHeightMode}
              maxHeight={inlineMaxHeight}
              ariaLabel={inlineAriaLabel}
              bodyClassName="mb-2.5 border-b border-[color:var(--composer-panel-border)] px-3 pb-3 pt-3"
            >
              {inlineContent}
            </ComposerInlinePanel>
          </div>
        );
      }
    }
  }

  // A second full-height banner can collapse the queue to zero on a short
  // landscape screen. Keep the configuration action in the existing row.
  const inlineQueueSetup = Boolean(queueLength && showFloatingPreemptBar);
  const setupLabel = t('chatV2:inputBar.configureModel');
  const setupAction = missingApiKey && (
    <DsButton
      ref={configureApiKeyBtnRef}
      variant="primary"
      size={inlineQueueSetup ? 'icon' : 'sm'}
      iconOnly={inlineQueueSetup}
      aria-label={setupLabel}
      title={inlineQueueSetup ? setupLabel : undefined}
      data-testid="chat-configure-api-key-btn"
      onClick={handleOpenApiSettingsClick}
      className={inlineQueueSetup
        ? 'shrink-0 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:min-w-[var(--touch-target-size)]'
        : '!h-7 shrink-0 !px-2.5 !text-sm font-medium [@container_(max-width:380px)]:w-full [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]'}
    >
      <Key size={14} aria-hidden="true" className={inlineQueueSetup ? undefined : 'hidden [@container_(max-width:380px)]:inline'} />
      {!inlineQueueSetup && setupLabel}
    </DsButton>
  );

  const referenceChips = (
    <>
      {pendingContextRefs && onRemoveContextRef && onClearContextRefs && (
        <ContextRefChips
          refs={pendingContextRefs}
          attachments={attachments}
          onRemove={onRemoveContextRef}
          onClearAll={onClearContextRefs}
          disabled={isStreaming}
        />
      )}

      {pdfPageRefs && onRemovePdfPageRef && onClearPdfPageRefs && (
        <PageRefChips
          pageRefs={pdfPageRefs}
          onRemove={onRemovePdfPageRef}
          onClearAll={onClearPdfPageRefs}
          disabled={isStreaming}
        />
      )}
    </>
  );

  return (
    <div
      ref={dropZoneRef}
      data-testid="input-bar-v2-root"
      data-keyboard-active={isMobileKeyboardActive ? 'true' : undefined}
      data-mobile-dock-clearance={isMobile ? `${effectiveMobileDockClearancePx}px` : undefined}
      data-mobile-dock-cleared={isMobile && effectiveMobileDockClearancePx > 0 ? 'true' : undefined}
      className={cn(
        'relative isolate z-[100] w-full flex-shrink-0 [container-type:inline-size] transition-[padding,background-color] duration-300 ease-out unified-input-docked',
        isMobile && 'mobile-composer',
        isMobileKeyboardActive ? 'px-2.5 pt-1' : cn('px-4 md:px-8 md:pb-4', isMobile && 'pt-2.5'),
        className
      )}
      style={{
        paddingBottom: isMobile ? bottomGapValue : '8px',
        paddingLeft: isMobile
          ? `calc(${isMobileKeyboardActive ? '0.625rem' : '1rem'} + var(--mobile-safe-area-left, 0px))`
          : undefined,
        paddingRight: isMobile
          ? `calc(${isMobileKeyboardActive ? '0.625rem' : '1rem'} + var(--mobile-safe-area-right, 0px))`
          : undefined,
        ['--unified-input-docked-height' as any]: dockedHeightVarValue,
        ['--unified-input-bottom-gap' as any]: bottomGapValue,
        ['--unified-input-keyboard-inset' as any]: `${keyboardInsetPx}px`,
        ['--chat-mobile-dock-clearance' as any]: isMobile ? `${effectiveMobileDockClearancePx}px` : '0px',
      }}
      {...attPipeline.dropZoneProps}
    >
      <ThreadContentShell>
        <div
          ref={inputContainerRef}
          data-composer-panel-anchor
          onPointerDownCapture={handleActivatePdfPageRefSession}
          onFocusCapture={handleActivatePdfPageRefSession}
          className={cn(
            'relative z-[200] border transition-[background-color,border-color,box-shadow,padding] duration-150 ease-out',
            isMobile
              ? cn(
                  'border-[color:var(--composer-panel-border)] bg-[color:var(--surface-root)] shadow-[0_10px_24px_hsl(var(--shadow-base)/0.05)] focus-within:shadow-[0_14px_28px_hsl(var(--shadow-base)/0.07)]',
                  isMobileKeyboardActive ? 'rounded-[18px] px-2.5 py-1.5' : 'rounded-[22px] px-3 py-2.5'
                )
              : 'rounded-[var(--radius-shell-toolbar)] border-[color:var(--input-shell-border)] bg-[color:var(--unified-input-shell-surface,var(--shell-inspector-panel))] px-3.5 py-3 [@media(max-height:500px)]:py-1.5 shadow-[var(--shadow-shell-soft)] focus-within:shadow-[var(--shadow-shell-panel)]'
          )}
        >
        {isReady && attPipeline.isDragging && (
          <div data-wb-blur-surface className="absolute inset-0 z-[300] flex items-center justify-center rounded-[inherit] border-2 border-dashed border-primary bg-primary/10 backdrop-blur-sm pointer-events-none">
            <div className="flex flex-col items-center gap-2 text-primary">
              <UploadSimple size={32} weight="bold" />
              <span className="text-sm font-medium">
                {t('analysis:input_bar.attachments.drop_hint')}
              </span>
            </div>
          </div>
        )}
        {sessionId && desktopModelId !== undefined && supportsDesktopControl() && (
          <DesktopPanel key={sessionId + '/' + (desktopModelId ?? '')} sessionId={sessionId}
            modelId={desktopModelId ?? null}
            modelLabel={[runtimeModelProviderLabel, runtimeModelLabel || desktopModelId].filter(Boolean).join(' · ')} />
        )}
        {inlineComposerPanelNode}

        {composerInlinePanel && (
          <div className="mb-2 w-full" data-slot="composer-inline-panel">
            {composerInlinePanel}
          </div>
        )}

        {slashOverlayCard && (
          <div className="w-full">
            {slashOverlayCard}
          </div>
        )}

        {pendingApprovalRequest && (
          <React.Suspense fallback={null}>
            <LazyBlockingInteractionBar
              interaction={pendingApprovalRequest}
              sessionId={sessionId || ''}
              restoreFocusRef={textareaRef}
            />
          </React.Suspense>
        )}
        {/* Keep the native selection and scroll position on the same draft while
            approval temporarily replaces the editor. Hidden controls cannot tab. */}
        <div className={pendingApprovalRequest ? 'hidden' : 'contents'}>
        <div className="mb-2 relative" data-slot="composer-body">
          {(slashAndSend.skillSlash.open || slashAndSend.slashPopoverEverOpenedRef.current) && (
            <React.Suspense fallback={null}>
              <LazySkillSlashPopover
                open={slashAndSend.skillSlash.open}
                query={slashAndSend.skillSlash.query}
                activeParentCommand={slashAndSend.skillSlash.activeParentCommand}
                suggestions={slashAndSend.skillSlash.suggestions}
                selectedIndex={slashAndSend.skillSlash.selectedIndex}
                onSelect={(index) => {
                  if (slashAndSend.applySkillSlashSelection(index, 'click')) recordComposerEdit(sessionId);
                }}
                onSelectedIndexChange={slashAndSend.skillSlash.setSelectedIndex}
                onStepOutSubpicker={() => {
                  if (slashAndSend.skillSlash.activeParentCommand) recordComposerEdit(sessionId);
                  slashAndSend.handleStepOutSlashSubpicker();
                }}
              />
            </React.Suspense>
          )}

          {modelMentionState && modelMentionActions && (modelMentionState.showAutoComplete || slashAndSend.modelMentionEverOpenedRef.current) && (
            <React.Suspense fallback={null}>
              <LazyModelMentionPopover
                open={modelMentionState.showAutoComplete}
                suggestions={modelMentionState.suggestions}
                selectedIndex={modelMentionState.selectedIndex}
                query={modelMentionState.query}
                onSelect={(model) => {
                  const result = modelMentionActions.selectSuggestion(model);
                  commitComposerEdit(result.value);
                  setComposerCaretPos(result.caret);
                  const textarea = textareaRef.current;
                  if (textarea) {
                    textarea.focus();
                    requestAnimationFrame(() => {
                      textarea.setSelectionRange(result.caret, result.caret);
                      modelMentionActions.updateCursorPosition(result.caret);
                    });
                  }
                }}
                onSelectedIndexChange={modelMentionActions.setSelectedIndex}
                onClose={modelMentionActions.closeAutoComplete}
                anchorRef={textareaRef as React.RefObject<HTMLElement>}
              />
            </React.Suspense>
          )}

          {missingApiKey ? !inlineQueueSetup && (
            <div
              data-testid="chat-missing-api-key-banner"
              data-slot="model-setup-notice"
              data-attention={missingApiKeyAttention ? 'true' : 'false'}
              role="status"
              aria-live="polite"
              className={cn(
                'mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-shell-control)] border px-3 py-2 text-sm transition-colors',
                missingApiKeyAttention
                  ? 'border-warning/60 bg-warning/[0.12] text-foreground'
                  : 'border-warning/35 bg-warning/[0.07] text-foreground/90',
              )}
            >
              <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2 [@container_(max-width:380px)]:hidden">
                <Key
                  size={14}
                  weight="duotone"
                  className="shrink-0 text-warning"
                  aria-hidden="true"
                />
                <span className="min-w-0 leading-snug">
                  {t('chatV2:inputBar.connectModelHint')}
                </span>
              </div>
              {setupAction}
            </div>
          ) : attPipeline.longPasteCandidate ? (
            <div
              data-testid="long-paste-suggestion"
              className="mb-1.5 flex items-center gap-2 rounded-[var(--radius-shell-control)] border border-[color:var(--input-shell-border)] bg-[color:var(--composer-panel-muted-surface,var(--muted))] px-2.5 py-1 text-xs text-muted-foreground"
            >
              <span className="min-w-0 truncate">
                {t('chatV2:inputBar.longPaste.notice', { chars: attPipeline.longPasteCandidate.text.length })}
              </span>
              <DsButton
                variant="ghost"
                size="sm"
                className="!h-6 shrink-0 !px-2 !text-xs text-primary [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                onClick={attPipeline.convertLongPasteToAttachment}
              >
                {t('chatV2:inputBar.longPaste.convert')}
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                className="!h-6 shrink-0 !px-2 !text-xs [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                onClick={() => attPipeline.setLongPasteCandidate(null)}
              >
                {t('chatV2:inputBar.longPaste.dismiss')}
              </DsButton>
            </div>
          ) : attPipeline.mediaHintKind && !attPipeline.mediaHintDismissed ? (
            <div
              data-testid="media-attachment-hint"
              className="mb-1.5 flex items-center gap-2 rounded-[var(--radius-shell-control)] border border-[color:var(--input-shell-border)] bg-[color:var(--composer-panel-muted-surface,var(--muted))] px-2.5 py-1 text-xs text-muted-foreground"
            >
              <span className="min-w-0 truncate">
                {attPipeline.mediaHintKind === 'audio'
                  ? t('chatV2:inputBar.mediaHint.audio')
                  : t('chatV2:inputBar.mediaHint.video')}
              </span>
              <DsButton
                variant="ghost"
                size="sm"
                className="!h-6 shrink-0 !px-2 !text-xs [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                onClick={() => attPipeline.setMediaHintDismissed(true)}
              >
                {t('chatV2:inputBar.mediaHint.dismiss')}
              </DsButton>
            </div>
          ) : !isMobile && attPipeline.flashcardHintKind && !attPipeline.flashcardHintDismissed ? (
            <div
              data-testid="flashcard-hint"
              className="mb-1.5 flex items-center gap-2 rounded-[var(--radius-shell-control)] border border-[color:var(--input-shell-border)] bg-[color:var(--composer-panel-muted-surface,var(--muted))] px-2.5 py-1 text-xs text-muted-foreground max-sm:hidden"
            >
              <span className="min-w-0 truncate">
                {attPipeline.flashcardHintKind === 'apkg'
                  ? t('chatV2:inputBar.flashcardHint.apkg')
                  : t('chatV2:inputBar.flashcardHint.document')}
              </span>
              <DsButton
                variant="ghost"
                size="sm"
                className="!h-6 shrink-0 !px-2 !text-xs [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                onClick={() => attPipeline.setFlashcardHintDismissed(true)}
              >
                {t('chatV2:inputBar.flashcardHint.dismiss')}
              </DsButton>
            </div>
          ) : attPipeline.hasMindmapAttachment && !attPipeline.mindmapHintDismissed ? (
            <div
              data-testid="mindmap-hint"
              className="mb-1.5 flex items-center gap-2 rounded-[var(--radius-shell-control)] border border-[color:var(--input-shell-border)] bg-[color:var(--composer-panel-muted-surface,var(--muted))] px-2.5 py-1 text-xs text-muted-foreground"
            >
              <span className="min-w-0 truncate">
                {t('chatV2:inputBar.mindmapHint.notice')}
              </span>
              <DsButton
                variant="ghost"
                size="sm"
                className="!h-6 shrink-0 !px-2 !text-xs [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                onClick={() => attPipeline.setMindmapHintDismissed(true)}
              >
                {t('chatV2:inputBar.mindmapHint.dismiss')}
              </DsButton>
            </div>
          ) : null}

          {!showFloatingPreemptBar && collapsedQueueControl}
          {showFloatingPreemptBar && (
            <div
              data-testid="floating-preempt-bar"
              className="mb-2 flex flex-wrap items-center justify-between gap-1 text-xs"
            >
              {inlineQueueSetup && setupAction}
              {collapsedQueueControl || <span className={cn(
                'text-muted-foreground',
                !queueLength && '[@container(max-width:24rem)]:sr-only [@media(max-height:500px)]:sr-only',
              )}>
                {queueLength
                  ? t('chatV2:queue.waiting', { count: queueLength })
                  : t('chatV2:queue.inProgress')}
              </span>}
              <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                {canShowQueueButton && (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    data-testid="floating-queue-btn"
                    disabled={queueFull}
                    onClick={slashAndSend.handleFloatingQueueSend}
                    className="!h-6 border border-border/35 bg-muted/60 !px-2.5 !text-xs font-medium text-foreground hover:bg-muted [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                  >
                    {t('chatV2:queue.add')}
                  </DsButton>
                )}
                {canShowSteerButton && (
                  <DsButton
                    variant="primary"
                    size="sm"
                    data-testid="floating-steer-btn"
                    onClick={() => void slashAndSend.handleFloatingSteerSend()}
                    className="!h-6 !px-2.5 !text-xs font-medium [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
                  >
                    {t('chatV2:queue.interrupt')}
                  </DsButton>
                )}
              </div>
            </div>
          )}

          {/* 单槽位上下文芯片栏（统一 h-7 rounded-lg text-xs） */}
          <div
            data-testid="composer-context-chips-slot"
            className="mb-2 flex max-h-[min(12rem,24dvh)] flex-wrap items-center gap-1.5 overflow-y-auto overscroll-contain empty:mb-0 empty:hidden"
          >
            {modelMentionState && modelMentionActions && (
              <ModelMentionChips
                models={modelMentionState.selectedModels}
                onRemove={modelMentionActions.removeSelectedModel}
                disabled={isStreaming}
              />
            )}

            {activeSkillIds && activeSkillIds.length > 0 && (onDeactivateSkill || onToggleSkill) && (
              <BoundSkillChipsBar
                skillIds={activeSkillIds}
                onUnbindSkill={onDeactivateSkill ?? onToggleSkill!}
                onClearAll={onClearAllSkills}
                onOpenSelector={renderSkillPanel ? handleOpenSkillPanelAction : undefined}
                disabled={isStreaming}
                className="contents"
              />
            )}

            {(studyScope || attachments.length > 0 || pdfPageRefs?.pages.length || pendingContextRefs?.some(
              ref => !ref.autoLoaded && ref.typeId !== 'skill' && ref.typeId !== 'skill_instruction'
            )) && (
              <div className="flex w-full min-w-0 items-center gap-1.5" data-testid="composer-material-row">
                <div
                  data-testid="composer-material-scroll"
                  className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto overflow-y-hidden overscroll-x-contain py-0.5 [container-type:inline-size]"
                >
                  {referenceChips}
                  <AttachmentPreviewChips
                    attachments={attachments}
                    onRemove={onRemoveAttachment}
                    onRetry={attPipeline.handleRetryAttachmentChip}
                    onInjectModesChange={attPipeline.handleInjectModesChange}
                    isMobile={isMobile}
                    onToggleDetails={toggleAttachmentPanel}
                    disabled={isStreaming}
                  />
                </div>
                {studyScope && (
                  <StudyScopeChip {...studyScope}
                    onRemoveAttachment={isStreaming ? undefined : onRemoveAttachment}
                    onInjectModesChange={isStreaming ? undefined : attPipeline.handleInjectModesChange}
                  />
                )}
              </div>
            )}

            {pastedPills.length > 0 && (
              <div
                data-testid="large-paste-pills-bar"
                className="contents"
              >
                {pastedPills.map((pill, index) => {
                  const preview = pill.content.trimStart().slice(0, 48).split(/\r?\n/)[0];
                  const pillSummary = t('chatV2:inputBar.pastedSnippetSummary', {
                    charCount: pill.charCount,
                    lineCount: pill.lineCount,
                    defaultValue: pill.summaryLabel,
                  });
                  return (
                  <div
                    key={pill.id}
                    data-testid={`large-paste-pill-${pill.id}`}
                    className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border/40 bg-muted/70 px-2.5 text-xs text-foreground [@media(pointer:coarse)]:h-11"
                  >
                    <span className="min-w-0 truncate tabular-nums" title={pillSummary}>
                      {index + 1}. {preview} · {pillSummary}
                    </span>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      data-testid={`large-paste-pill-expand-${pill.id}`}
                      onClick={() => attPipeline.handleExpandPastedPill(pill.id)}
                      className={cn(
                        '!h-5 shrink-0 !px-1.5 !text-xs font-medium text-primary',
                        coarseHitClassFor24,
                      )}
                    >
                      {t('chatV2:inputBar.pastedSnippetExpand')}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      data-testid={`large-paste-pill-remove-${pill.id}`}
                      aria-label={t('chatV2:inputBar.pastedSnippetRemove', { summary: preview + ' · ' + pillSummary })}
                      onClick={() => attPipeline.handleRemovePastedPill(pill.id)}
                      className={cn(
                        '!h-5 !w-5 shrink-0 !px-0 !text-xs text-muted-foreground hover:text-foreground',
                        coarseHitClassFor24,
                      )}
                    >
                      ×
                    </DsButton>
                  </div>
                  );
                })}
              </div>
            )}
          </div>

          <ComposerTextarea
            compositionRef={compositionRef}
            sessionId={sessionId}
            textareaRef={textareaRef}
            ghostRef={ghostRef}
            viewportRef={textareaScrollViewportRef}
            inputValue={inputValue}
            placeholder={placeholder || t('analysis:input_bar.placeholder')}
            isMobile={isMobile}
            isStreaming={isStreaming}
            queueEnabled={queueEnabled}
            showStop={showStop}
            sendShortcut={sendShortcut}
            textareaViewportHeight={textareaViewportHeight}
            onInputChange={onInputChange}
            onCaretPosChange={setComposerCaretPos}
            adjustTextareaHeight={slashAndSend.adjustTextareaHeight}
            scrollCaretIntoView={slashAndSend.scrollCaretIntoView}
            onSend={slashAndSend.handleSend}
            onStop={slashAndSend.handleStop}
            onFocusChange={setComposerTextareaFocused}
            onPaste={attPipeline.handleTextareaPaste}
            skillSlash={slashAndSend.skillSlash}
            applySkillSlashSelection={slashAndSend.applySkillSlashSelection}
            modelMentionState={modelMentionState}
            modelMentionActions={modelMentionActions}
          />
        </div>

        {!resumeQueue && disabledSend && sendBlockedInlineHint && (
          <div
            data-testid="send-blocked-inline-hint"
            role="status"
            className="mb-1.5 flex items-center gap-1.5 text-2xs text-muted-foreground"
          >
            <Info size={12} weight="bold" className="shrink-0 text-info" />
            <span className="min-w-0 truncate">{sendBlockedInlineHint}</span>
          </div>
        )}

        <ComposerToolbar
          isMobile={isMobile}
          isMobileEnv={canCapturePhoto}
          isStreaming={isStreaming}
          sessionId={sessionId}
          isPlusMenuOpen={isAttachmentMenuOpen}
          onPlusMenuOpenChange={handleAttachmentMenuOpenChange}
          attachmentCount={attachmentCount}
          onAddAttachment={handleAddAttachmentAction}
          onOpenResourceLibrary={handleOpenResourceLibrary}
          onOpenCamera={handleOpenCameraAction}
          onDraftAnswerFirstQuiz={onExecuteBuiltinSlashCommand ? handleDraftAnswerFirstQuiz : undefined}
          onOpenSkillPanel={renderSkillPanel ? handleOpenSkillPanelAction : undefined}
          onCompactContext={onCompactContext}
          isCompactingContext={isCompactingContext}
          compactContextStatus={compactContextStatus}
          permissionPreset={permissionPreset}
          onPermissionPresetChange={onPermissionPresetChange}
          knowledgeBaseProactive={knowledgeBaseProactive}
          onKnowledgeBaseProactiveChange={onKnowledgeBaseProactiveChange}
          ragEnabled={ragEnabled}
          onRagEnabledChange={onRagEnabledChange}
          webSearchEnabled={webSearchEnabled}
          onWebSearchEnabledChange={onWebSearchEnabledChange}
          renderSkillPanelMenuVariant={renderSkillPanelMenuVariant}
          activeSkillCount={activeSkillIds?.length ?? 0}
          hasLoadedSkills={!!hasLoadedSkills}
          renderMcpPanel={renderMcpPanel}
          onOpenMcpPanel={renderMcpPanel ? handleOpenMcpPanelAction : undefined}
          selectedMcpServerCount={selectedMcpServerCount}
          renderAdvancedPanel={renderAdvancedPanel}
          advancedPanelRequested={Boolean(panelStates?.advanced)}
          onConsumeAdvancedPanelRequest={() => onSetPanelState('advanced', false)}
          onOpenAdvancedPanel={renderAdvancedPanel ? handleToggleAdvancedPanel : undefined}
          pluginWorkshopActive={pluginWorkshopActive}
          onTogglePluginWorkshop={onToggleSkill ? handleTogglePluginWorkshop : undefined}
          browserTabs={browserTabs}
          onAttachBrowserTab={onAttachBrowserTab}
          onAttachAllBrowserTabs={onAttachAllBrowserTabs}
          onRefreshBrowserTabs={onRefreshBrowserTabs}
          leftAccessory={leftAccessory}
          extraButtonsRight={extraButtonsRight}
          inputToolSlot={resolvedInputToolSlot}
          sendShortcut={sendShortcut}
          isComposerEmpty={isComposerEmpty}
          composerTextareaFocused={composerTextareaFocused}
          contextWindowUsage={contextWindowUsage}
          sessionUsage={sessionUsage}
          getCompactionInfo={getCompactionInfo}
          runtimeModelTriggerRef={runtimeModelTriggerRef}
          onToggleThinking={onToggleThinking}
          enableThinking={enableThinking}
          thinkingUnsupported={thinkingUnsupported}
          thinkingCanDisable={thinkingCanDisable}
          thinkingStateLabel={thinkingStateLabel}
          thinkingDepthOptions={thinkingDepthOptions}
          thinkingDepthValue={thinkingDepthValue}
          onSetThinkingDepth={onSetThinkingDepth}
          runtimeModelLabel={runtimeModelLabel}
          runtimeModelProviderLabel={runtimeModelProviderLabel}
          runtimeModelIconId={runtimeModelIconId}
          runtimeCurrentModelId={runtimeCurrentModelId}
          runtimeModelUnavailable={Boolean(missingApiKey)}
          runtimeModelOptions={runtimeModelOptions}
          onSelectRuntimeModel={onSelectRuntimeModel}
          runtimeModelMultiSelect={runtimeModelMultiSelect}
          hasModelPanel={!!renderModelPanel}
          onOpenRuntimeModelPanel={handleOpenRuntimeModelPanel}
          onThinkingMenuWillOpen={handleThinkingMenuWillOpen}
          hasProcessingMedia={attPipeline.hasProcessingMedia}
          processingIndicatorLabel={attPipeline.processingIndicatorLabel}
          showStop={showStop}
          canAbort={canAbort}
          onStop={slashAndSend.handleStop}
          onSend={slashAndSend.handleSend}
          onResumeQueue={resumeQueue}
          disabledSend={disabledSend}
          sendBlockedReason={sendBlockedReason}
        />
        </div>
      </div>
      </ThreadContentShell>

      <div ref={panelContainerRef} onMouseDown={(e) => e.stopPropagation()}>
        {!isMobile && activeComposerPanel === 'attachment' && attachmentPanelMotion.shouldRender && (
          <ComposerPanelOverlay
            panelKey="attachment"
            anchorRef={inputContainerRef}
            overlayRef={composerPanelOverlayRef}
            motionState={attachmentPanelMotion.motionState}
            maxHeight={400}
            className="overflow-hidden"
          >
            {renderAttachmentPanelBody()}
          </ComposerPanelOverlay>
        )}

        <input ref={fileInputRef} type="file" multiple accept={attPipeline.fileAccept} onChange={attPipeline.handleFileSelect} className="hidden" />
        <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" onChange={attPipeline.handleCameraChange} className="hidden" />

        {!isMobile && renderModelPanel && (
          activeComposerPanel === 'model' && modelPanelMotion.shouldRender && (
            <ComposerPanelOverlay
              panelKey="model"
              anchorRef={runtimeModelTriggerRef}
              overlayRef={composerPanelOverlayRef}
              motionState={modelPanelMotion.motionState}
              maxHeight={500}
              preferredWidth={560}
              widthMode="wide"
              gap={8}
              heightMode="content"
              className={cn(
                '!border-[color:var(--menu-shell-border)] !bg-[color:var(--menu-shell-surface)] !text-[color:var(--menu-shell-foreground)]',
                '!rounded-[var(--menu-shell-radius)] !p-[var(--menu-shell-padding)] !shadow-[var(--menu-shell-shadow)]'
              )}
            >
              {renderModelPanel()}
            </ComposerPanelOverlay>
          )
        )}

        {!isMobile && renderMcpPanel && (
          activeComposerPanel === 'mcp' && mcpPanelMotion.shouldRender && (
            <ComposerPanelOverlay
              panelKey="mcp"
              anchorRef={inputContainerRef}
              overlayRef={composerPanelOverlayRef}
              motionState={mcpPanelMotion.motionState}
              maxHeight={520}
              widthMode="anchor"
              heightMode="available"
            >
              {renderMcpPanel()}
            </ComposerPanelOverlay>
          )
        )}

        {!isMobile && renderAdvancedPanel && (
          activeComposerPanel === 'advanced' && advancedPanelMotion.shouldRender && (
            <ComposerPanelOverlay
              panelKey="advanced"
              anchorRef={inputContainerRef}
              overlayRef={composerPanelOverlayRef}
              motionState={advancedPanelMotion.motionState}
              maxHeight={520}
              widthMode="anchor"
            >
              {renderAdvancedPanel()}
            </ComposerPanelOverlay>
          )
        )}

        {!isMobile && renderSkillPanel && (
          activeComposerPanel === 'skill' && skillPanelMotion.shouldRender && (
            <ComposerPanelOverlay
              panelKey="skill"
              anchorRef={inputContainerRef}
              overlayRef={composerPanelOverlayRef}
              motionState={skillPanelMotion.motionState}
              maxHeight={580}
              widthMode="anchor"
              heightMode="available"
            >
              {renderSkillPanel()}
            </ComposerPanelOverlay>
          )
        )}
      </div>
    </div>
  );
};

export const InputBarUI = React.memo(InputBarUIInner);
InputBarUI.displayName = 'InputBarUI';

export default InputBarUI;
