import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { Cards, ChatCircleText, CopySimple, FileText, Play, Tag } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import type { Question } from '@/api/questionBankApi';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { ankiApiAdapter } from '@/services/ankiApiAdapter';
import { queueSavedFlashcard } from '@/components/anki/utils/queueSavedFlashcard';
import { dispatchOpenMediaRef } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { findFirstMediaRef } from '@/features/learning-hub/apps/views/media/mediaRefTime';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';

// These values are also stored in older questions, both with and without the 错因: prefix.
const ERROR_ATTRIBUTION_REASONS = ['概念不清', '计算失误', '审题遗漏', '公式记错'] as const;
type ErrorReason = (typeof ERROR_ATTRIBUTION_REASONS)[number];
const actionClass = '!h-7 !px-2.5 text-xs text-muted-foreground hover:text-foreground hover:bg-foreground/[0.04]';

/** 每道题的追问都是独立话题：新开对话再填入，不混进正在聊的别的会话 */
function prefillNewChat(content: string): void {
  if (workbenchBus.isEnabled()) {
    workbenchBus.launch({ typeId: 'chat', placement: { mode: 'beside' }, reason: 'command' });
  }
  dispatchAppEvent(APP_EVENTS.PREFILL_CHAT_INPUT, { content, autoSend: false, newSession: true });
}

/** 题目出处 {"resourceIds":[…]} → 首个资料 id */
export function questionSourceResourceId(sourceRef: string | null | undefined): string | null {
  if (!sourceRef) return null;
  try {
    const parsed = JSON.parse(sourceRef) as { resourceIds?: unknown };
    const first = Array.isArray(parsed.resourceIds) ? parsed.resourceIds.find((id) => typeof id === 'string' && id) : null;
    return typeof first === 'string' ? first : null;
  } catch {
    return null;
  }
}

/**
 * 稳定的单题引用：`[题目集:exam_id#question_id:显示名]`。
 *
 * 旧格式 `[题目集:exam_id:名称]` 保持兼容；`#` 定位后缀只新增、不改变旧引用。
 */
