/**
 * Learning-signal ingestion helpers extracted from `LocalMemoryProvider`.
 *
 * Maps structured learning signals (`chat_correction`, `essay_graded`,
 * `study_artifact_friction`) onto L1 HardRules and L2 LearnerProfile updates.
 */
import { emptyProfileUpdate } from './learner-profile.ts';
import type { LearningSignal, LocalMemoryProviderHost } from './provider-types.ts';
import { clipChars } from './provider-kernel.ts';

const EN_ESSAY_DIMENSION_MAP: Record<string, string> = {
  '创意与表达': 'Creativity & Expression',
  '内容完整': 'Content Completeness',
  '语言规范': 'Language Conventions',
  '内容': 'Content',
  '结构': 'Structure',
  '语言': 'Language',
  '中心立意': 'Central Thesis',
  '论证充实': 'Evidence & Reasoning',
  '结构严谨': 'Structural Coherence',
  '语言文采': 'Language & Style',
  '内容切题': 'Task Relevance',
};

function localizeEssayDimensionName(name: string, useEnglish: boolean): string {
  const trimmed = name.trim();
  if (!useEnglish) return trimmed;
  return EN_ESSAY_DIMENSION_MAP[trimmed] ?? trimmed;
}

export function ingestLearningSignal(host: LocalMemoryProviderHost, signal: LearningSignal): void {
  if (signal.kind === 'chat_correction') {
    const text = signal.ruleOrFeedback.trim();
    if (text === '') return;
    try {
      host.upsertHardRule(
        {
          instruction: text,
          scope: signal.subject ? `subject:${signal.subject}` : 'global',
          origin: 'chat_correction',
          pinned: false,
        },
        {
          source: 'auto_extract',
          sessionId: signal.sessionId,
          reason: '对话显式纠偏沉淀至 L1 硬规则',
          limitPolicy: 'enforce',
        },
      );
    } catch (error) {
      host.warn(`[MemoryProvider] ingestSignal(chat_correction) failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }

  if (signal.kind === 'essay_graded') {
    const today = new Date().toISOString().slice(0, 10);
    const useEnglish = (signal.locale ?? '').trim().toLowerCase().startsWith('en');
    const weakDims = signal.rubricDimensions.filter(d => d.maxScore > 0 && d.score / d.maxScore < 0.65);
    if (weakDims.length === 0) return;
    const update = emptyProfileUpdate();
    for (const dim of weakDims) {
      const pct = Math.round((dim.score / dim.maxScore) * 100);
      const detail = dim.recurringIssue?.trim()
        || (useEnglish
          ? `Score ${dim.score}/${dim.maxScore} (${pct}%)`
          : `得分 ${dim.score}/${dim.maxScore} (${pct}%)`);
      update.weak_points_add.push({
        subject: signal.examType.trim() || (useEnglish ? 'Essay' : '作文'),
        knowledge_point: localizeEssayDimensionName(dim.name, useEnglish),
        error_pattern: `[essay] ${clipChars(detail, 120)}`,
        evidence_count: 1,
        last_seen: today,
        source: 'essay',
      });
    }
    try {
      host.applyProfileUpdate(update, {
        source: 'auto_extract',
        sessionId: null,
        reason: useEnglish
          ? `Essay rubric weak-dimension ingestion (${signal.examType})`
          : `作文批改低分维度沉淀 (${signal.examType})`,
        limitPolicy: 'enforce',
      });
    } catch (error) {
      host.warn(`[MemoryProvider] ingestSignal(essay_graded) failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }

  if (signal.kind === 'study_artifact_friction') {
    const concept = signal.concept.trim();
    const detail = signal.detail.trim();
    if (!concept || !detail) return;
    const today = new Date().toISOString().slice(0, 10);
    const update = emptyProfileUpdate();
    update.weak_points_add.push({
      subject: signal.source.toUpperCase(),
      knowledge_point: concept,
      error_pattern: `[${signal.source}] ${clipChars(detail, 120)}`,
      evidence_count: 1,
      last_seen: today,
      source: signal.source,
    });
    try {
      host.applyProfileUpdate(update, {
        source: 'auto_extract',
        sessionId: null,
        reason: `学习资料高频卡点沉淀 (${signal.source})`,
        limitPolicy: 'enforce',
      });
    } catch (error) {
      host.warn(`[MemoryProvider] ingestSignal(study_artifact_friction) failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
