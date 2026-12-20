/**
 * 判断题作答组件：两个大按钮双选（正确 / 错误）
 *
 * - 触控目标 ≥ 44px，桌面 hover 反馈，选中描边 + 浅色填充
 * - 提交后正误揭示：正确 pop 动画，错选 shake + 标红
 *
 * 2026-07 题库题型扩展
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Check, X } from '@phosphor-icons/react';

export type TrueFalseValue = '' | 'true' | 'false';

export interface TrueFalseAnswerProps {
  value: TrueFalseValue;
  onChange: (value: TrueFalseValue) => void;
  /** 已提交：禁用点击并进入揭示态 */
  submitted?: boolean;
  /** 标准答案（提交后用于逐项揭示） */
  correctAnswer?: 'true' | 'false' | null;
  className?: string;
}

const CHOICES = [
  { key: 'true', letter: 'T', shortcut: '1' },
  { key: 'false', letter: 'F', shortcut: '2' },
] as const;

export const TrueFalseAnswer: React.FC<TrueFalseAnswerProps> = ({
  value,
  onChange,
  submitted = false,
  correctAnswer,
  className,
}) => {
  const { t } = useTranslation('practice');

  return (
    <div className={cn('grid grid-cols-2 gap-3', className)} role="radiogroup">
      {CHOICES.map(({ key, letter, shortcut }) => {
        const isSelected = value === key;
        const isThisCorrect = submitted && correctAnswer === key;
        const isWrongPick = submitted && isSelected && correctAnswer != null && correctAnswer !== key;
        return (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={isSelected}
            disabled={submitted}
            onClick={() => onChange(isSelected ? '' : key)}
            className={cn(
              'group relative flex min-h-[72px] flex-col items-center justify-center gap-1 rounded-lg border-2 px-2 py-2 transition-colors ui-state-colors',
              !submitted && 'ui-press cursor-pointer',
              !isSelected && !isThisCorrect && 'border-border/60 bg-card/50',
              !submitted && !isSelected && 'hover:border-foreground/25 hover:bg-foreground/[0.03]',
              isSelected && (!submitted || !correctAnswer) && 'border-primary/60 bg-primary/[0.08]',
              isThisCorrect && 'border-success bg-success/[0.1] dark:bg-success/[0.18] qbank-anim-pop',
              isWrongPick && 'border-destructive bg-destructive/[0.1] dark:bg-destructive/[0.18] qbank-anim-shake',
              'disabled:cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'
            )}
          >
            {/* T/F 表示选项本身，勾叉与反馈色只用来表达判分。 */}
            <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
              <span aria-hidden="true" className="font-mono text-xs text-muted-foreground">{letter}</span>
              {key === 'true' ? t('editor.trueFalse.true') : t('editor.trueFalse.false')}
            </span>
            {!submitted && (
              <kbd className="absolute right-2 top-2 hidden h-[18px] min-w-[18px] items-center justify-center rounded bg-muted px-1 text-2xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 sm:inline-flex">
                {shortcut}
              </kbd>
            )}
            {submitted && (isSelected || isThisCorrect) && (
              <span className={cn(
                'ui-rise-in inline-flex items-center gap-1 text-xs',
                isWrongPick ? 'text-destructive' : isThisCorrect ? 'text-success' : 'text-primary'
              )}>
                {isWrongPick && <X size={14} weight="bold" aria-hidden />}
                {isThisCorrect && <Check size={14} weight="bold" aria-hidden />}
                {isSelected
                  ? isThisCorrect ? t('editor.answerCorrect') : t('batch.yourAnswer')
                  : t('editor.referenceAnswer')}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};

export default TrueFalseAnswer;
