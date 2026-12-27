import type { TFunction } from 'i18next';
import { formatAuthoringDraftSource } from '@/utils/qbankAttribution';
import type { PendingAuthoringDraftView } from '@/types/qbankGeneration';

export function pendingDraftLabel(t: TFunction, draft: PendingAuthoringDraftView) {
  const values = { count: draft.question_count, source: formatAuthoringDraftSource(t, draft) };
  return draft.origin === 'ai_generation'
    ? t('exam_sheet:aiGeneration.pendingDraftAttributed', values)
    : t('exam_sheet:uploader.pendingDraftAttributed', values);
}
