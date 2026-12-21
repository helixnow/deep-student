/**
 * 填空题作答组件：多空逐空输入
 *
 * - 单空/多空统一渲染；Enter 在空位间顺移（最后一空交还父层触发主动作）
 * - 有 structured blanks 时提交后逐空揭示正误 + 可接受答案对照
 *
 * 2026-07 题库题型扩展
 */

import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/shad/Input';
import { Check, X } from '@phosphor-icons/react';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import type { FillBlankStructuredData } from './structured';
import { isBlankAnswerCorrect } from './structured';

export interface FillBlankAnswerProps {
  answers: string[];
  onChange: (answers: string[]) => void;
  /** structured 空位规格（可为 null，则不做逐空揭示） */
  blanks?: FillBlankStructuredData | null;
  /** 已提交：禁用输入并进入揭示态 */
  submitted?: boolean;
  /** 末空 Enter 的主操作；由父层决定是否 preventDefault 标记已处理 */
  onPrimaryAction?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  className?: string;
}

export const FillBlankAnswer: React.FC<FillBlankAnswerProps> = ({
  answers,
  onChange,
  blanks,
  submitted = false,
  onPrimaryAction,
  className,
}) => {
  const { t } = useTranslation('practice');

  const handleChange = useCallback((index: number, value: string) => {
    const next = [...answers];
    next[index] = value;
    onChange(next);
  }, [answers, onChange]);

  // Enter 顺移到下一空；末空把事件交给父层，保留其 preventDefault 决策权。
  const handleKeyDown = useCallback((index: number) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (
      submitted
      || e.key !== 'Enter'
      || e.defaultPrevented
      || e.repeat
      || e.ctrlKey
      || e.metaKey
      || e.altKey
      || e.shiftKey
      || isComposingKeyEvent(e)
    ) return;

    if (index < answers.length - 1) {
      e.preventDefault();
      e.stopPropagation();
      const root = (e.currentTarget.closest('[data-fill-blank-root]') ?? document);
      const inputs = root.querySelectorAll<HTMLInputElement>('input[data-blank-index]');
      inputs[index + 1]?.focus();
      return;
    }

    onPrimaryAction?.(e);
  }, [answers.length, onPrimaryAction, submitted]);

  return (
    <div data-fill-blank-root className={cn('space-y-2.5', className)}>
      {answers.map((answer, index) => {
        const spec = blanks?.blanks[index] ?? null;
        const revealCorrect = submitted && spec ? isBlankAnswerCorrect(answer, spec) : null;
        return (
          <div key={index} className="space-y-1">
            <div className="flex items-center gap-2.5">
              {answers.length > 1 && (
                <span className="w-8 flex-shrink-0 text-right text-sm tabular-nums text-muted-foreground">
                  ({index + 1})
                </span>
              )}
              <div className="relative min-w-0 flex-1">
                <Input
                  value={answer}
                  data-blank-index={index}
                  onChange={(e) => handleChange(index, e.target.value)}
                  onKeyDown={handleKeyDown(index)}
                  aria-label={t('editor.fillBlankPlaceholder', { n: index + 1 })}
                  placeholder={t('editor.fillBlankPlaceholder', { n: index + 1 })}
                  disabled={submitted}
                  autoComplete="off"
                  className={cn(
                    // 16px：<16px 输入框在 iOS 聚焦时会触发页面自动缩放
                    'h-11 transition-colors disabled:!cursor-default disabled:!opacity-100 [@media(pointer:coarse)]:text-[16px]',
                    revealCorrect === true && 'border-success/60 bg-success/[0.05] text-success pr-9',
                    revealCorrect === false && 'border-destructive/60 bg-destructive/[0.05] text-destructive qbank-anim-shake pr-9'
                  )}
                />
                {revealCorrect !== null && (
                  <span className="absolute inset-y-0 right-3 flex items-center">
                    {revealCorrect ? (
                      <Check size={15} weight="bold" className="qbank-anim-pop text-success" />
                    ) : (
                      <X size={15} className="text-destructive" />
                    )}
                  </span>
                )}
              </div>
            </div>
            {/* 答错的空展示可接受答案 */}
            {revealCorrect === false && spec && spec.answers.length > 0 && (
              <p className={cn('ui-rise-in text-xs text-muted-foreground [overflow-wrap:anywhere]', answers.length > 1 && 'pl-[42px]')}>
                {t('editor.fillBlank.acceptedAnswers', { answers: spec.answers.join(' / ') })}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
};

export default FillBlankAnswer;
