import i18n from '@/i18n';
import { mergeNotePropEdits } from './notePropEdits';

/** Stored as string values in DSTU metadata.props; no inference from legacy keys. */
export const LEARNING_PROP_KEYS = {
  course: 'study_course',
  chapter: 'study_chapter',
  mastery: 'study_mastery',
  reviewDate: 'study_review_date',
} as const;

export const MASTERY_STATES = ['unstarted', 'learning', 'needs-review', 'mastered'] as const;
export type MasteryState = typeof MASTERY_STATES[number];
export interface NoteLearningProps {
  course?: string;
  chapter?: string;
  mastery?: MasteryState;
  /** Local calendar date, YYYY-MM-DD; never converted to UTC. */
  reviewDate?: string;
}
export type LearningField = keyof NoteLearningProps;

export interface LearningPropMapping {
  sourceKey: string;
  field: LearningField;
  /** Explicit user choice; especially necessary for legacy status/date values. */
  value: string;
}
export interface LearningPropMappingPreview {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  mappings: readonly LearningPropMapping[];
}
/** Copy selected legacy values. Original keys and all unknown values remain untouched. */
export function previewLearningPropMapping(props: Record<string, unknown>, mappings: readonly LearningPropMapping[]): LearningPropMappingPreview {
  const fields = new Set<LearningField>();
  const changes: Partial<Record<LearningField, string>> = {};
  for (const mapping of mappings) {
    if (!Object.hasOwn(props, mapping.sourceKey) || fields.has(mapping.field) || !isLearningPropValue(mapping.field, mapping.value)) {
      throw new Error(i18n.t('notes:learning.mapping.invalid', { defaultValue: '请选择已有属性与有效的目标值。' }));
    }
    fields.add(mapping.field);
    changes[mapping.field] = mapping.value;
  }
  return { before: { ...props }, after: updateNoteLearningProps(props, changes), mappings: mappings.map((item) => ({ ...item })) };
}
export function applyLearningPropMapping(current: Record<string, unknown>, preview: LearningPropMappingPreview): Record<string, unknown> {
  for (const { sourceKey } of preview.mappings) {
    if (!Object.hasOwn(current, sourceKey) || !Object.is(current[sourceKey], preview.before[sourceKey])) {
      throw new Error(i18n.t('notes:learning.errors.concurrent_edit', { key: sourceKey }));
    }
  }
  return mergeNotePropEdits(preview.before, preview.after, current);
}
/** Undo only this mapping's changes; concurrent unrelated edits survive. */
export function undoLearningPropMapping(current: Record<string, unknown>, preview: LearningPropMappingPreview): Record<string, unknown> {
  return mergeNotePropEdits(preview.after, preview.before, current);
}

export function localCalendarDate(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export const COURSE_BASE_REVIEW_INTERVALS = [1, 3, 7, 30] as const;
export type CourseBaseReviewInterval = typeof COURSE_BASE_REVIEW_INTERVALS[number];

/** Advance or offset a local calendar date by N days without UTC drift. */
export function addLocalCalendarDays(baseDate: Date, days: number): string {
  const next = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + days);
  return localCalendarDate(next);
}

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  return year > 0 && date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

export function isLearningPropValue(field: LearningField, raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return false;
  if (field === 'mastery') return MASTERY_STATES.includes(raw as MasteryState);
  if (field === 'reviewDate') return isCalendarDate(raw);
  return true;
}

export function readNoteLearningProps(props: Record<string, unknown>): NoteLearningProps {
  const result: Record<string, string> = {};
  for (const field of Object.keys(LEARNING_PROP_KEYS) as LearningField[]) {
    const raw = props[LEARNING_PROP_KEYS[field]];
    if (isLearningPropValue(field, raw)) result[field] = raw as string;
  }
  return result as NoteLearningProps;
}

/** Only explicitly edited fields change; unknown keys and invalid old values survive. */
export function updateNoteLearningProps(
  props: Record<string, unknown>,
  changes: Partial<Record<LearningField, string>>,
): Record<string, unknown> {
  const next = { ...props };
  for (const field of Object.keys(changes) as LearningField[]) {
    const value = changes[field] ?? '';
    if (value !== '' && !isLearningPropValue(field, value)) throw new Error(i18n.t('notes:learning.errors.invalid_value'));
    const key = LEARNING_PROP_KEYS[field];
    if (Object.keys(next).some((existing) => existing !== key && existing.trim().toLowerCase() === key)) {
      throw new Error(i18n.t('notes:learning.errors.legacy_key_conflict', { key }));
    }
    if (value === '') delete next[key];
    else next[key] = value;
  }
  if (Object.keys(next).length > 32 && Object.keys(next).length > Object.keys(props).length) {
    throw new Error(i18n.t('notes:learning.errors.too_many'));
  }
  return next;
}

export type NoteLearningView = 'list' | 'status' | 'review';
export interface LearningViewNote {
  id: string;
  name: string;
  type: string;
  metadata?: Record<string, unknown>;
}

export function learningPropsFromMetadata(metadata?: Record<string, unknown>): Record<string, unknown> {
  const props = metadata?.props;
  return props && typeof props === 'object' && !Array.isArray(props) ? props as Record<string, unknown> : {};
}

