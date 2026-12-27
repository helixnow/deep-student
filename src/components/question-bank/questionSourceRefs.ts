import type { Question } from '@/api/questionBankApi';
import type { QuestionSourceRef } from '../QuestionSourceViewer';

type QuestionWithSourceRefs = Question & {
  source_refs?: QuestionSourceRef[] | null;
  answer_source_refs?: QuestionSourceRef[] | null;
};

function parseSourceRefJson(raw: string | null | undefined): {
  sourceRefs: QuestionSourceRef[];
  answerSourceRefs: QuestionSourceRef[];
} {
  if (!raw?.trim()) return { sourceRefs: [], answerSourceRefs: [] };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const sourceRefs = parsed.source_refs ?? parsed.sourceRefs;
    const answerSourceRefs = parsed.answer_source_refs ?? parsed.answerSourceRefs;
    return {
      sourceRefs: Array.isArray(sourceRefs) ? (sourceRefs as QuestionSourceRef[]) : [],
      answerSourceRefs: Array.isArray(answerSourceRefs)
        ? (answerSourceRefs as QuestionSourceRef[])
        : [],
    };
  } catch {
    // `sourceRef` also carries legacy non-provenance JSON; ignore unparseable values.
    return { sourceRefs: [], answerSourceRefs: [] };
  }
}

export function getQuestionSourceRefs(question: Question | null): {
  sourceRefs: QuestionSourceRef[];
  answerSourceRefs: QuestionSourceRef[];
} {
  const source = question as QuestionWithSourceRefs | null;
  const stems = source?.sourceRefs ?? source?.source_refs;
  const answers = source?.answerSourceRefs ?? source?.answer_source_refs;
  const serialized = parseSourceRefJson(source?.sourceRef);
  return {
    sourceRefs: stems?.length ? stems : serialized.sourceRefs,
    answerSourceRefs: answers?.length ? answers : serialized.answerSourceRefs,
  };
}
