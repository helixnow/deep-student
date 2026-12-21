import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleNotch, MagicWand, PaperPlaneRight, X } from '@phosphor-icons/react';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import type { CanvasEditOperation } from '@/features/notes/hooks/useAIEditState';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import i18n from '@/i18n';
import './NoteInlineCopilotBar.css';

export type NoteCopilotPresetId =
  | 'refine'
  | 'derive'
  | 'latex'
  | 'table'
  | 'socratic'
  | 'translate';

export type NoteCopilotActionType = NoteCopilotPresetId | 'custom';

export interface NoteCopilotPresetSpec {
  id: NoteCopilotPresetId;
  labelKey: string;
  defaultLabel: string;
  promptKey: string;
  defaultInstruction: string;
  selectionOperation: CanvasEditOperation;
  emptySelectionOperation: CanvasEditOperation;
}

export const NOTE_COPILOT_PRESETS: readonly NoteCopilotPresetSpec[] = [
  {
    id: 'refine',
    labelKey: 'inlineCopilot.presets.refine.label',
    defaultLabel: '精炼表达',
    promptKey: 'inlineCopilot.presets.refine.prompt',
    defaultInstruction: '保持学术准确性与原有术语，精炼当前表述并消除冗余叙述。',
    selectionOperation: 'replace',
    emptySelectionOperation: 'set',
  },
  {
    id: 'derive',
    labelKey: 'inlineCopilot.presets.derive.label',
    defaultLabel: '推导补全',
    promptKey: 'inlineCopilot.presets.derive.prompt',
    defaultInstruction: '补全关键中间推导步骤、前提条件与因果衔接，避免跳步。',
    selectionOperation: 'replace',
    emptySelectionOperation: 'append',
  },
  {
    id: 'latex',
    labelKey: 'inlineCopilot.presets.latex.label',
    defaultLabel: '规范公式 (LaTeX)',
    promptKey: 'inlineCopilot.presets.latex.prompt',
    defaultInstruction: '将散落的数学符号、上下标与推导表达式规范化为标准 LaTeX 公式。',
    selectionOperation: 'replace',
    emptySelectionOperation: 'set',
  },
  {
    id: 'table',
    labelKey: 'inlineCopilot.presets.table.label',
    defaultLabel: '提炼表格',
    promptKey: 'inlineCopilot.presets.table.prompt',
    defaultInstruction: '将核心概念、适用条件与关键差异整理为结构清晰的 Markdown 对比表。',
    selectionOperation: 'replace',
    emptySelectionOperation: 'append',
  },
  {
    id: 'socratic',
    labelKey: 'inlineCopilot.presets.socratic.label',
    defaultLabel: '苏格拉底追问查漏',
    promptKey: 'inlineCopilot.presets.socratic.prompt',
    defaultInstruction: '围绕当前内容提出 3 个直击边界条件与易混概念的自检追问，检验理解盲区。',
    selectionOperation: 'append',
    emptySelectionOperation: 'append',
  },
  {
    id: 'translate',
    labelKey: 'inlineCopilot.presets.translate.label',
    defaultLabel: '中英学术互译',
    promptKey: 'inlineCopilot.presets.translate.prompt',
    defaultInstruction: '按学科通行术语规范进行中英学术互译，首次出现的关键术语保留原文对照。',
    selectionOperation: 'replace',
    emptySelectionOperation: 'replace',
  },
] as const;

export interface NoteInlineCopilotIntentPayload {
  signal?: AbortSignal;
  noteId?: string;
  noteTitle?: string;
  actionType: NoteCopilotActionType;
  instruction: string;
  presetLabel?: string;
  selectedText: string;
  activeHeading?: string;
  surroundingExcerpt?: string;
  suggestedOperation: CanvasEditOperation;
  composedPrompt: string;
}

export interface BuildInlineCopilotPayloadInput {
  noteId?: string;
  noteTitle?: string;
  actionType: NoteCopilotActionType;
  instruction: string;
  presetLabel?: string;
  selectedText?: string;
  activeHeading?: string;
  surroundingExcerpt?: string;
  suggestedOperation?: CanvasEditOperation;
}

const MAX_CONTEXT_EXCERPT_CHARS = 1200;

