import React from 'react';
import { Eye } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';

export function QuestionEntryGuide({ id, count, filtered }: {
  id: string;
  count: number;
  filtered: boolean;
}) {
  const { t } = useTranslation('practice');
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2.5 py-1.5 text-xs text-muted-foreground">
      <span id={id}>
        {t(filtered ? 'questionBank.practiceFilteredHint' : 'questionBank.practiceAllHint', { count })}
      </span>
      <span className="inline-flex items-center gap-1">
        <Eye size={14} aria-hidden />
        {t('questionBank.viewAnswerOnly')}
      </span>
    </div>
  );
}

/** Keep browsing outside the practice target so keyboard and touch activation cannot start a session. */
export function QuestionEntry({ children, layout, onViewAnswer }: {
  children: React.ReactNode;
  layout: 'grid' | 'list';
  onViewAnswer?: () => void;
}) {
  const { t } = useTranslation('learningHub');
  if (!onViewAnswer) return <>{children}</>;

  const card = layout === 'grid';
  const label = t('exam.library.viewAnswer');
  return (
    <div className={card ? 'flex min-w-0 flex-col gap-1' : 'flex min-w-0 items-center gap-1'}>
      {children}
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly={!card}
        aria-label={label}
        title={label}
        onClick={onViewAnswer}
        className="text-muted-foreground hover:text-foreground"
      >
        <Eye size={16} aria-hidden />
        {card && label}
      </DsButton>
    </div>
  );
}
