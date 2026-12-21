import { rustTrim } from '../../../platform/util/portable.ts';
import type { QbankScope } from '../api.ts';

/** Keep the label readable in existing mastery and learner profile views. Only
 * identifiers supplied by the source and explicit metadata are dimensions.
 * Escape the delimiters, including in a bare tag pretending to be a key. */
function part(value: string): string {
  return value.replace(/[%〔〕，=]/gu, encodeURIComponent);
}

export function qbankConcept(questionId: string, tags: readonly string[], scope?: QbankScope) {
  const subjects = new Set<string>(), goals = new Set<string>();
  let label = '';
  for (const raw of tags) {
    const tag = rustTrim(raw);
    const meta = /^(subject|goal):(.*)$/isu.exec(tag);
    if (!meta) {
      if (!label) label = tag;
      continue;
    }
    const value = rustTrim(meta[2]!);
    if (value) (meta[1]!.toLowerCase() === 'subject' ? subjects : goals).add(value);
  }
  const examId = scope?.examId || null;
  const subject = subjects.size === 1 ? [...subjects][0]! : null;
  const goalId = scope?.goalId || (goals.size === 1 ? [...goals][0]! : null);
  const ambiguous = subjects.size > 1 || (!scope?.goalId && goals.size > 1);
  const dimensions: string[] = [];
  if (examId) dimensions.push('题库=' + part(examId));
  if (subject) dimensions.push('学科=' + part(subject));
  if (goalId) dimensions.push('目标=' + part(goalId));
  // Never resolve conflicting metadata by tag order.
  if (ambiguous || (!label && dimensions.length)) dimensions.push('题目=' + part(questionId));
  const conceptLabel = label || 'item:' + rustTrim(questionId);
  // Preserve intentionally unsourced legacy calls. Do not let a bare tag
  // impersonate a scoped key, even if copied verbatim from another exam.
  const conceptKey = dimensions.length
    ? part(conceptLabel) + '〔' + dimensions.join('，') + '〕'
    : conceptLabel.includes('〔') ? '〔标签=' + part(conceptLabel) + '〕' : conceptLabel;
  return { conceptKey, conceptLabel, subject, examId, goalId, ambiguous };
}

/** A missing subject on a scoped key must stay missing after a tag edit.
 * undefined identifies older unscoped keys, for which the legacy backfill applies. */
export function scopedSubject(key: string): string | null | undefined {
  const dimensions = /^[^〔〕]+〔((?:题库|学科|目标|题目)=[^〔〕]*)〕$/u.exec(key)?.[1];
  if (!dimensions) return undefined;
  const subject = dimensions.split('，').find(part => part.startsWith('学科='));
  if (!subject) return null;
  try { return decodeURIComponent(subject.slice(3)); } catch { return null; }
}
