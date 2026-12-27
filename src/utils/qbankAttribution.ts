import type { TFunction } from 'i18next';
import type { AuthoringDraftAttribution } from '@/types/qbankGeneration';

export function formatAuthoringDraftSource(t: TFunction, { origin, attribution }: AuthoringDraftAttribution): string {
  const { topic, sources, knowledgePoints, basedOnExisting, model } = attribution;
  const separator = t('exam_sheet:aiGeneration.attributionListSeparator');
  const parts: string[] = [];
  if (topic) {
    const value = topic.length > 36 ? `${topic.slice(0, 36)}…` : topic;
    parts.push(t('exam_sheet:aiGeneration.attributionTopic', { value }));
  }
  if (sources.length) {
    const names = sources.slice(0, 2).join(separator);
    parts.push(sources.length > 2
      ? t('exam_sheet:aiGeneration.attributionSourcesMore', { names, count: sources.length })
      : t('exam_sheet:aiGeneration.attributionSources', { names }));
  }
  if (knowledgePoints.length) {
    const points = knowledgePoints.slice(0, 3).join(separator) + (knowledgePoints.length > 3 ? '…' : '');
    parts.push(t('exam_sheet:aiGeneration.attributionKnowledgePoints', { points }));
  }
  if (parts.length) return parts.join(' · ');
  if (basedOnExisting) return t('exam_sheet:aiGeneration.attributionBasedOnExisting');
  if (origin === 'chat_import') return t('exam_sheet:aiGeneration.attributionOriginChat');
  const base = origin === 'ai_generation'
    ? t('exam_sheet:aiGeneration.attributionOriginAi')
    : t('exam_sheet:aiGeneration.attributionOriginFile');
  return model ? `${base} · ${model}` : base;
}
