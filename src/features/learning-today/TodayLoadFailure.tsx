import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import type { LearningSource } from './todayLearning';
import type { TodoCountFailure } from './todayTodoCount';

export type TodaySource = LearningSource | 'todos' | 'jobs';
const labels = {
  cards: 'cards_available', mistakes: 'mistakes_due', notes: 'notes_due', todos: 'todo_due', jobs: 'active_jobs',
};

export function useTodayFailures(learning: LearningSource[] | undefined, refresh: (retryOnly: boolean) => Promise<void>) {
  const [todo, reportTodoFailure] = useState<TodoCountFailure | null>(null);
  const failed: TodaySource[] = learning ?? [];
  const retry = async () => {
    await Promise.all([learning?.length ? refresh(true) : undefined, todo?.retry()]);
  };
  return { failed: todo ? [...failed, 'todos' as const] : failed, retry, reportTodoFailure };
}

export function TodayLoadFailure({ failed, retry }: {
  failed?: TodaySource[];
  retry: () => Promise<void>;
}) {
  const { t, i18n } = useTranslation(['data', 'common']);
  const [busy, setBusy] = useState(false);
  if (!failed?.length) return null;
  const sources = failed.map((key) => t(`today_center.${labels[key]}`)).join(i18n.language.startsWith('zh') ? '、' : ', ');
  return (
    <div role="status" aria-busy={busy} className="flex flex-wrap items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
      <span>{t('today_center.unavailable', { sources })}</span>
      <DsButton type="button" variant="ghost" size="sm" disabled={busy} onClick={async () => {
        setBusy(true);
        try { await retry(); } finally { setBusy(false); }
      }}>
        {t('common:retry')}
      </DsButton>
    </div>
  );
}