function trimExcerpt(raw: string | undefined, maxChars = MAX_CONTEXT_EXCERPT_CHARS): string {
  const normalized = (raw ?? '').trim();
  if (!normalized) return '';
  return normalized.length > maxChars
    ? `${normalized.slice(0, maxChars).trimEnd()}…`
    : normalized;
}

export function isInlineCopilotShortcut(
  event: Pick<
    KeyboardEvent,
    'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'keyCode'
  >,
): boolean {
  if (isComposingKeyEvent(event)) return false;
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === 'j';
}

export function buildInlineCopilotPayload(
  input: BuildInlineCopilotPayloadInput,
): NoteInlineCopilotIntentPayload {
  const selectedText = (input.selectedText ?? '').trim();
  const activeHeading = input.activeHeading?.trim() || undefined;
  const surroundingExcerpt = trimExcerpt(input.surroundingExcerpt) || undefined;
  const instruction = input.instruction.trim();

  const presetSpec =
    input.actionType !== 'custom'
      ? NOTE_COPILOT_PRESETS.find((item) => item.id === input.actionType)
      : undefined;

  const suggestedOperation: CanvasEditOperation =
    input.suggestedOperation
    ?? (presetSpec
      ? selectedText
        ? presetSpec.selectionOperation
        : presetSpec.emptySelectionOperation
      : selectedText
        ? 'replace'
        : 'append');

  const contextSegments: string[] = [];
  if (input.noteTitle?.trim()) {
    const cleanTitle = input.noteTitle.trim();
    contextSegments.push(
      i18n.t('notes:inlineCopilot.context.noteTitle', {
        title: cleanTitle,
        defaultValue: `笔记标题：${cleanTitle}`,
      }),
    );
  }
  if (activeHeading) {
    contextSegments.push(
      i18n.t('notes:inlineCopilot.context.activeHeading', {
        heading: activeHeading,
        defaultValue: `所在章节：${activeHeading}`,
      }),
    );
  }
  if (selectedText) {
    contextSegments.push(
      i18n.t('notes:inlineCopilot.context.selectedText', {
        text: selectedText,
        defaultValue: `选中内容：\n${selectedText}`,
      }),
    );
  } else if (surroundingExcerpt) {
    contextSegments.push(
      i18n.t('notes:inlineCopilot.context.surroundingExcerpt', {
        excerpt: surroundingExcerpt,
        defaultValue: `光标附近上下文：\n${surroundingExcerpt}`,
      }),
    );
  }
  contextSegments.push(
    i18n.t('notes:inlineCopilot.context.instruction', {
      instruction,
      defaultValue: `处理要求：${instruction}`,
    }),
  );

  return {
    ...(input.noteId ? { noteId: input.noteId } : {}),
    ...(input.noteTitle?.trim() ? { noteTitle: input.noteTitle.trim() } : {}),
    actionType: input.actionType,
    instruction,
    ...(input.presetLabel ? { presetLabel: input.presetLabel } : {}),
    selectedText,
    ...(activeHeading ? { activeHeading } : {}),
    ...(surroundingExcerpt ? { surroundingExcerpt } : {}),
    suggestedOperation,
    composedPrompt: contextSegments.join('\n\n'),
  };
}

export interface NoteInlineCopilotBarProps {
  open: boolean;
  onClose: () => void;
  onSubmitIntent: (
    payload: NoteInlineCopilotIntentPayload,
  ) => void | boolean | Promise<boolean | void>;
  noteId?: string;
  noteTitle?: string;
  selectedText?: string;
  activeHeading?: string;
  surroundingExcerpt?: string;
  focusSignal?: number;
  floating?: boolean;
  disabled?: boolean;
  hideCloseButton?: boolean;
  className?: string;
}

const IME_COMMIT_GUARD_MS = 80;

