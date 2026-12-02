// Rust: chatanki_executor.rs:12476–12636 工具输出里的卡片投影与分页。
import type { AnkiCard } from '../api.ts';

export type ChatAnkiCardsFilter = 'all' | 'error_only' | 'edited_only';

export const CHATANKI_CARD_FIELD_LIMIT = 2_000;

const GUID_VALUE = /^(?:urn:uuid:)?(?:\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32})$/i;
const GUID_FIELD = /^(?:(?:anki|note|card)?guid|uuid)$/;
const ANSWER_FIELDS = ['definition', 'meaning', 'answer', 'translation', 'back'];
const ANKI_METADATA_FIELD = /^anki(?:(?:note|card|deck|model)id|cardord|modelname)$/;
const URL_VALUE = /^(?:[a-z][a-z\d+.-]*:\/\/|mailto:|data:|www\.)\S+$/i;
const NUMERIC_VALUE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function readableBack(card: AnkiCard): string {
  const back = card.back.trim();
  if (back && !GUID_VALUE.test(back) && !Object.entries(card.extra_fields).some(([key, value]) =>
    GUID_FIELD.test(key.trim().toLowerCase()) && value.trim() === back)) return card.back;

  const front = card.front.trim();
  const fields = Object.entries(card.extra_fields).filter(([, value]) => {
    const text = value.trim();
    return text !== '' && text !== front && text !== back && !GUID_VALUE.test(text);
  });
  for (const name of ANSWER_FIELDS) {
    const preferred = fields.find(([key]) => key.trim().toLowerCase() === name);
    if (preferred !== undefined) return preferred[1];
  }
  const fallback = fields.find(([key, value]) => {
    const field = key.trim().toLowerCase();
    const text = value.trim();
    return field !== 'id' && !GUID_FIELD.test(field) && !ANKI_METADATA_FIELD.test(field)
      && !URL_VALUE.test(text) && !NUMERIC_VALUE.test(text);
  });
  return fallback?.[1] ?? card.back;
}

function safeTruncateChars(value: string, maxChars: number): string {
  const chars = [...value];
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join('');
}

function truncateCardField(
  value: string, path: string, truncatedFields: string[],
): string {
  if ([...value].length <= CHATANKI_CARD_FIELD_LIMIT) return value;
  truncatedFields.push(path);
  return safeTruncateChars(value, CHATANKI_CARD_FIELD_LIMIT);
}

/** get_cards / library 的卡片投影：长字段按 2000 字符截断并报告路径。 */
export function convertCardForTool(
  card: AnkiCard, index: number | null,
): Record<string, unknown> {
  const truncatedFields: string[] = [];
  const front = truncateCardField(card.front, 'front', truncatedFields);
  const back = truncateCardField(readableBack(card), 'back', truncatedFields);
  const text = card.text === null
    ? null
    : truncateCardField(card.text, 'text', truncatedFields);
  const tags = card.tags.map((value, tagIndex) =>
    truncateCardField(value, `tags[${tagIndex}]`, truncatedFields));
  const extraFields: Record<string, string> = {};
  for (const [key, value] of Object.entries(card.extra_fields)) {
    Object.defineProperty(extraFields, key, {
      value: truncateCardField(value, `extraFields.${key}`, truncatedFields),
      enumerable: true, writable: true, configurable: true,
    });
  }
  const errorContent = card.error_content === null
    ? null
    : truncateCardField(card.error_content, 'errorContent', truncatedFields);
  return {
    id: card.id,
    index,
    front,
    back,
    text,
    tags,
    templateId: card.template_id ?? null,
    extraFields,
    isErrorCard: card.is_error_card,
    errorContent,
    updatedAt: card.updated_at,
    version: card.updated_at,
    truncated: truncatedFields.length > 0,
    truncatedFields,
  };
}

export interface ChatAnkiCardsPage {
  total: number;
  items: Array<Record<string, unknown>>;
}

/** 先过滤再分页；index 是过滤前 1-based 位置。 */
export function selectChatankiCardsPage(
  cards: readonly AnkiCard[], filter: ChatAnkiCardsFilter, page: number, pageSize: number,
): ChatAnkiCardsPage {
  const filtered: Array<{ index: number; card: AnkiCard }> = [];
  cards.forEach((card, position) => {
    const keep = filter === 'all'
      || (filter === 'error_only' && card.is_error_card)
      || (filter === 'edited_only' && card.updated_at !== card.created_at);
    if (keep) filtered.push({ index: position + 1, card });
  });
  const offset = Math.max(page - 1, 0) * pageSize;
  return {
    total: filtered.length,
    items: filtered.slice(offset, offset + pageSize)
      .map(({ index, card }) => convertCardForTool(card, index)),
  };
}
