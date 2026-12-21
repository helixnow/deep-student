import { dbJsonEquals, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { Question } from '../api.ts';
import type { SubmissionSnapshot } from '../../vfs-repos/api.ts';

// A saved paper owns its original mark. Only write it to the live bank
// while it still asks the same question. Metadata and later attempts can
// change updated_at without changing what the learner actually answered.
export function practiceSource(live: Question | null, original: Question | undefined): Question | null {
  if (!live || !original || original.id !== live.id || original.exam_id !== live.exam_id ||
      original.content !== live.content || original.question_type !== live.question_type ||
      original.answer !== live.answer) return null;
  const imageRefs = (images: Question['images']) => (images ?? []).map(image =>
    [image.hash || image.id, image.role ?? null]);
  const inputs = (q: Question) => [
    (q.options ?? []).map(option => [option.key, option.content]),
    (q.structured_data ?? null) as DbJson,
    imageRefs(q.images),
    (q.materials ?? []).map(material => [material.content, imageRefs(material.images)]),
  ];
  return dbJsonEquals(inputs(live), inputs(original)) ? live : null;
}

// Single-answer submissions wrap materials in an object. Practice submissions
// store the array directly. Rows predating snapshots still use the latest-ID guard.
export function matchesSubmissionSource(question: Question, snapshot: SubmissionSnapshot | null): boolean {
  if (!snapshot?.question_snapshot_json) return true;
  try {
    const original = JSON.parse(snapshot.question_snapshot_json);
    const context = snapshot.material_snapshot_json ? JSON.parse(snapshot.material_snapshot_json) : null;
    const materials = Array.isArray(context) ? context : context?.materials;
    return practiceSource(question, { ...original, materials: materials ?? original.materials }) !== null;
  } catch {
    return false;
  }
}