export const NoteInlineCopilotBar: React.FC<NoteInlineCopilotBarProps> = ({
  open,
  onClose,
  onSubmitIntent,
  noteId,
  noteTitle,
  selectedText = '',
  activeHeading,
  surroundingExcerpt,
  focusSignal,
  floating = false,
  disabled = false,
  hideCloseButton = false,
  className,
}) => {
  const { t } = useTranslation('notes');
  const [instruction, setInstruction] = useState('');
  const [submittingAction, setSubmittingAction] = useState<NoteCopilotActionType | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingRef = useRef<AbortController | null>(null);
  const lastCompositionEndAtRef = useRef(0);
  const errorId = useId();
  const contextId = useId();

  useLayoutEffect(() => {
    setInstruction('');
    lastCompositionEndAtRef.current = 0;
  }, [noteId]);

  useLayoutEffect(() => {
    setSubmittingAction(null);
    setSubmitError(null);
    return () => {
      pendingRef.current?.abort();
      pendingRef.current = null;
    };
  }, [open, noteId, focusSignal, selectedText, activeHeading, surroundingExcerpt]);

  useEffect(() => {
    if (!open) return undefined;
    const previous = document.activeElement;
    const focusTimer = window.requestAnimationFrame(() => {
      if (document.activeElement !== previous && document.activeElement !== document.body) return;
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(focusTimer);
  }, [open, focusSignal, noteId]);

  const cancelOrClose = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) {
      onClose();
      return;
    }
    pendingRef.current = null;
    pending.abort();
    setSubmittingAction(null);
    inputRef.current?.focus({ preventScroll: true });
  }, [onClose]);

  useEffect(() => {
    if (!open) return undefined;
    return registerBackHandler(() => {
      if (inputRef.current?.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      cancelOrClose();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [cancelOrClose, open]);

  const trimmedSelection = selectedText.trim();
  const contextBadgeText = useMemo(() => {
    if (trimmedSelection) {
      const charCount = Array.from(trimmedSelection).length;
      return t('inlineCopilot.selectionContext', {
        count: charCount,
        defaultValue: '已选 {{count}} 字',
      });
    }
    if (activeHeading?.trim()) {
      return activeHeading.trim();
    }
    return t('inlineCopilot.cursorContext', {
      defaultValue: '当前段落',
    });
  }, [activeHeading, t, trimmedSelection]);

  const dispatchSubmission = useCallback(
    async (
      actionType: NoteCopilotActionType,
      rawInstruction: string,
      presetLabel?: string,
    ) => {
      const cleanInstruction = rawInstruction.trim();
      if (!cleanInstruction || disabled || pendingRef.current) return;

      const request = new AbortController();
      pendingRef.current = request;
      setSubmittingAction(actionType);
      setSubmitError(null);

      try {
        const payload = buildInlineCopilotPayload({
          noteId,
          noteTitle,
          actionType,
          instruction: cleanInstruction,
          presetLabel,
          selectedText,
          activeHeading,
          surroundingExcerpt,
        });
        const outcome = await onSubmitIntent({ ...payload, signal: request.signal });
        if (pendingRef.current !== request) return;
        if (outcome === false) {
          setSubmitError(
            t('inlineCopilot.submitRejected', {
              defaultValue: '未能发起编辑建议，请稍后重试。',
            }),
          );
          return;
        }
        if (actionType === 'custom') {
          setInstruction(current => current === instruction ? '' : current);
        }
      } catch (error) {
        if (pendingRef.current !== request) return;
        const extracted = getErrorMessage(error).trim();
        setSubmitError(
          extracted ||
            t('inlineCopilot.submitFailed', {
              defaultValue: '请求处理失败，请重试。',
            }),
        );
      } finally {
        if (pendingRef.current === request) {
          pendingRef.current = null;
          setSubmittingAction(null);
        }
      }
    },
    [
      activeHeading,
      disabled,
      instruction,
      noteId,
      noteTitle,
      onSubmitIntent,
      selectedText,
      surroundingExcerpt,
      t,
    ],
  );

  const handleCustomSubmit = useCallback(() => {
    const clean = instruction.trim();
    if (!clean) return;
    void dispatchSubmission('custom', clean);
  }, [dispatchSubmission, instruction]);

  const handlePresetClick = useCallback(
    (preset: NoteCopilotPresetSpec) => {
      const label = t(preset.labelKey, { defaultValue: preset.defaultLabel });
      const promptText = t(preset.promptKey, { defaultValue: preset.defaultInstruction });
      const trimmedExtra = instruction.trim();
      const mergedInstruction = trimmedExtra
        ? `${promptText}${t('inlineCopilot.additionalRequirement', {
            text: trimmedExtra,
            defaultValue: '\n补充要求：{{text}}',
          })}`
        : promptText;
      void dispatchSubmission(preset.id, mergedInstruction, label);
    },
    [dispatchSubmission, instruction, t],
  );

  const isWithinPostCompositionWindow = () =>
    Date.now() - lastCompositionEndAtRef.current < IME_COMMIT_GUARD_MS;

  const handleContainerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || isComposingKeyEvent(event) || isWithinPostCompositionWindow()) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelOrClose();
      }
    },
    [cancelOrClose],
  );

  const handleInputKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.defaultPrevented || isComposingKeyEvent(event) || isWithinPostCompositionWindow()) {
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) handleCustomSubmit();
      }
    },
    [handleCustomSubmit],
  );

  if (!open) return null;

  const isBusy = submittingAction !== null;
  const canSendCustom = !disabled && !isBusy && instruction.trim().length > 0;
  const closeLabel = isBusy
    ? t('common:cancel', { defaultValue: '取消' })
    : t('inlineCopilot.closeAction', { defaultValue: '关闭指令栏' });

  return (
    <div
      role="region"
      aria-label={t('inlineCopilot.regionLabel', { defaultValue: '原位写作指令栏' })}
      aria-busy={isBusy}
      data-floating={floating ? 'true' : undefined}
      data-testid="note-inline-copilot-bar"
      className={cn('note-inline-copilot', className)}
      onKeyDown={handleContainerKeyDown}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="note-inline-copilot-inner">
        <div className="note-inline-copilot-main">
          <span className="note-inline-copilot-lead" aria-hidden="true">
            {isBusy ? (
              <CircleNotch size={15} className="animate-spin motion-reduce:animate-none" />
            ) : (
              <MagicWand size={15} />
            )}
          </span>

          <span
            id={contextId}
            className="note-inline-copilot-context"
            title={trimmedSelection || activeHeading || undefined}
            data-testid="note-inline-copilot-context"
          >
            {contextBadgeText}
          </span>

          <div className="note-inline-copilot-input-wrap">
            <Input
              key={noteId}
              ref={inputRef}
              type="text"
              className="note-inline-copilot-input"
              value={instruction}
              disabled={disabled}
              aria-label={t('inlineCopilot.inputAriaLabel', {
                defaultValue: '输入针对当前内容的修改或提问指令',
              })}
              aria-invalid={Boolean(submitError)}
              aria-describedby={submitError ? `${contextId} ${errorId}` : contextId}
              placeholder={t('inlineCopilot.placeholder', {
                defaultValue: '输入修改指令，或点选下方学术动作…',
              })}
              onChange={(event) => {
                setInstruction(event.target.value);
                if (submitError) setSubmitError(null);
              }}
              onCompositionEnd={() => {
                lastCompositionEndAtRef.current = Date.now();
              }}
              onKeyDown={handleInputKeyDown}
            />
          </div>

          <div className="note-inline-copilot-actions">
            <DsButton
              variant="ghost"
              size="icon"
              disabled={!canSendCustom}
              aria-label={t('inlineCopilot.sendAction', { defaultValue: '发送指令' })}
              title={t('inlineCopilot.sendAction', { defaultValue: '发送指令' })}
              onClick={() => handleCustomSubmit()}
            >
              <PaperPlaneRight size={15} />
            </DsButton>
            {(!hideCloseButton || isBusy) && (
              <DsButton
                variant="ghost"
                size="icon"
                aria-label={closeLabel}
                title={closeLabel}
                onClick={cancelOrClose}
              >
                <X size={15} />
              </DsButton>
            )}
          </div>
        </div>

        <div
          className="note-inline-copilot-chips"
          role="group"
          aria-label={t('inlineCopilot.presetsGroupLabel', { defaultValue: '常用学术辅助动作' })}
        >
          {NOTE_COPILOT_PRESETS.map((preset) => {
            const label = t(preset.labelKey, { defaultValue: preset.defaultLabel });
            const active = submittingAction === preset.id;
            return (
              <DsButton
                key={preset.id}
                variant="ghost"
                size="sm"
                disabled={disabled || isBusy}
                aria-busy={active || undefined}
                data-preset-id={preset.id}
                className={cn(active && 'note-inline-copilot-chip-active')}
                onClick={() => handlePresetClick(preset)}
              >
                {label}
              </DsButton>
            );
          })}
        </div>

        {submitError && (
          <p id={errorId} role="alert" className="note-inline-copilot-error">
            {submitError}
          </p>
        )}
      </div>
    </div>
  );
};

export default NoteInlineCopilotBar;
