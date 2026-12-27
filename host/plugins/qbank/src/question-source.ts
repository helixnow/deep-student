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

// A column missing at dispatch can be a legacy record. Losing a column
// after dispatch invalidates the result even if the remaining data matches.
export function lostSnapshotColumn(sent: SubmissionSnapshot | null, current: SubmissionSnapshot | null): boolean {
  return (sent?.question_snapshot_json != null && current?.question_snapshot_json == null) ||
    (sent?.material_snapshot_json != null && current?.material_snapshot_json == null);
}

// Single-answer submissions wrap materials in an object. Practice submissions
// store the array directly. Rows predating snapshots still use the latest-ID guard.
export function matchesSubmissionSource(question: Question, snapshot: SubmissionSnapshot | null,
  fallbackMaterials?: Question['materials']): boolean {
  if (!snapshot) return true;
  try {
    // The two columns can sync independently. Validate whichever parts will enter the prompt.
    const original = snapshot.question_snapshot_json === null ? question : JSON.parse(snapshot.question_snapshot_json);
    if (snapshot.material_snapshot_json === null) {
      const source = fallbackMaterials && original && !Object.hasOwn(original, 'materials')
        ? { ...original, materials: fallbackMaterials } : original;
      return practiceSource(question, source) !== null;
    }
    const context = JSON.parse(snapshot.material_snapshot_json);
    if (context !== null && typeof context !== 'object') return false;
    const materials = Array.isArray(context) ? context : context?.materials ?? [];
    return practiceSource(question, { ...original, materials }) !== null;
  } catch {
    return false;
  }
}
