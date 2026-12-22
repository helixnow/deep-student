import React, { useId } from 'react';
import { Check } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import type { QuestionOption } from '@/api/questionBankApi';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

interface PracticeChoicesProps {
  options?: QuestionOption[];
  multiple?: boolean;
  binary?: boolean;
  showNumbers?: boolean;
  isSelected: (key: string) => boolean;
  onSelect: (key: string) => void;
  renderContent?: (content: string) => React.ReactNode;
}

/** 作答区只接管自己的键。单选方向键、空格与 Tab 交给浏览器。 */
function onChoiceKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.hasAttribute('data-practice-option')) return;
  if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || isComposingKeyEvent(event)) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    const prompt = event.currentTarget.closest('[data-practice-shortcuts]')
      ?.querySelector<HTMLElement>('[data-practice-prompt]');
    (prompt ?? event.currentTarget).focus();
    return;
  }
  if (input.type !== 'checkbox' || !['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(event.key)) return;
  // 多选方向键仅移焦，避免移动时悄悄改变已经勾选的答案。
  event.preventDefault();
  const items = [...event.currentTarget.querySelectorAll<HTMLInputElement>('input[data-practice-option]:enabled')];
  const delta = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
  items[(items.indexOf(input) + delta + items.length) % items.length]?.focus();
}

/** 逐题和整卷共用可编辑选项，保留各自的题文渲染器、提交和判分逻辑。 */
export function PracticeChoices({
  options, multiple = false, binary = false, showNumbers = false, isSelected, onSelect, renderContent,
}: PracticeChoicesProps) {
  const { t } = useTranslation('practice');
  const group = useId();
  const items = binary
    ? [{ key: 'true', content: t('batch.true') }, { key: 'false', content: t('batch.false') }]
    : options ?? [];
  return (
    <div
      data-practice-choice
      tabIndex={-1}
      role={multiple ? 'group' : 'radiogroup'}
      aria-label={t(binary ? 'editor.questionType.trueFalse' : multiple ? 'editor.questionType.multipleChoice' : 'editor.questionType.singleChoice')}
      onKeyDown={onChoiceKeyDown}
      className={binary ? 'grid grid-cols-2 gap-2.5' : 'space-y-2.5'}
    >
      {multiple && <p className="text-xs text-muted-foreground">{t('batch.multiChoiceHint')}</p>}
      {items.map(({ key, content }, index) => {
        const checked = isSelected(key);
        return (
          <label
            key={key}
            className={cn(
              'ui-press group relative flex cursor-pointer rounded-xl border text-foreground transition-colors duration-150 motion-reduce:transition-none',
              'min-h-[max(var(--touch-target-size),52px)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background',
              binary ? 'items-center gap-2 px-2.5 py-2.5' : 'items-start gap-3 px-4 py-3',
              checked ? 'border-primary/70 bg-primary/[0.08]' : 'border-border/70 bg-card/60 hover:border-border hover:bg-foreground/[0.025]',
            )}
          >
            <input
              aria-describedby={group + '-' + index}
              className="sr-only"
              type={multiple ? 'checkbox' : 'radio'}
              data-practice-option
              name={group}
              value={key}
              checked={checked}
              onChange={() => onSelect(key)}
            />
            <span
              id={group + '-' + index}
              aria-hidden="true"
              className={cn(
                'flex h-6 w-6 shrink-0 items-center justify-center border font-mono text-xs font-medium transition-colors motion-reduce:transition-none',
                multiple ? 'rounded-md' : 'rounded-full',
                !binary && 'mt-0.5',
                checked
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background text-muted-foreground',
              )}
            >
              {binary ? index + 1 : key}
            </span>
            <div className="min-w-0 flex-1 self-center text-sm leading-relaxed [overflow-wrap:anywhere] [&_.katex]:leading-normal [&_.katex]:[font-size:1em]">
              {renderContent ? renderContent(content) : content}
            </div>
            <span aria-hidden="true" className="flex h-6 w-5 shrink-0 items-center justify-center self-center">
              {checked ? (
                <Check size={17} className="text-primary" weight="bold" />
              ) : !binary && showNumbers && index < 9 ? (
                <kbd className="hidden rounded border border-border/60 px-1 font-mono text-2xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none sm:inline-flex">
                  {index + 1}
                </kbd>
              ) : null}
            </span>
          </label>
        );
      })}
    </div>
  );
}
