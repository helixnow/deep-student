import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useOptionalSlot, useOptionalUiKernel } from '@/ui-kernel/react';
import { runSlotCallback } from '@/ui-kernel/outlet';
import type { ChatComposerCommandContext } from '@/ui-kernel/contracts/surfaces';
import type { PanelStates } from '../../core/types/common';
import type { PermissionPreset } from '../../core/types/store';
import {
  isZeroModelSlashSubmission,
  parseSubmittedBuiltinSlashCommand,
} from '../../commands/slashCommandProtocol';
import {
  matchSubmittedPluginSlashCommand,
  useSkillSlashCommands,
  type BuiltinSlashActionPayload,
  type SlashApplyTrigger,
  type SlashCommandRuntimeStatus,
} from './SkillSlashPopover';
import type { InputBarUIProps } from './types';
import type { SendBlockCode } from './sendAvailability';
import { INPUT_BAR_CONFIG } from './inputBarConfig';
import {
  clearComposerDraft,
  readComposerDraft,
  readPastedContents,
  writeComposerDraft,
  writePastedContents,
} from '@/shared/chat/composerDraftStorage';
import {
  createPastedTextPill,
  expandInputWithPills,
  globalSessionDraftLru,
  type PastedTextPill,
} from './composerDraftAndPaste';

interface UseComposerSlashAndSendOptions {
  t: TFunction;
  isZh: boolean;
  sessionId?: string;
  inputValue: string;
  onInputChange: (value: string) => void;
  composerCaretPos: number;
  setComposerCaretPos: (pos: number) => void;
  isStreaming: boolean;
  queueEnabled: boolean;
  queueFull: boolean;
  allowSteer: boolean;
  canAbort: boolean;
  hasSendableAttachments: boolean;
  disabledSend: boolean;
  sendBlockCode: SendBlockCode | null;
  sendBlockedReason?: string;
  missingApiKey: boolean;
  setMissingApiKeyAttention: (value: boolean) => void;
  configureApiKeyBtnRef: React.RefObject<HTMLButtonElement | null>;
  suppressDraftRestore: boolean;
  latestPersistedUserText: string | null;
  pastedPills: PastedTextPill[];
  setPastedPills: React.Dispatch<React.SetStateAction<PastedTextPill[]>>;
  pastedPillsRef: React.MutableRefObject<PastedTextPill[]>;
  setLongPasteCandidate: (value: { text: string } | null) => void;
  panelStatesRef: React.MutableRefObject<PanelStates>;
  onSetPanelState: (panel: keyof PanelStates, open: boolean) => void;
  onSend: () => void | Promise<void>;
  onSteerSend?: () => void | Promise<void>;
  onAbort: () => void | Promise<void>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  textareaScrollViewportRef: React.RefObject<HTMLElement | null>;
  ghostRef: React.RefObject<HTMLDivElement | null>;
  inputContainerRef: React.RefObject<HTMLDivElement | null>;
  setTextareaViewportHeight: (height: number) => void;
  setInputContainerHeight: (height: number) => void;
  enableThinking?: boolean;
  thinkingStateLabel?: string;
  thinkingDepthValue?: string;
  permissionPreset?: PermissionPreset;
  webSearchEnabled?: boolean;
  ragEnabled?: boolean;
  knowledgeBaseProactive?: boolean;
  runtimeModelLabel?: string;
  runtimeCurrentModelId?: string;
  runtimeModelOptions?: InputBarUIProps['runtimeModelOptions'];
  activeSkillIds?: string[];
  textbookOpen?: boolean;
  hasTextbookToggle: boolean;
  selectedMcpServerCount: number;
  slashRuntimeStatus?: Partial<SlashCommandRuntimeStatus>;
  onExecuteBuiltinSlashCommand?: (action: BuiltinSlashActionPayload) => void | Promise<void>;
  modelMentionShowAutoComplete?: boolean;
  togglePanel: (panel: keyof PanelStates) => void;
  onToggleThinking?: () => void;
  hasAdvancedPanel: boolean;
  hasMcpPanel: boolean;
  hasSkillPanel: boolean;
  setIsAttachmentMenuOpen: (open: boolean) => void;
}