export function buildQuestionCitation(examId: string, question: Question): string {
  const label = (question.questionLabel || '').replace(/[:[\]#\n]/g, ' ').trim();
  const head = `[题目集:${examId}#${question.id}`;
  return label ? `${head}:${label}]` : `${head}]`;
}

function questionBlock(
  question: Question,
  labels: {
    stem: string;
    options: string;
    answer: string;
    explanation: string;
    materials: string;
    structured: string;
    images: string;
    citation: string;
  },
  examId?: string,
): string {
  const lines: string[] = [];
  // issue 491：共享材料是解题必要条件，追问不能只复制子题题干
  const materials = question.materials ?? [];
  if (materials.length > 0) {
    lines.push(labels.materials);
    for (const material of materials) {
      if (material.content?.trim()) lines.push(material.content.trim());
      for (const image of material.images ?? []) {
        lines.push(`${labels.images}${image.name || image.id}`);
      }
    }
  }
  lines.push(`${labels.stem}${question.content.trim()}`);
  if (question.options?.length) {
    lines.push(labels.options, ...question.options.map((option) => `${option.key}. ${option.content}`));
  }
  if (question.structured_data) {
    lines.push(labels.structured, JSON.stringify(question.structured_data));
  }
  if (question.images?.length) {
    lines.push(labels.images, ...question.images.map((image) => image.name || image.id));
  }
  if (question.answer?.trim()) lines.push(`${labels.answer}${question.answer.trim()}`);
  if (question.explanation?.trim()) lines.push(`${labels.explanation}${question.explanation.trim()}`);
  if (examId) lines.push(labels.citation, buildQuestionCitation(examId, question));
  return lines.join('\n');
}

/**
 * 做题结果后的追问栏：错题 → 在对话里讲解 / 生成同类题 / 回到出处。
 * 讲解与同类题都是新开对话填入输入框（不自动发送），学习者可补充后再发。
 */
export const QuestionFollowUpBar: React.FC<{
  question: Question;
  examId: string;
  userAnswer?: string;
  isCorrect?: boolean | null;
  readOnly?: boolean;
  sourceAvailable?: boolean;
}> = ({ question, examId, userAnswer, isCorrect, readOnly = false, sourceAvailable = true }) => {
  const { t } = useTranslation('exam_sheet');
  const errorLabels: Record<ErrorReason, string> = {
    概念不清: t('followUp.errorReasons.concept', { defaultValue: '概念不清' }),
    计算失误: t('followUp.errorReasons.calculation', { defaultValue: '计算失误' }),
    审题遗漏: t('followUp.errorReasons.detail', { defaultValue: '审题遗漏' }),
    公式记错: t('followUp.errorReasons.formula', { defaultValue: '公式记错' }),
  };
  const labels = {
    stem: t('followUp.stem', { defaultValue: '题目：' }),
    options: t('followUp.options', { defaultValue: '选项：' }),
    answer: t('followUp.answer', { defaultValue: '正确答案：' }),
    explanation: t('followUp.explanation', { defaultValue: '解析：' }),
    materials: t('followUp.materials', { defaultValue: '共享材料：' }),
    structured: t('followUp.structured', { defaultValue: '结构化数据：' }),
    images: t('followUp.images', { defaultValue: '图片：' }),
    citation: t('followUp.citation', { defaultValue: '题目引用：' }),
  };
  const sourceId = questionSourceResourceId(question.sourceRef);
  // 音视频出的题：解析末尾的 [媒体@…] 比资料 id 更准，出处直接跳到依据所在时刻
  const mediaSource = React.useMemo(
    () => findFirstMediaRef([question.explanation, question.content]),
    [question.explanation, question.content],
  );

  const askAi = () => {
    const mine = userAnswer?.trim() ? `\n${t('followUp.mine', { defaultValue: '我的答案：' })}${userAnswer.trim()}` : '';
    const intro = isCorrect === false
      ? t('followUp.askWrong', { defaultValue: '这道题我做错了，请指出我的错误思路，讲清考点，再给我一道巩固练习。' })
      : t('followUp.ask', { defaultValue: '请帮我讲解这道题的考点与解题思路。' });
    prefillNewChat(`${intro}\n\n${questionBlock(question, labels, examId)}${mine}`);
  };

  const similar = () => {
    const intro = t('followUp.similarPrompt', {
      defaultValue: '请基于下面这道题，生成 2 道考查同一知识点、难度相近的同类题，并加入题目集（id: {{examId}}）。',
      examId,
    });
    prefillNewChat(`${intro}\n\n${questionBlock(question, labels, examId)}`);
  };

  const [creatingCard, setCreatingCard] = useState(false);
  const [savingErrorReason, setSavingErrorReason] = useState(false);
  const derivedErrorReason = useMemo(() => {
    const found = (question.tags ?? []).find((tag) =>
      tag.startsWith('错因:') || (ERROR_ATTRIBUTION_REASONS as readonly string[]).includes(tag),
    );
    return found ? found.replace(/^错因:/, '') : null;
  }, [question.tags]);
  const [selectedErrorReason, setSelectedErrorReason] = useState<string | null>(derivedErrorReason);
  useEffect(() => {
    setSelectedErrorReason(derivedErrorReason);
  }, [question.id, derivedErrorReason]);

  const openSource = () => {
    if (!sourceId) return;
    void import('@/features/notes/noteOrigin').then(({ navigateToNoteOrigin }) =>
      navigateToNoteOrigin({ kind: 'resource', resourceId: sourceId }));
  };

  const handleCreateFlashcard = async () => {
    if (creatingCard) return;
    setCreatingCard(true);
    try {
      const optionLines =
        question.options && question.options.length > 0 &&
        (question.questionType === 'single_choice' ||
          question.questionType === 'multiple_choice' ||
          question.questionType === 'indefinite_choice')
          ? `\n\n${question.options.map((opt) => `${opt.key}. ${opt.content}`).join('\n')}`
          : '';
      const front = `${question.content.trim()}${optionLines}`;
      const backParts = [
        question.answer?.trim() ? `${labels.answer}${question.answer.trim()}` : '',
        question.explanation?.trim() ? `${labels.explanation}${question.explanation.trim()}` : '',
      ].filter(Boolean);
      const back = backParts.join('\n\n') || t('followUp.noAnswerFallback', { defaultValue: '详见原题解析' });
      const response = await ankiApiAdapter.saveAnkiCards({
        cards: [
          {
            front: front.trim(),
            back: back.trim(),
            tags: [...(question.tags ?? [])],
            images: [],
          },
        ],
      });
      const savedId =
        response.savedIds?.[0] ?? response.cardIdMappings?.[0]?.persistedId ?? null;
      if (!savedId) {
        showGlobalNotification('error', t('followUp.flashcardFailed', { defaultValue: '转闪卡失败，请稍后重试' }));
        return;
      }
      if (await queueSavedFlashcard(savedId)) {
        showGlobalNotification('success', t('followUp.flashcardCreated', { defaultValue: '已将该题加入闪卡复习队列' }));
      }
    } catch (err) {
      showGlobalNotification('error', getErrorMessage(err));
    } finally {
      setCreatingCard(false);
    }
  };

  const handleToggleErrorReason = async (reason: ErrorReason) => {
    if (readOnly || !sourceAvailable || savingErrorReason) return;
    const prevReason = selectedErrorReason;
    const nextReason = selectedErrorReason === reason ? null : reason;
    setSelectedErrorReason(nextReason);
    setSavingErrorReason(true);
    try {
      const baseTags = (question.tags ?? []).filter(
        (tag) => !tag.startsWith('错因:') && !(ERROR_ATTRIBUTION_REASONS as readonly string[]).includes(tag),
      );
      const nextTags = nextReason ? [...baseTags, `错因:${nextReason}`] : baseTags;
      await invoke('qbank_update_question', {
        request: {
          question_id: question.id,
          params: { tags: nextTags },
          record_history: false,
        },
      });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qbank:refresh', { detail: { examId } }));
      }
      showGlobalNotification(
        'success',
        nextReason
          ? t('followUp.errorTagSaved', { reason: errorLabels[nextReason], defaultValue: '已标记错因：{{reason}}' })
          : t('followUp.errorTagCleared', { defaultValue: '已清除错因标记' }),
      );
    } catch {
      setSelectedErrorReason(prevReason);
      showGlobalNotification('error', t('followUp.errorTagFailed', { defaultValue: '错因保存失败，已恢复原选择。' }));
    } finally {
      setSavingErrorReason(false);
    }
  };

  return (
    <div className="space-y-2 pt-2.5 border-t border-border/35">
      <div className="flex flex-wrap items-center gap-1.5">
        <DsButton variant="ghost" size="sm" onClick={askAi} className={actionClass}>
          <ChatCircleText size={14} aria-hidden="true" />{t('followUp.askAction', { defaultValue: '问 AI 讲解' })}
        </DsButton>
        <DsButton variant="ghost" size="sm" onClick={similar} className={actionClass}>
          <CopySimple size={14} aria-hidden="true" />{t('followUp.similarAction', { defaultValue: '生成同类题' })}
        </DsButton>
        {!readOnly && (
          <DsButton
            variant="ghost"
            size="sm"
            disabled={creatingCard}
            onClick={() => void handleCreateFlashcard()}
            className={actionClass}
          >
            <Cards size={14} aria-hidden="true" />
            {t('followUp.toFlashcardAction', { defaultValue: '转闪卡' })}
          </DsButton>
        )}
        {mediaSource ? (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => dispatchOpenMediaRef(mediaSource.resourceId, mediaSource.seconds)}
            title={t('followUp.mediaSourceTitle', { time: mediaSource.label, defaultValue: '回到课程 {{time}}，重看这道题依据的片段' })}
            className={`${actionClass} font-mono tabular-nums`}
          >
            <Play size={13} weight="fill" aria-hidden="true" />
            {t('followUp.mediaSourceAction', { time: mediaSource.label, defaultValue: '回看 {{time}}' })}
          </DsButton>
        ) : sourceId ? (
          <DsButton variant="ghost" size="sm" onClick={openSource} className={actionClass}>
            <FileText size={14} aria-hidden="true" />{t('followUp.sourceAction', { defaultValue: '出处' })}
          </DsButton>
        ) : null}
      </div>
      {isCorrect === false && !readOnly && sourceAvailable && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs" role="group" aria-label={t('followUp.errorTagGroup', { defaultValue: '错因归因' })}>
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <Tag size={12} aria-hidden="true" />
            {t('followUp.errorTagLabel', { defaultValue: '错因归因：' })}
          </span>
          {ERROR_ATTRIBUTION_REASONS.map((reason) => {
            const active = selectedErrorReason === reason;
            return (
              <DsButton
                key={reason}
                variant="ghost"
                size="sm"
                disabled={savingErrorReason}
                aria-pressed={active}
                onClick={() => void handleToggleErrorReason(reason)}
                className={`!h-auto max-w-full whitespace-normal rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                  active
                    ? 'border-primary/60 bg-primary/10 font-medium text-primary'
                    : 'border-border/50 bg-muted/20 text-muted-foreground hover:border-border hover:text-foreground'
                }`}
              >
                {errorLabels[reason]}
              </DsButton>
            );
          })}
        </div>
      )}
    </div>
  );
};
