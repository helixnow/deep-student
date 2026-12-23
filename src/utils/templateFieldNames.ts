import { isInternalCardField } from './isInternalCardField';

export function normalizeFieldName(value: string): string {
  return value.trim().normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

const FRONT_FIELD_ALIASES = [
  'front',
  '正面',
  '问题',
  'question',
  'word',
  'term',
  'name',
  'quote',
  'prompt',
];

export const BACK_FIELD_ALIASES = [
  'back',
  '背面',
  '答案',
  'backdetail',
  'answer',
  'explanation',
  'definition',
  'extra',
  'desc',
  'description',
  'expl',
  'detail',
  'formula',
  'author',
  'source',
];

export function findFieldByAlias(fields: readonly string[], aliases: readonly string[]): string | undefined {
  for (const alias of aliases) {
    const field = fields.find((candidate) => normalizeFieldName(candidate) === alias);
    if (field) return field;
  }
  return undefined;
}

export function namedCardSides(fields: readonly string[]) {
  return {
    question: findFieldByAlias(fields, FRONT_FIELD_ALIASES),
    answer: findFieldByAlias(fields, BACK_FIELD_ALIASES),
  };
}

/** Exact keys, including blank values, win. A legacy alias must have a single
 * possible source and target. Null means ambiguous, undefined means absent. */
export function resolveTemplateFieldKey(
  fields: Record<string, unknown>,
  name: string,
  declared: readonly string[] = [],
): string | null | undefined {
  if (Object.hasOwn(fields, name)) return name;
  const normalized = normalizeFieldName(name);
  if (!normalized) return undefined;
  const internal = isInternalCardField(name);
  const matches = (key: string) => isInternalCardField(key) === internal && normalizeFieldName(key) === normalized;
  const candidates = Object.keys(fields).filter(matches);
  if (candidates.length === 0) return undefined;
  if (candidates.length > 1 || declared.some((key) => key !== name && matches(key))) return null;
  return candidates[0];
}
