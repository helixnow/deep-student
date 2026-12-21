import type { Question, QuestionImage } from '@/api/questionBankApi';
import type { Question as StoredQuestion } from '@/stores/questionBankStore';

function imageRefs(images?: QuestionImage[]) {
  return (images ?? []).map(image => [image.hash || image.id, image.role ?? null]);
}

// Structured answer objects can be serialized in a different key order.
// Keep array order intact, especially for matching pairs and ordering questions.
function orderedFields(_key: string, value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
}

// The saved source_available flag describes submission time. Recheck the same
// inputs as the host before combining a historical result with live bank data.
export function matchesPracticeSource(question: Question, examId: string, live: StoredQuestion | null): live is StoredQuestion {
  if (!live || live.id !== question.id || live.exam_id !== examId ||
      live.content !== question.content || live.question_type !== question.questionType ||
      (live.answer ?? '') !== (question.answer ?? '')) return false;
  const inputs = (item: Question | StoredQuestion) => JSON.stringify([
    (item.options ?? []).map(option => [option.key, option.content]),
    item.structured_data ?? null,
    imageRefs(item.images),
    (item.materials ?? []).map(material => [material.content, imageRefs(material.images)]),
  ], orderedFields);
  return inputs(live) === inputs(question);
}
