import i18next from 'i18next';
import { findAnchoredIndex, markerOriginalText } from '@/essay-grading/suggestionAnchors';
import { parseStreamingContent } from '@/essay-grading/streamingMarkerParser';

export interface EssayMistakeDraft {
  content: string;
  answer?: string;
  explanation?: string;
  tags: string[];
}

export type EssayMistakeCategory = 'error' | 'suggestion';

export interface ClassifiedEssayMistakeItem {
  draft: EssayMistakeDraft;
  category: EssayMistakeCategory;
  title: string;
}

export interface BuildEssayMistakeOptions {
  /** 是否同时收录建议类标记（replace / 用词表达修辞类 err）。默认 true 以保持调用兼容 */
  includeSuggestions?: boolean;
  originalText?: string | null;
}

const ERR_SUGGESTION_TYPES: ReadonlySet<string> = new Set(['word_choice', 'expression', 'rhetoric']);
const oneLine = (s?: string) => (s ?? '').replace(/\s*\n\s*/g, ' ').trim();
const summarizeTitle = (s?: string) => {
  const clean = oneLine(s);
  return clean.length > 36 ? `${clean.slice(0, 36)}…` : clean;
};
const MAX_ITEMS = 30;

// Use the submitted text, never the corrected version or a model explanation.
function contextualPrompt(source: string, start: number, focus: string): string {
  const end = start + focus.length;
  const boundary = /[。！？!?\n]|\.(?=\s|$)/gu;
  const before = source.slice(0, start).split(boundary).pop() ?? '';
  const after = source.slice(end);
  const stop = after.search(boundary);
  const sentence = oneLine(before + focus + (stop < 0 ? after : after.slice(0, stop + 1)));
  return i18next.t('essay_grading:mistakes.context_prompt', {
    defaultValue: '请结合原句，指出并改正「{{focus}}」的问题。\n{{sentence}}',
    focus: oneLine(focus),
    sentence,
  }) as string;
}

export function classifyEssayMistakeItems(rawGrading: string, originalText?: string | null): {
  errors: ClassifiedEssayMistakeItem[];
  suggestions: ClassifiedEssayMistakeItem[];
  all: ClassifiedEssayMistakeItem[];
} {
  const subject = i18next.t('essay_grading:mistakes.tag', { defaultValue: '作文' }) as string;
  const seen = new Set<string>();
  const errors: ClassifiedEssayMistakeItem[] = [];
  const suggestions: ClassifiedEssayMistakeItem[] = [];
  const all: ClassifiedEssayMistakeItem[] = [];

  const markers = parseStreamingContent(rawGrading, true).markers;
  const annotatedSource = markers.map(markerOriginalText).join('');
  let offset = 0;
  for (const marker of markers) {
    const focus = markerOriginalText(marker);
    const start = offset;
    offset += focus.length;
    let item: ClassifiedEssayMistakeItem | null = null;
    if (marker.type === 'replace' && oneLine(marker.oldText)) {
      const oldText = oneLine(marker.oldText);
      item = {
        category: 'suggestion',
        title: summarizeTitle(oldText),
        draft: {
          content: i18next.t('essay_grading:mistakes.replace_prompt', {
            defaultValue: '改正下列句子中的问题：\n{{text}}',
            text: oldText,
          }) as string,
          answer: oneLine(marker.newText) || undefined,
          explanation: oneLine(marker.reason) || undefined,
          tags: [subject, i18next.t('essay_grading:mistakes.replace_tag', { defaultValue: '改写' }) as string],
        },
      };
    } else if (marker.type === 'err' && oneLine(marker.content)) {
      const typeLabel = marker.errorType
        ? (i18next.t(`essay_grading:markers.error.${marker.errorType}`, {
            defaultValue: marker.errorType,
          }) as string)
        : (i18next.t('essay_grading:mistakes.error_tag', { defaultValue: '错误' }) as string);
      const rawExplanation = oneLine(marker.explanation);
      const answer = rawExplanation
        ? (i18next.t('essay_grading:mistakes.error_answer', {
            defaultValue: '{{type}}：{{explanation}}',
            type: typeLabel,
            explanation: rawExplanation,
          }) as string)
        : typeLabel;
      const isSuggestion = Boolean(marker.errorType && ERR_SUGGESTION_TYPES.has(marker.errorType));
      const text = oneLine(marker.content);
      item = {
        category: isSuggestion ? 'suggestion' : 'error',
        title: summarizeTitle(text),
        draft: {
          content: i18next.t('essay_grading:mistakes.error_prompt', {
            defaultValue: '指出并改正下列内容中的错误：\n{{text}}',
            text,
          }) as string,
          answer,
          explanation: rawExplanation || typeLabel,
          // 错误类型放首位：掌握度按首个标签归类知识点
          tags: [typeLabel, subject],
        },
      };
    } else if (marker.type === 'del' && oneLine(marker.content)) {
      const text = oneLine(marker.content);
      const reason = oneLine(marker.reason);
      const errTag = i18next.t('essay_grading:mistakes.error_tag', { defaultValue: '错误' }) as string;
      item = {
        category: 'error',
        title: summarizeTitle(text),
        draft: {
          content: i18next.t('essay_grading:mistakes.error_prompt', {
            defaultValue: '指出并改正下列内容中的错误：\n{{text}}',
            text,
          }) as string,
          answer: reason || errTag,
          explanation: reason || undefined,
          tags: [errTag, subject],
        },
      };
    }

    if (item && originalText && focus) {
      const index = originalText === annotatedSource ? start : findAnchoredIndex(
        originalText, focus, annotatedSource.slice(0, start), annotatedSource.slice(offset),
      );
      if (index >= 0) item.draft.content = contextualPrompt(originalText, index, focus);
    }
    if (item && !seen.has(item.draft.content)) {
      seen.add(item.draft.content);
      all.push(item);
      if (item.category === 'error') {
        errors.push(item);
      } else {
        suggestions.push(item);
      }
    }
    if (all.length >= MAX_ITEMS) break;
  }

  return { errors, suggestions, all };
}

export function buildEssayMistakeDrafts(
  rawGrading: string,
  options: BuildEssayMistakeOptions = {},
): EssayMistakeDraft[] {
  const includeSuggestions = options.includeSuggestions ?? true;
  const classified = classifyEssayMistakeItems(rawGrading, options.originalText);
  const items = includeSuggestions ? classified.all : classified.errors;
  return items.map((item) => item.draft);
}