export function useComposerSlashAndSend({
  t,
  isZh,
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
  hasSendableAttachments,
  disabledSend,
  sendBlockCode,
  sendBlockedReason,
  missingApiKey,
  setMissingApiKeyAttention,
  configureApiKeyBtnRef,
  suppressDraftRestore,
  latestPersistedUserText,
  pastedPills,
  setPastedPills,
  pastedPillsRef,
  setLongPasteCandidate,
  panelStatesRef,
  onSetPanelState,
  onSend,
  onSteerSend,
  onAbort,
  textareaRef,
  textareaScrollViewportRef,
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
  hasTextbookToggle,
  selectedMcpServerCount,
  slashRuntimeStatus,
  onExecuteBuiltinSlashCommand,
  modelMentionShowAutoComplete,
  togglePanel,
  onToggleThinking,
  hasAdvancedPanel,
  hasMcpPanel,
  hasSkillPanel,
  setIsAttachmentMenuOpen,
}: UseComposerSlashAndSendOptions) {
  const inputValueRef = useRef(inputValue);
  inputValueRef.current = inputValue;
  const lastSavedPills = useRef<PastedTextPill[] | null>(null);
  const prevDraftSessionIdRef = useRef<string | undefined>(undefined);
  const pendingRestoredTextRef = useRef<{ sessionId: string; text: string } | null>(null);
  const suppressSentSnapshotRef = useRef<{
    sessionId: string;
    raw: string;
    expanded: string;
  } | null>(null);

  useEffect(() => {
    if (suppressDraftRestore) {
      return;
    }

    if (prevDraftSessionIdRef.current !== sessionId) {
      prevDraftSessionIdRef.current = sessionId;
      lastSavedPills.current = null;
      pendingRestoredTextRef.current = null;
      suppressSentSnapshotRef.current = null;

      if (!sessionId) {
        if (pastedPillsRef.current.length > 0) {
          pastedPillsRef.current = [];
          setPastedPills([]);
        }
        return;
      }

      let draft = globalSessionDraftLru.getDraft(sessionId);
      if (!draft) {
        const contents = readPastedContents(sessionId);
        if (contents.length) {
          draft = globalSessionDraftLru.saveDraft(sessionId, {
            text: inputValue || readComposerDraft(sessionId) || '',
            attachments: [],
            pastedPills: contents.map(createPastedTextPill),
          });
        }
      }
      const isCurrentInputEmpty = inputValue.trim().length === 0;
      if (draft) {
        const isStaleSentDraft = Boolean(
          !draft.pastedPills.length && draft.text &&
          latestPersistedUserText &&
          draft.text.trim() === latestPersistedUserText
        );
        if (isStaleSentDraft) {
          globalSessionDraftLru.deleteDraft(sessionId);
          clearComposerDraft(sessionId);
          if (pastedPillsRef.current.length > 0) {
            pastedPillsRef.current = [];
            setPastedPills([]);
          }
          return;
        }
        const restoredPills = draft.pastedPills ?? [];
        lastSavedPills.current = restoredPills;
        pastedPillsRef.current = restoredPills;
        setPastedPills(restoredPills);
        if (draft.text && isCurrentInputEmpty && inputValue === '' && !isStreaming) {
          pendingRestoredTextRef.current = { sessionId, text: draft.text };
          onInputChange(draft.text);
        } else if (!isCurrentInputEmpty && inputValue !== draft.text) {
          globalSessionDraftLru.saveDraft(sessionId, {
            text: inputValue,
            attachments: [],
            pastedPills: restoredPills,
          });
        }
      } else {
        if (pastedPillsRef.current.length > 0) {
          pastedPillsRef.current = [];
          setPastedPills([]);
        }
        if (!isCurrentInputEmpty) {
          globalSessionDraftLru.saveDraft(sessionId, {
            text: inputValue,
            attachments: [],
            pastedPills: [],
          });
        }
      }
      return;
    }

    if (!sessionId) return;

    // 预检期间新粘贴的材料不属于已提交正文。移交清空正文时补回这些材料。
    if (lastSavedPills.current !== pastedPills || (inputValue === '' && pastedPills.length > 0)) {
      lastSavedPills.current = pastedPills;
      if (!writePastedContents(sessionId, pastedPills.map((pill) => pill.content)) && pastedPills.length) {
        showGlobalNotification('warning', isZh
          ? '无法保存粘贴的材料，请在刷新前复制备份。'
          : 'Could not save pasted material. Copy it before reloading.');
      }
    }

    if (
      suppressSentSnapshotRef.current &&
      suppressSentSnapshotRef.current.sessionId === sessionId
    ) {
      const { raw, expanded } = suppressSentSnapshotRef.current;
      if (
        (inputValue === raw || inputValue === expanded || inputValue === '') &&
        pastedPills.length === 0
      ) {
        if (inputValue === '') {
          suppressSentSnapshotRef.current = null;
          globalSessionDraftLru.deleteDraft(sessionId);
        }
        return;
      }
      suppressSentSnapshotRef.current = null;
    }

    if (
      pendingRestoredTextRef.current &&
      pendingRestoredTextRef.current.sessionId === sessionId
    ) {
      if (inputValue !== '') {
        pendingRestoredTextRef.current = null;
      } else {
        globalSessionDraftLru.saveDraft(sessionId, {
          text: pendingRestoredTextRef.current.text,
          attachments: [],
          pastedPills,
        });
        return;
      }
    }

    globalSessionDraftLru.saveDraft(sessionId, {
      text: inputValue,
      attachments: [],
      pastedPills,
    });
  }, [sessionId, inputValue, pastedPills, pastedPillsRef, setPastedPills, onInputChange, isStreaming, suppressDraftRestore, latestPersistedUserText, isZh]);

  const effectiveSlashRuntimeStatus = useMemo<SlashCommandRuntimeStatus>(() => ({
    enableThinking,
    thinkingStateLabel,
    thinkingDepthValue,
    permissionPreset,
    permissionLabel: permissionPreset
      ? t(`chatV2:authority.permissionPreset.modes.${permissionPreset}`)
      : undefined,
    webSearchEnabled,
    ragEnabled,
    knowledgeBaseProactive,
    runtimeModelLabel,
    runtimeCurrentModelId,
    runtimeModelOptions,
    pluginWorkshopActive: Boolean(activeSkillIds?.includes('dstu-plugin-development')),
    textbookOpen,
    hasTextbookToggle,
    selectedMcpServerCount,
    activeSkillCount: activeSkillIds?.length ?? 0,
    ...slashRuntimeStatus,
  }), [
    enableThinking,
    thinkingStateLabel,
    thinkingDepthValue,
    permissionPreset,
    t,
    webSearchEnabled,
    ragEnabled,
    knowledgeBaseProactive,
    runtimeModelLabel,
    runtimeCurrentModelId,
    runtimeModelOptions,
    activeSkillIds,
    textbookOpen,
    hasTextbookToggle,
    selectedMcpServerCount,
    slashRuntimeStatus,
  ]);

  const skillSlash = useSkillSlashCommands({
    inputValue,
    caretPos: composerCaretPos,
    enabled: !(isStreaming && !queueEnabled),
    activeSkillIds,
    runtimeStatus: effectiveSlashRuntimeStatus,
  });

  const uiKernel = useOptionalUiKernel();
  const composerCommandEntries = useOptionalSlot('chat.composer.commands');
  const slashPopoverEverOpenedRef = useRef(false);
  if (skillSlash.open) {
    slashPopoverEverOpenedRef.current = true;
  }
  const modelMentionEverOpenedRef = useRef(false);
  if (modelMentionShowAutoComplete) {
    modelMentionEverOpenedRef.current = true;
  }
  const pendingSlashSendRef = useRef(false);
  const [slashSendTick, setSlashSendTick] = useState(0);
  const latestRenderedInputRef = useRef(inputValue);
  latestRenderedInputRef.current = inputValue;
  const liveSlashInputRef = useRef(inputValue);
  useEffect(() => {
    liveSlashInputRef.current = inputValue;
  }, [inputValue, sessionId]);

  // 异步命令可能在切换或关闭后返回。使原上下文和待发送请求一起失效，
  // 包括离开后又切回同一会话的情形。
  const commandGenerationRef = useRef(0);
  React.useLayoutEffect(() => () => {
    commandGenerationRef.current += 1;
    pendingSlashSendRef.current = false;
  }, [sessionId]);

  const createCommandContext = useCallback((
    input: string,
    initialCaret: number,
    onCaretChange?: (caret: number) => void,
  ): ChatComposerCommandContext => {
    const generation = commandGenerationRef.current;
    const isCurrent = () => commandGenerationRef.current === generation;
    let caret = initialCaret;
    const replace = (text: string, nextCaret: number) => {
      if (!isCurrent()) return;
      liveSlashInputRef.current = text;
      caret = nextCaret;
      onCaretChange?.(caret);
      onInputChange(text);
      setComposerCaretPos(caret);
    };
    return {
      input,
      ...(sessionId !== undefined ? { sessionId } : {}),
      getInput: () => isCurrent() ? liveSlashInputRef.current : '',
      setInput: text => replace(text, text.length),
      insertText: text => {
        if (!isCurrent()) return;
        const current = liveSlashInputRef.current;
        const pos = Math.max(0, Math.min(caret, current.length));
        replace(current.slice(0, pos) + text + current.slice(pos), pos + text.length);
      },
      send: text => {
        if (!isCurrent()) return;
        pendingSlashSendRef.current = true;
        if (text !== undefined) replace(text, text.length);
        if (text === undefined || text === latestRenderedInputRef.current) {
          setSlashSendTick(tick => tick + 1);
        }
      },
    };
  }, [sessionId, onInputChange, setComposerCaretPos]);

  const handleStepOutSlashSubpicker = useCallback(() => {
    const next = skillSlash.stepOutSubpicker();
    if (!next) return;
    liveSlashInputRef.current = next.value;
    onInputChange(next.value);
    setComposerCaretPos(next.caret);
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.focus();
      requestAnimationFrame(() => {
        textarea.setSelectionRange(next.caret, next.caret);
      });
    }
  }, [skillSlash, onInputChange, setComposerCaretPos, textareaRef]);

  const applySkillSlashSelection = useCallback((index?: number, trigger: SlashApplyTrigger = 'enter') => {
    const result = skillSlash.applySelection(index, trigger);
    if (!result) return false;
    liveSlashInputRef.current = result.value;
    let targetCaret = result.caret;
    onInputChange(result.value);
    setComposerCaretPos(result.caret);
    if (result.builtinAction) {
      void onExecuteBuiltinSlashCommand?.(result.builtinAction);
    } else if (result.packWorkflowCommand) {
      const { workflow, strippedInput } = result.packWorkflowCommand;
      const promptText = t('chatV2:slashCommands.dspack.workflowPrompt', {
        pack: workflow.packName,
        workflow: workflow.workflowTitle,
        input: strippedInput,
      }).trim();
      pendingSlashSendRef.current = true;
      liveSlashInputRef.current = promptText;
      targetCaret = promptText.length;
      onInputChange(promptText);
      setComposerCaretPos(promptText.length);
      if (promptText === latestRenderedInputRef.current) {
        setSlashSendTick((tick) => tick + 1);
      }
    } else if (result.command) {
      const { entry, strippedInput } = result.command;
      const context = createCommandContext(strippedInput, result.caret, caret => { targetCaret = caret; });
      runSlotCallback(uiKernel, 'chat.composer.commands', entry, () => entry.value.run(context));
    }
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.focus();
      requestAnimationFrame(() => {
        textarea.setSelectionRange(targetCaret, targetCaret);
      });
    }
    return true;
  }, [skillSlash, onInputChange, setComposerCaretPos, onExecuteBuiltinSlashCommand, uiKernel, createCommandContext, t, textareaRef]);

  const ghostTextNodeRef = useRef<Text | null>(null);
  const lastContentHeightRef = useRef<number | null>(null);
  const lastViewportHeightRef = useRef<number | null>(null);
  const pendingMeasureRef = useRef(false);
  const pendingCaretScrollRef = useRef(false);
  const layoutRafIdRef = useRef<number | null>(null);

  const setGhostText = useCallback((ghost: HTMLDivElement, nextText: string) => {
    let textNode = ghostTextNodeRef.current;
    if (!textNode || textNode.parentNode !== ghost) {
      if (ghost.childNodes.length === 1 && ghost.firstChild?.nodeType === Node.TEXT_NODE) {
        textNode = ghost.firstChild as Text;
      } else {
        textNode = document.createTextNode(nextText);
        ghost.replaceChildren(textNode);
      }
      ghostTextNodeRef.current = textNode;
    }
    if (textNode.data !== nextText) {
      textNode.data = nextText;
    }
  }, []);

  const ghostStylesSyncedRef = useRef(false);
  const syncGhostStyles = useCallback(() => {
    const textarea = textareaRef.current;
    const ghost = ghostRef.current;
    if (!textarea || !ghost) return;
    const styles = window.getComputedStyle(textarea);
    ghost.style.width = styles.width;
    ghost.style.padding = styles.padding;
    ghost.style.border = styles.border;
    ghost.style.boxSizing = styles.boxSizing;
    ghost.style.font = styles.font;
    ghost.style.lineHeight = styles.lineHeight;
    ghost.style.letterSpacing = styles.letterSpacing;
    ghost.style.whiteSpace = 'pre-wrap';
    ghost.style.wordWrap = 'break-word';
    ghostStylesSyncedRef.current = true;
  }, [textareaRef, ghostRef]);

  const flushComposerLayout = useCallback(() => {
    layoutRafIdRef.current = null;
    const shouldMeasure = pendingMeasureRef.current;
    const shouldScrollCaret = pendingCaretScrollRef.current;
    pendingMeasureRef.current = false;
    pendingCaretScrollRef.current = false;

    const textarea = textareaRef.current;
    const ghost = ghostRef.current;

    if (shouldMeasure) {
      const maxHeight = INPUT_BAR_CONFIG.heights.textareaMax;
      const minHeight = INPUT_BAR_CONFIG.heights.textareaMin;
      if (textarea && ghost) {
        if (!ghostStylesSyncedRef.current) {
          syncGhostStyles();
        }
        setGhostText(ghost, textarea.value + '\u200b');
        const contentHeight = Math.max(ghost.scrollHeight, minHeight);
        const targetViewportHeight = Math.min(contentHeight, maxHeight);
        if (lastContentHeightRef.current !== contentHeight) {
          lastContentHeightRef.current = contentHeight;
          textarea.style.height = `${contentHeight}px`;
        }
        if (lastViewportHeightRef.current !== targetViewportHeight) {
          lastViewportHeightRef.current = targetViewportHeight;
          setTextareaViewportHeight(targetViewportHeight);
          if (inputContainerRef.current) {
            setInputContainerHeight(inputContainerRef.current.offsetHeight);
          }
        }
      } else if (textarea) {
        textarea.style.height = 'auto';
        const contentHeight = Math.max(textarea.scrollHeight, minHeight);
        const targetViewportHeight = Math.min(contentHeight, maxHeight);
        lastContentHeightRef.current = contentHeight;
        textarea.style.height = `${contentHeight}px`;
        if (lastViewportHeightRef.current !== targetViewportHeight) {
          lastViewportHeightRef.current = targetViewportHeight;
          setTextareaViewportHeight(targetViewportHeight);
          if (inputContainerRef.current) {
            setInputContainerHeight(inputContainerRef.current.offsetHeight);
          }
        }
      } else if (lastViewportHeightRef.current !== minHeight) {
        lastViewportHeightRef.current = minHeight;
        setTextareaViewportHeight(minHeight);
      }
    }

    if (shouldScrollCaret) {
      const viewport = textareaScrollViewportRef.current;
      if (!textarea || !ghost || !viewport) return;
      if (viewport.scrollHeight <= viewport.clientHeight) return;
      const backward = textarea.selectionDirection === 'backward' && textarea.selectionStart !== textarea.selectionEnd;
      const caret = backward ? textarea.selectionStart : textarea.selectionEnd;
      setGhostText(ghost, textarea.value.slice(0, caret) + '\u200b');
      const caretBottom = ghost.scrollHeight;
      const lineHeight = Number.parseFloat(ghost.style.lineHeight) || 24;
      // Keep the leading edge of a backward selection clear of the ghost's padding.
      const padding = backward
        ? (Number.parseFloat(ghost.style.paddingTop) || 0) + (Number.parseFloat(ghost.style.paddingBottom) || 0)
        : 0;
      const caretTop = caret === 0 || caretBottom <= INPUT_BAR_CONFIG.heights.textareaMin
        ? 0
        : Math.max(0, caretBottom - lineHeight - padding);
      const top = viewport.scrollTop;
      const bottom = top + viewport.clientHeight;
      if (caretBottom > bottom) {
        viewport.scrollTop = Math.min(caretTop, caretBottom - viewport.clientHeight);
      } else if (caretTop < top) {
        viewport.scrollTop = caretTop;
      }
    }
  }, [
    textareaRef,
    ghostRef,
    textareaScrollViewportRef,
    inputContainerRef,
    setTextareaViewportHeight,
    setInputContainerHeight,
    syncGhostStyles,
    setGhostText,
  ]);

  const scheduleComposerLayout = useCallback(() => {
    if (layoutRafIdRef.current !== null) return;
    layoutRafIdRef.current = requestAnimationFrame(flushComposerLayout);
  }, [flushComposerLayout]);

  const scrollCaretIntoView = useCallback(() => {
    pendingCaretScrollRef.current = true;
    scheduleComposerLayout();
  }, [scheduleComposerLayout]);

  const adjustTextareaHeight = useCallback(() => {
    pendingMeasureRef.current = true;
    scheduleComposerLayout();
  }, [scheduleComposerLayout]);

  useEffect(() => {
    return () => {
      if (layoutRafIdRef.current !== null) {
        cancelAnimationFrame(layoutRafIdRef.current);
        layoutRafIdRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    adjustTextareaHeight();
  }, [inputValue, adjustTextareaHeight]);

  const submitWithPills = useCallback((submit: () => void | Promise<void>) => {
    const currentInput = inputValueRef.current;
    const currentPills = pastedPillsRef.current;
    // 材料前置会把 /help、/compact 等指令变成普通消息，意外发送尚未提交的材料。
    if (currentPills.length && parseSubmittedBuiltinSlashCommand(currentInput)) return submit();
    const expanded =
      currentPills.length > 0
        ? expandInputWithPills(currentInput, currentPills)
        : currentInput;
    if (currentPills.length > 0) {
      pastedPillsRef.current = [];
      setPastedPills([]);
      onInputChange(expanded);
    }
    setLongPasteCandidate(null);
    if (panelStatesRef.current.attachment) {
      onSetPanelState('attachment', false);
    }
    // Enter 可能早于 300ms 的草稿写入。异步发送即使被守卫拒绝也会正常返回，
    // 只能由 useInputBarV2 在实际移交草稿时清理，不能在回执到达时清掉下一条。
    writeComposerDraft(sessionId, expanded);
    const result = submit();
    if (!result && sessionId) {
      // 独立使用 InputBarUI 的同步回调没有 Store 的移交步骤。
      suppressSentSnapshotRef.current = { sessionId, raw: currentInput, expanded };
      globalSessionDraftLru.deleteDraft(sessionId);
      clearComposerDraft(sessionId);
    }
    return result;
  }, [onInputChange, onSetPanelState, panelStatesRef, pastedPillsRef, sessionId, setLongPasteCandidate, setPastedPills]);

  const handleSend = useCallback(() => {
    const currentRawText = textareaRef.current?.value ?? inputValueRef.current;
    if (currentRawText !== inputValueRef.current) {
      inputValueRef.current = currentRawText;
      onInputChange(currentRawText);
    }
    const submittedBuiltin = parseSubmittedBuiltinSlashCommand(currentRawText);
    const submittedPlugin = !submittedBuiltin
      ? matchSubmittedPluginSlashCommand(currentRawText, composerCommandEntries)
      : null;
    if (submittedPlugin) {
      const { entry, strippedInput } = submittedPlugin;
      liveSlashInputRef.current = strippedInput;
      onInputChange(strippedInput);
      setComposerCaretPos(strippedInput.length);
      const context = createCommandContext(strippedInput, strippedInput.length);
      runSlotCallback(uiKernel, 'chat.composer.commands', entry, () => entry.value.run(context));
      return;
    }

    const bypassMissingKey = isZeroModelSlashSubmission(currentRawText);
    const bypassStreamBlock = Boolean(submittedBuiltin?.spec.allowDuringStream);

    if (!currentRawText.trim() && !hasSendableAttachments && !pastedPillsRef.current.length && !submittedBuiltin) return;
    if (missingApiKey && !bypassMissingKey) {
      setMissingApiKeyAttention(true);
      configureApiKeyBtnRef.current?.focus();
      showGlobalNotification(
        'info',
        isZh
          ? '请先配置一个 AI 模型服务，再发送问题。'
          : 'Please configure an AI model before sending a question.',
      );
      return;
    }
    if (disabledSend && !bypassStreamBlock && !bypassMissingKey && (sendBlockCode !== 'empty' || !currentRawText.trim())) {
      if (sendBlockedReason) {
        showGlobalNotification('info', sendBlockedReason);
      }
      return;
    }
    if (isStreaming && queueFull && !submittedBuiltin) {
      writeComposerDraft(sessionId, currentRawText);
      showGlobalNotification('warning', t('chatV2:queue.fullTooltip'));
      return;
    }
    const result = submitWithPills(onSend);
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  }, [
    hasSendableAttachments,
    composerCommandEntries,
    configureApiKeyBtnRef,
    disabledSend,
    submitWithPills,
    isStreaming,
    queueFull,
    sessionId,
    t,
    isZh,
    missingApiKey,
    onInputChange,
    onSend,
    pastedPillsRef,
    sendBlockCode,
    sendBlockedReason,
    createCommandContext,
    setComposerCaretPos,
    setMissingApiKeyAttention,
    textareaRef,
    uiKernel,
  ]);

  useEffect(() => {
    if (!pendingSlashSendRef.current) return;
    pendingSlashSendRef.current = false;
    handleSend();
  }, [inputValue, slashSendTick, handleSend]);

  const handleFloatingQueueSend = useCallback(() => {
    if (!queueEnabled || queueFull) return;
    const result = submitWithPills(onSend);
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  }, [submitWithPills, onSend, queueEnabled, queueFull]);

  const steeringSessions = useRef(new Set<string | undefined>());
  const handleFloatingSteerSend = useCallback(async () => {
    if (!canAbort || allowSteer === false || steeringSessions.current.has(sessionId)) return;
    steeringSessions.current.add(sessionId);
    try {
      if (!onSteerSend) {
        const generation = commandGenerationRef.current;
        const text = inputValueRef.current;
        const pills = pastedPillsRef.current;
        await onAbort();
        if (generation !== commandGenerationRef.current || text !== inputValueRef.current ||
            pills !== pastedPillsRef.current) return;
      }
      await submitWithPills(onSteerSend ?? onSend);
    } catch {
      // 错误已在上层处理
    } finally {
      steeringSessions.current.delete(sessionId);
    }
  }, [allowSteer, canAbort, submitWithPills, onAbort, onSend, onSteerSend, sessionId, pastedPillsRef]);

  const handleStop = useCallback(() => {
    if (canAbort) {
      const result = onAbort();
      if (result && typeof result.catch === 'function') {
        result.catch(() => {});
      }
    }
  }, [canAbort, onAbort]);

  const togglePanelRef = useRef<(panel: keyof PanelStates) => void>(() => {});
  const onToggleThinkingRef = useRef(onToggleThinking);
  useEffect(() => {
    togglePanelRef.current = togglePanel;
  }, [togglePanel]);
  useEffect(() => {
    onToggleThinkingRef.current = onToggleThinking;
  }, [onToggleThinking]);

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key !== 't' && key !== 'k' && key !== 'm' && key !== 's') return;

      const target = e.target;
      const isOwnComposer = target === textareaRef.current;
      const isEditableTarget = target instanceof Element && (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable) ||
        !!target.closest('[contenteditable="true"]')
      );
      const inModal = target instanceof Element && !!target.closest('[role="dialog"], [role="alertdialog"]');
      if ((isEditableTarget && !isOwnComposer) || inModal) return;

      if (key === 't') {
        e.preventDefault();
        e.stopPropagation();
        onToggleThinkingRef.current?.();
        return;
      }
      if (key === 'k') {
        e.preventDefault();
        e.stopPropagation();
        if (hasAdvancedPanel) {
          togglePanelRef.current('advanced');
        }
        return;
      }
      if (key === 'm') {
        e.preventDefault();
        e.stopPropagation();
        if (hasMcpPanel) {
          togglePanelRef.current('mcp');
        }
        return;
      }
      if (key === 's') {
        e.preventDefault();
        e.stopPropagation();
        if (hasSkillPanel) {
          setIsAttachmentMenuOpen(true);
        }
      }
    };

    document.addEventListener('keydown', handleGlobalKeyDown);
    return () => document.removeEventListener('keydown', handleGlobalKeyDown);
  }, [hasAdvancedPanel, hasMcpPanel, hasSkillPanel, setIsAttachmentMenuOpen, textareaRef]);

  return {
    skillSlash,
    slashPopoverEverOpenedRef,
    modelMentionEverOpenedRef,
    handleStepOutSlashSubpicker,
    applySkillSlashSelection,
    scrollCaretIntoView,
    syncGhostStyles,
    adjustTextareaHeight,
    handleSend,
    handleFloatingQueueSend,
    handleFloatingSteerSend,
    handleStop,
  };
}
