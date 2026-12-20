/**
 * 卡片在列表里的显示标题 / 摘要（卡片库、今日「接下来」共用）。
 *
 * 生成时 front 列可能落在模板的辅助字段上（选择题正面成了「高等数学」、蓝图模板成了
 * 「LMT-01」），填空卡的 front 则是带 {{cN::…}} 的原文。列表要的是真正的题面与答案：
 * 先按语义字段取值，再回退 front/back，填空标记统一折叠为「[…]」。
 */
const FRONT_FIELD_KEYS = ['question', 'term', 'word', 'name', 'symbol', 'title', 'text', 'front'];
const BACK_FIELD_KEYS = ['answer', 'definition', 'explanation', 'expl', 'detail', 'backdetail', 'meaning', 'extra', 'back'];
const CLOZE_PATTERN = /\{\{c([1-9]\d*)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g;

export interface DisplayableCard {
  template_id?: string | null;
  front?: string | null;
  back?: string | null;
  text?: string | null;
  fields?: Record<string, string> | null;
  extra_fields?: Record<string, string> | null;
  extraFields?: Record<string, string> | null;
}

function resolveCardClozeOrdinal(card: DisplayableCard): number | null {
  const raw =
    card.extraFields?.AnkiCardOrd
    ?? card.extra_fields?.AnkiCardOrd
    ?? card.fields?.AnkiCardOrd;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const ord = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(ord) && ord >= 0 ? ord + 1 : null;
}

/** 列表里遮住填空答案，避免标题直接剧透；若指定 activeOrdinal，则只遮当前编号 */
export function collapseCloze(value: string, activeOrdinal?: number | null): string {
  const hasTarget = typeof activeOrdinal === 'number' && Number.isInteger(activeOrdinal) && activeOrdinal >= 1;
  return value.replace(CLOZE_PATTERN, (_match, indexStr: string, answer: string) => {
    if (hasTarget && Number(indexStr) !== activeOrdinal) return answer;
    return '[…]';
  });
}

function hasClozeSyntax(value: string): boolean {
  CLOZE_PATTERN.lastIndex = 0;
  return CLOZE_PATTERN.test(value);
}

function pickField(card: DisplayableCard, keys: string[]): string {
  const merged: Record<string, unknown> = {
    ...(card.fields ?? {}),
    ...(card.extra_fields ?? {}),
    ...(card.extraFields ?? {}),
  };
  const byLower = new Map<string, string>();
  for (const [key, value] of Object.entries(merged)) {
    if (key.startsWith('_') || typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed && !byLower.has(key.toLowerCase())) byLower.set(key.toLowerCase(), trimmed);
  }
  for (const key of keys) {
    const value = byLower.get(key);
    if (value) return value;
  }
  return '';
}

function rawDisplayFront(card: DisplayableCard): string {
  return pickField(card, FRONT_FIELD_KEYS) || card.front || card.fields?.Front || card.text || '';
}

const INTERNAL_CARD_TAGS = new Set([
  'mindmap-card',
  'image-occlusion',
  'io-hide-one',
  'io-hide-all',
]);

/** 判断是否为仅供内部投影/溯源使用的技术标签（列表行与摘要区不向学习者展示）。 */
export function isInternalCardTag(tag: string): boolean {
  const normalized = tag.trim().toLowerCase();
  return !normalized || INTERNAL_CARD_TAGS.has(normalized);
}

/** 过滤面向学习者展示的卡片标签（隐藏 `mindmap-card` 等内部技术标签）。 */
export function getVisibleCardTags(tags: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(tags) || tags.length === 0) return [];
  return tags.filter((tag) => !isInternalCardTag(tag));
}

export function cardDisplayFront(card: DisplayableCard): string {
  const raw = rawDisplayFront(card);
  return collapseCloze(raw, resolveCardClozeOrdinal(card));
}

/** 列表摘要复用题面已有的标题。只有脚注模板把 Source 作为页眉，其他模板可能是出处链接。 */
export function cardDisplayHeading(card: DisplayableCard, front: string, back: string): string {
  const keys = card.template_id === 'design-footnote' ? ['source', 'title', 'header'] : ['title', 'header'];
  const heading = collapseCloze(pickField(card, keys));
  return heading && !front.trimStart().startsWith(heading) && heading !== back.trim() ? heading : '';
}

export function cardDisplayBack(card: DisplayableCard): string {
  const rawFront = rawDisplayFront(card).trim();
  const frontIsCloze = hasClozeSyntax(rawFront);
  const rawSemantic = pickField(card, BACK_FIELD_KEYS).trim();
  if (rawSemantic) {
    if (!(frontIsCloze && rawSemantic === rawFront)) {
      return collapseCloze(rawSemantic);
    }
  }
  const rawFallback = (card.back || card.fields?.Back || '').trim();
  if (!rawFallback) return '';
  if (frontIsCloze && rawFallback === rawFront) return '';
  return collapseCloze(rawFallback);
}
