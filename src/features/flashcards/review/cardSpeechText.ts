import { clozeIndexForCard } from '../../../../contracts/anki-cloze';
import { extractAccessibleCardText } from '@/components/anki/utils/cardAccessibleText';
import { humanizeCitationMarkers } from '@/components/anki/utils/cardCitations';
import { soundNames } from '@/components/anki/utils/cardMedia';
import { parseOcclusionSpec } from '@/components/anki/utils/imageOcclusion';
import { hasValidCloze, renderClozeText } from '../cloze';
import { withoutCardMediaSourceRefs } from '../library/cardMediaSource';
import type { ReviewCard } from '../store/fsrsReviewStore';

const AUDIO_FILE_EXT = /\.(?:mp3|wav|ogg|m4a|aac|flac|opus|webm)(?:$|[?#])/i;

function stripToSpeakableText(value: string | null | undefined): string {
  if (!value) return '';
  if (/<[a-z][^>]*>/i.test(value)) {
    return humanizeCitationMarkers(extractAccessibleCardText(value)).replace(/\s+/g, ' ').trim();
  }
  const cleaned = value
    .replace(/\[sound:[^\]]+\]/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (entity, hex: string | undefined, decimal: string | undefined) => {
      const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal);
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : entity;
    })
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ');
  return humanizeCitationMarkers(cleaned).trim();
}

function extraFieldLookup(
  extraFields: Record<string, string> | undefined,
  candidates: readonly string[],
): string {
  if (!extraFields) return '';
  const lowered = new Map(
    Object.entries(extraFields).map(([k, v]) => [k.trim().toLowerCase(), v] as const),
  );
  for (const key of candidates) {
    const val = lowered.get(key.toLowerCase());
    if (typeof val === 'string' && val.trim()) return val;
  }
  return '';
}

/** 提取当前卡面（正面/背面）适合 TTS 朗读的纯文本。 */
export function getReviewCardSpeechText(
  card: ReviewCard | null | undefined,
  flipped: boolean,
): string {
  if (!card) return '';
  const sanitized = withoutCardMediaSourceRefs(card);
  const clozeRaw = [extraFieldLookup(sanitized.extraFields, ['Text']), sanitized.text, sanitized.front]
    .find(hasValidCloze);

  if (clozeRaw) {
    const rendered = stripToSpeakableText(renderClozeText(clozeRaw, flipped, clozeIndexForCard(sanitized.extraFields)));
    if (!flipped) return rendered;
    const explanation = extraFieldLookup(sanitized.extraFields, ['Extra']) || sanitized.back;
    const extra = hasValidCloze(explanation) ? '' : stripToSpeakableText(explanation);
    return extra && extra !== rendered ? `${rendered}。${extra}` : rendered;
  }

  const face = flipped
    ? sanitized.back || extraFieldLookup(sanitized.extraFields, ['Back', 'Answer', 'Explanation', 'Definition', 'Extra'])
    : sanitized.front || extraFieldLookup(sanitized.extraFields, ['Front', 'Question', 'Word', 'Term']);
  const speech = stripToSpeakableText(face);
  if (speech) return speech;

  const spec = parseOcclusionSpec(sanitized.extraFields);
  if (spec && spec.boxes.length > 0) {
    return spec.boxes.map((b) => b.label).filter(Boolean).join('，');
  }

  // 无模板且当前面缺失时，ReviewCardSurface 用 text 显示正文。
  // 纯音频题面或模板可能把 text 留给答案，不能因题面没有可读文字就朗读它。
  return !face && !sanitized.templateId ? stripToSpeakableText(sanitized.text) : '';
}

/** 检测卡片是否包含 APKG 音频（[sound:...] 标记或音频媒体附件）。 */
export function hasReviewCardAudio(card: ReviewCard | null | undefined): boolean {
  if (!card) return false;
  const texts = [
    card.front,
    card.back,
    card.text ?? '',
    ...Object.values(card.extraFields ?? {}),
  ];
  for (const text of texts) {
    if (text && soundNames(text).size > 0) return true;
  }
  if (Array.isArray(card.images) && card.images.some((path) => AUDIO_FILE_EXT.test(path))) {
    return true;
  }
  return false;
}