/** Scalar props and tags affect the explorer even when the title/path did not change. */
export function sameNoteLearningMetadata(left?: Record<string, unknown>, right?: Record<string, unknown>): boolean {
  const a = learningPropsFromMetadata(left);
  const b = learningPropsFromMetadata(right);
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length || keys.some((key) => !Object.hasOwn(b, key) || !Object.is(a[key], b[key]))) return false;
  const aTags = Array.isArray(left?.tags) ? left.tags : [];
  const bTags = Array.isArray(right?.tags) ? right.tags : [];
  return aTags.length === bTags.length && aTags.every((tag, index) => tag === bTags[index]);
}

/** Both review ranges include overdue notes. Today stops at the end of the current local day. */
export function selectLearningViewNotes<T extends LearningViewNote>(
  notes: readonly T[], view: NoteLearningView | 'due', now = new Date(),
): T[] {
  const isReview = view === 'review' || view === 'due';
  const through = addLocalCalendarDays(now, view === 'due' ? 0 : 7);
  return notes.filter((note) => {
    if (note.type !== 'note') return false;
    if (!isReview) return true;
    const { reviewDate } = readNoteLearningProps(learningPropsFromMetadata(note.metadata));
    return Boolean(reviewDate && reviewDate <= through);
  }).sort((a, b) => {
    const left = readNoteLearningProps(learningPropsFromMetadata(a.metadata));
    const right = readNoteLearningProps(learningPropsFromMetadata(b.metadata));
    if (isReview) return left.reviewDate!.localeCompare(right.reviewDate!) || a.name.localeCompare(b.name);
    return a.name.localeCompare(b.name);
  });
}

export type InferredNotePropKind = 'empty' | 'boolean' | 'number' | 'date' | 'string';

export type InferredNotePropValue =
  | { kind: 'empty'; raw: string }
  | { kind: 'boolean'; value: boolean; raw: string }
  | { kind: 'number'; value: number; raw: string }
  | { kind: 'date'; value: string; raw: string }
  | { kind: 'string'; value: string; raw: string };

const CANONICAL_NUMBER_PATTERN = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const LEARNING_KEY_LOWER_SET = new Set<string>(
  Object.values(LEARNING_PROP_KEYS).map((key) => key.toLowerCase()),
);

/** Infer typed scalar semantics from loose metadata.props values for sorting and filtering. */
export function inferNotePropValue(raw: unknown): InferredNotePropValue {
  if (raw == null) return { kind: 'empty', raw: '' };
  if (typeof raw === 'boolean') return { kind: 'boolean', value: raw, raw: String(raw) };
  if (typeof raw === 'number') {
    return Number.isFinite(raw)
      ? { kind: 'number', value: raw, raw: String(raw) }
      : { kind: 'empty', raw: '' };
  }
  if (typeof raw !== 'string') {
    const text = String(raw).trim();
    return text ? { kind: 'string', value: text, raw: text } : { kind: 'empty', raw: '' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'empty', raw: '' };
  const lower = trimmed.toLowerCase();
  if (lower === 'true' || lower === 'false') {
    return { kind: 'boolean', value: lower === 'true', raw: trimmed };
  }
  if (isCalendarDate(trimmed)) {
    return { kind: 'date', value: trimmed, raw: trimmed };
  }
  if (CANONICAL_NUMBER_PATTERN.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return { kind: 'number', value: parsed, raw: trimmed };
    }
  }
  return { kind: 'string', value: trimmed, raw: trimmed };
}

const INFERRED_KIND_ORDER: Record<Exclude<InferredNotePropKind, 'empty'>, number> = {
  boolean: 0,
  number: 1,
  date: 2,
  string: 3,
};

/**
 * Compare two custom property values with type-aware semantics.
 * Empty values always sort after populated values regardless of sort direction when `emptyLast` is true.
 */
export function compareInferredNotePropValues(
  left: unknown,
  right: unknown,
  options: { direction?: 'asc' | 'desc'; locale?: string; emptyLast?: boolean } = {},
): number {
  const { direction = 'asc', locale, emptyLast = true } = options;
  const a = inferNotePropValue(left);
  const b = inferNotePropValue(right);
  if (a.kind === 'empty' && b.kind === 'empty') return 0;
  if (a.kind === 'empty') return emptyLast ? 1 : direction === 'asc' ? 1 : -1;
  if (b.kind === 'empty') return emptyLast ? -1 : direction === 'asc' ? -1 : 1;

  let base = 0;
  if (a.kind === b.kind) {
    if (a.kind === 'boolean' && b.kind === 'boolean') {
      base = Number(a.value) - Number(b.value);
    } else if (a.kind === 'number' && b.kind === 'number') {
      base = a.value - b.value;
    } else if (a.kind === 'date' && b.kind === 'date') {
      base = a.value.localeCompare(b.value);
    } else {
      base = a.raw.localeCompare(b.raw, locale, { numeric: true, sensitivity: 'base' });
    }
  } else {
    base = INFERRED_KIND_ORDER[a.kind] - INFERRED_KIND_ORDER[b.kind];
  }
  return direction === 'asc' ? base : -base;
}

/** Extract user-defined custom properties, hiding `_` internal keys and built-in learning fields. */
export function extractUserCustomProps(props: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(props)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || trimmedKey.startsWith('_')) continue;
    if (LEARNING_KEY_LOWER_SET.has(trimmedKey.toLowerCase())) continue;
    if (raw == null) continue;
    const text = String(raw);
    if (text.trim().length > 0) {
      out[trimmedKey] = text;
    }
  }
  return out;
}
