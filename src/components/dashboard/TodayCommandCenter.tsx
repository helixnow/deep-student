import React from 'react';
import { useTranslation } from 'react-i18next';
import { Skeleton } from '@/components/ui/shad/Skeleton';

export function TodayCommandCenterSkeleton() {
  const { t } = useTranslation('data');
  return (
    <div className="mb-6" data-testid="today-command-center-skeleton" role="status" aria-busy="true">
      <div className="mb-2 flex items-baseline gap-2">
        <h2 className="text-base font-semibold text-foreground">{t('today_center.title')}</h2>
      </div>
      <div className="flex flex-wrap gap-3">
        {[0, 1, 2, 3, 4].map((idx) => (
          <div
            key={idx}
            className="flex min-w-[180px] flex-1 items-center gap-3 rounded-lg border border-border bg-card px-4 py-3"
          >
            <Skeleton className="h-9 w-9 shrink-0 rounded-md bg-foreground/10" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-3 w-16 rounded bg-foreground/10" />
              <Skeleton className="h-5 w-10 rounded bg-foreground/[0.08]" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

interface TodayCommandCenterViewProps {
  nothingToDo: boolean;
  header: React.ReactNode;
  notice: React.ReactNode;
  row: React.ReactNode;
  below: React.ReactNode;
}

export const TodayCommandCenterView: React.FC<TodayCommandCenterViewProps> = ({
  nothingToDo, header, notice, row, below,
}) => {
  const { t } = useTranslation('data');
  return (
    <div className="mb-6">
      <div className="mb-2 flex items-baseline gap-2">
        <h2 className="text-[15px] font-semibold text-foreground">{t('today_center.title')}</h2>
        {nothingToDo && (
          <span className="text-[12px] text-muted-foreground/60">{t('today_center.all_clear')}</span>
        )}
        {header}
      </div>
      {notice}
      <div className="flex flex-wrap gap-3">{row}</div>
      {below}
    </div>
  );
};
