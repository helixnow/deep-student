import type { AnkiCard, CustomAnkiTemplate } from '@/types';
import { extractClozeIndices, focusClozeForIndex, hasValidCloze } from './cloze';

export type ReviewEditTemplate = Pick<CustomAnkiTemplate, 'fields' | 'note_type'>
  & Partial<Pick<CustomAnkiTemplate, 'front_template' | 'back_template'>>;

export interface EditableReviewCard {
  ankiCardId?: string;
  front: string;
  back: string;
  text?: string;
  tags?: string[];
  images?: string[];
  templateId?: string | null;
  extraFields?: Record<string, string>;
  isErrorCard?: boolean;
  errorContent?: string | null;
}

export interface ReviewCardEditValues {
  front: string;
  back: string;
}

export interface AppliedReviewCardEdit extends ReviewCardEditValues {
  text?: string;
  extraFields: Record<string, string>;
}

const FRONT_FIELD_ALIASES = [
  'front',
  'question',
  'word',
  'term',
  'name',
  'quote',
  'prompt',
];

const BACK_FIELD_ALIASES = [
  'back',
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

function normalizeFieldName(value: string): string {
  return value
    .trim()
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function findFieldByAlias(fields: readonly string[], aliases: readonly string[]): string | undefined {
  for (const alias of aliases) {
    const field = fields.find((candidate) => normalizeFieldName(candidate) === alias);
    if (field) return field;
  }
  return undefined;
}

function uniqueFieldNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  return names.filter((name) => {
    const normalized = normalizeFieldName(name);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function extraFieldValue(
  extraFields: Record<string, string> | undefined,
  fieldName: string,
): string | undefined {
  if (!extraFields) return undefined;
  const exact = extraFields[fieldName];
  if (typeof exact === 'string' && exact.trim()) return exact;
  const normalized = normalizeFieldName(fieldName);
  const match = Object.entries(extraFields).find(([key, value]) => (
    normalizeFieldName(key) === normalized && typeof value === 'string' && value.trim().length > 0
  ));
  return match?.[1];
}

function definedExtraFieldValue(
  extraFields: Record<string, string> | undefined,
  fieldName: string,
): string | undefined {
  if (!extraFields) return undefined;
  if (typeof extraFields[fieldName] === 'string') return extraFields[fieldName];
  const normalized = normalizeFieldName(fieldName);
  return Object.entries(extraFields).find(([key]) => normalizeFieldName(key) === normalized)?.[1];
}

// APKG stores Front/Back in the core columns on import. The field list
// still records whether those columns were part of the original note.
function hasImportedSides(fields?: Record<string, string>): boolean {
  if (!fields?._anki_fields) return false;
  try {
    const names: unknown = JSON.parse(fields._anki_fields);
    return Array.isArray(names) && names.includes('Front') && names.includes('Back');
  } catch {
    return false;
  }
}

export function isClozeReviewCard(
  card: EditableReviewCard,
  template?: ReviewEditTemplate | null,
): boolean {
  const noteType = template?.note_type?.trim().toLowerCase();
  if (noteType && noteType !== 'cloze') return false;
  const extraText = extraFieldValue(card.extraFields, 'Text');
  if (hasValidCloze(extraText) || hasValidCloze(card.text) || hasValidCloze(card.front)) return true;
  // Early versions allowed saving ordinary questions with a cloze template.
  return noteType === 'cloze' && card.extraFields?._source_origin !== 'manual'
    && !hasImportedSides(card.extraFields);
}

function resolvePrimaryFields(
  card: EditableReviewCard,
  template?: ReviewEditTemplate | null,
): { front: string; back: string; cloze: boolean; importedBasic?: boolean } {
  let templateFields = uniqueFieldNames(template?.fields ?? []);
  if (templateFields.length > 2 && template?.front_template && template.back_template) {
    // Our packages append generic mirrors. A model installed on first import
    // contains these fields too, even when it only displays Question/Step1.
    const markup = template.front_template + template.back_template;
    templateFields = templateFields.filter((name) => {
      if (name === 'Front') return /(?:\{\{[ #^/]*|:)\s*Front\s*\}\}/i.test(markup);
      if (name === 'Back') return /(?:\{\{[ #^/]*|:)\s*Back\s*\}\}/i.test(markup);
      return true;
    });
  }
  const extraFields = uniqueFieldNames(Object.keys(card.extraFields ?? {}));
  // A loaded template is authoritative. Legacy edits may have injected Front/Back into
  // extraFields even when the template actually renders Question/explanation.
  const fields = templateFields.length > 0 ? templateFields : extraFields;
  const cloze = isClozeReviewCard(card, template);
  if (cloze) {
    return {
      front: findFieldByAlias(fields, ['text']) ?? 'Text',
      back: findFieldByAlias(fields, ['extra', 'backextra']) ?? 'Extra',
      cloze: true,
    };
  }

  // APKG 导入时 Front/Back 已按卡片方向写入核心列，附加的 Source、Author 等
  // 是独立字段。拿它们作答案会在未改动就保存时也覆盖原答案。
  if (!card.templateId && !templateFields.length && hasImportedSides(card.extraFields)) {
    return { front: 'Front', back: 'Back', cloze: false, importedBasic: true };
  }
  if (template?.note_type?.toLowerCase() === 'cloze') {
    return { front: 'Front', back: 'Back', cloze: false };
  }

  const front = findFieldByAlias(fields, FRONT_FIELD_ALIASES)
    ?? template?.fields?.[0]
    ?? 'Front';
  const back = findFieldByAlias(fields, BACK_FIELD_ALIASES)
    ?? template?.fields?.find((field) => normalizeFieldName(field) !== normalizeFieldName(front))
    ?? 'Back';
  return { front, back, cloze: false };
}

function assignExtraField(
  extraFields: Record<string, string>,
  fieldName: string,
  value: string,
): void {
  const normalized = normalizeFieldName(fieldName);
  let hasCanonicalKey = false;
  for (const key of Object.keys(extraFields)) {
    if (normalizeFieldName(key) !== normalized) continue;
    extraFields[key] = value;
    if (key === fieldName) hasCanonicalKey = true;
  }
  if (!hasCanonicalKey) extraFields[fieldName] = value;
}

function firstNonBlank(...values: Array<string | undefined>): string {
  return values.find((value) => typeof value === 'string' && value.trim().length > 0) ?? '';
}

export function getReviewCardEditValues(
  card: EditableReviewCard,
  template?: ReviewEditTemplate | null,
): ReviewCardEditValues {
  const primary = resolvePrimaryFields(card, template);
  if (primary.importedBasic) return { front: card.front, back: card.back };
  const primaryBackValue = definedExtraFieldValue(card.extraFields, primary.back);
  return {
    front: firstNonBlank(
      extraFieldValue(card.extraFields, primary.front),
      primary.cloze ? card.text : undefined,
      card.front,
    ),
    back: primary.cloze
      ? (primaryBackValue !== undefined
        ? primaryBackValue
        : firstNonBlank(card.back, extraFieldValue(card.extraFields, 'Back')))
      : firstNonBlank(primaryBackValue, card.back),
  };
}

function parseClozeCardOrd(extraFields: Record<string, string>): number | null {
  const raw = definedExtraFieldValue(extraFields, 'AnkiCardOrd');
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const ord = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(ord) && ord >= 0 ? ord : null;
}

export function applyReviewCardEdit(
  card: EditableReviewCard,
  values: ReviewCardEditValues,
  template?: ReviewEditTemplate | null,
): AppliedReviewCardEdit {
  const primary = resolvePrimaryFields(card, template);
  const extraFields = { ...(card.extraFields ?? {}) };
  if (primary.importedBasic) {
    // 不再创建与导入笔记方向可能相反的镜像。旧版写入的镜像也不应盖过新卡面。
    delete extraFields.Front;
    delete extraFields.Back;
    return { ...values, ...(card.text !== undefined ? { text: card.text } : {}), extraFields };
  }
  assignExtraField(extraFields, primary.front, values.front);
  assignExtraField(extraFields, primary.back, values.back);

  let resolvedFront = values.front;
  if (primary.cloze) {
    // 清理旧版保存路径误写入的 Front/Back 镜像字段，保证 Text/Extra 为 Cloze 唯一权威源。
    for (const key of Object.keys(extraFields)) {
      const normalized = normalizeFieldName(key);
      if (normalized === 'front' || normalized === 'back') {
        delete extraFields[key];
      }
    }
    // 对多编号拆卡的 Cloze 兄弟卡，写回 `front`/`text` 时按自身 `AnkiCardOrd` 重新聚焦，
    // 确保各兄弟卡在内容去重唯一索引上保持互异，同时 `extraFields.Text` 保留完整多空原文。
    const ord = parseClozeCardOrd(extraFields);
    if (ord !== null) {
      const activeIndex = ord + 1;
      const indices = extractClozeIndices(values.front);
      if (indices.includes(activeIndex)) {
        resolvedFront = focusClozeForIndex(values.front, activeIndex);
      }
    }
  }

  return {
    front: resolvedFront,
    back: values.back,
    ...(primary.cloze ? { text: resolvedFront } : card.text !== undefined ? { text: card.text } : {}),
    extraFields,
  };
}

function setFallbackField(
  extraFields: Record<string, string>,
  fieldName: string,
  value: string | undefined,
): void {
  if (!value) return;
  const normalized = normalizeFieldName(fieldName);
  if (Object.keys(extraFields).some((key) => normalizeFieldName(key) === normalized)) return;
  extraFields[fieldName] = value;
}

export function normalizeReviewBackPunctuation(text: string): string {
  return text.replace(/[。.][ \t]*(?=；)/g, '');
}

// Manual cards only have two text inputs. Do not offer a model that requires
// multiple choices or other fields the student cannot fill in this editor.
export function acceptsManualCard(template: CustomAnkiTemplate, mode: 'basic' | 'cloze' | 'occlusion'): boolean {
  if (mode === 'occlusion' || template.is_active === false || !template.fields?.length) return false;
  const cloze = template.note_type?.toLowerCase() === 'cloze';
  if (cloze !== (mode === 'cloze')) return false;
  if (cloze) return template.fields.includes('Text');
  const primary = resolvePrimaryFields({ front: '', back: '' }, template);
  return template.fields.includes(primary.front) && template.fields.includes(primary.back)
    && primary.front !== primary.back
    && !Object.entries(template.field_extraction_rules ?? {}).some(([name, rule]) =>
      rule.is_required && name !== primary.front && name !== primary.back);
}

// Earlier manual notes (and packages exported from them) only stored Front/Back.
// A blank named field must not hide their text, but a populated field wins.
export function restoreLibraryTemplateFields<T extends AnkiCard>(
  card: T,
  template?: ReviewEditTemplate | null,
): T {
  if (!template?.fields?.length) return card;
  const fields = { ...card.fields, ...card.extra_fields };
  const editable = { ...card, extraFields: fields, templateId: card.template_id };
  if (template.note_type?.toLowerCase() === 'cloze') {
    return isClozeReviewCard(editable, template) ? card : { ...card, template_id: null };
  }
  if (fields._anki_reversed === '1') return card;
  const hasSides = fields._source_origin === 'manual' || hasImportedSides(fields);
  const primary = resolvePrimaryFields(editable, template);
  if (primary.front === primary.back) return card;
  for (const side of ['front', 'back'] as const) {
    const field = primary[side];
    if (!template.fields.includes(field) || extraFieldValue(fields, field) || !card[side]?.trim()) continue;
    if (!hasSides && fields[side === 'front' ? 'Front' : 'Back'] !== card[side]) continue;
    assignExtraField(fields, field, card[side]);
  }
  return { ...card, fields, extra_fields: fields };
}

export function toRenderableReviewCard(card: EditableReviewCard, template?: ReviewEditTemplate | null): AnkiCard {
  const extraFields = { ...(card.extraFields ?? {}) };
  const back = normalizeReviewBackPunctuation(card.back);
  for (const [field, value] of Object.entries(extraFields)) {
    if (BACK_FIELD_ALIASES.includes(normalizeFieldName(field))) {
      extraFields[field] = normalizeReviewBackPunctuation(value);
    }
  }
  const rendered = restoreLibraryTemplateFields({
    id: card.ankiCardId,
    front: card.front,
    back,
    text: card.text,
    tags: [...(card.tags ?? [])],
    images: [...(card.images ?? [])],
    fields: { ...extraFields },
    extra_fields: extraFields,
    template_id: card.templateId ?? null,
    is_error_card: card.isErrorCard ?? false,
    error_content: card.errorContent ?? null,
  }, template);
  setFallbackField(rendered.extra_fields, 'Front', card.front);
  setFallbackField(rendered.extra_fields, 'Back', back);
  setFallbackField(rendered.extra_fields, 'Text', card.text);
  return { ...rendered, fields: { ...rendered.extra_fields } };
}
