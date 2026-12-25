/**
 * W3C Scroll-To-Text-Fragment encoding, learning context-menu payload construction,
 * and localized native context-menu labels.
 *
 * Pure module with zero `electron` imports.
 */
import type { BrowserLearningAction, BrowserLearningActionPayload } from './protocol-types.ts';

export interface BrowserContextMenuLabels {
  askAi: string;
  saveToNote: string;
  createFlashcard: string;
  copy: string;
}

export function resolveContextMenuLabels(locale?: string): BrowserContextMenuLabels {
  const normalized = (locale ?? '').trim().toLowerCase();
  if (normalized === '' || normalized.startsWith('zh')) {
    return {
      askAi: '问 AI',
      saveToNote: '记入学习笔记',
      createFlashcard: '制作闪卡',
      copy: '复制',
    };
  }
  return {
    askAi: 'Ask AI',
    saveToNote: 'Save to Study Note',
    createFlashcard: 'Create Flashcard',
    copy: 'Copy',
  };
}

/**
 * 严格按 W3C Text Fragments 规范编码片段文本：
 * 在 `encodeURIComponent` 基础上，强制将字面 `-` 转 `%2D`、`,` 转 `%2C`、`&` 转 `%26`。
 */
export function encodeTextFragmentComponent(text: string): string {
  return encodeURIComponent(text)
    .replace(/-/g, '%2D')
    .replace(/,/g, '%2C')
    .replace(/&/g, '%26');
}

function alignFragmentPrefix(raw: string, maxChars = 32): string {
  const collapsed = raw.replace(/\s+/g, ' ');
  if (collapsed.trim() === '') return '';
  const trailingSpace = /\s$/.test(collapsed);
  let slice = collapsed.length > maxChars ? collapsed.slice(collapsed.length - maxChars) : collapsed;
  if (collapsed.length > maxChars) {
    const prevChar = collapsed[collapsed.length - maxChars - 1] ?? '';
    if (prevChar !== '' && !/\s/.test(prevChar) && !/^\s/.test(slice)) {
      const spaceIdx = slice.indexOf(' ');
      if (spaceIdx >= 0 && spaceIdx < slice.length - 1) {
        slice = slice.slice(spaceIdx + 1);
      }
    }
  }
  const trimmed = slice.trim();
  if (trimmed === '') return '';
  return trailingSpace ? `${trimmed} ` : trimmed;
}

function alignFragmentSuffix(raw: string, maxChars = 32): string {
  const collapsed = raw.replace(/\s+/g, ' ');
  if (collapsed.trim() === '') return '';
  const leadingSpace = /^\s/.test(collapsed);
  let slice = collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
  if (collapsed.length > maxChars) {
    const nextChar = collapsed[maxChars] ?? '';
    if (nextChar !== '' && !/\s/.test(nextChar) && !/\s$/.test(slice)) {
      const lastSpace = slice.lastIndexOf(' ');
      if (lastSpace > 0) {
        slice = slice.slice(0, lastSpace);
      }
    }
  }
  const trimmed = slice.trim();
  if (trimmed === '') return '';
  return leadingSpace ? ` ${trimmed}` : trimmed;
}

/**
 * 生成 W3C Scroll-To-Text-Fragment (`#:~:text=[prefix-,]textStart[,textEnd][,-suffix]`) 精确深链。
 */
export function buildW3cTextFragmentUrl(
  pageUrl: string,
  selectionText: string,
  prefix = '',
  suffix = '',
): string {
  const base = pageUrl.trim();
  const cleanSelection = selectionText.replace(/\s+/g, ' ').trim();
  if (base === '' || cleanSelection === '') return base;
  if (!/^https?:\/\//i.test(base)) return base;

  const hashIdx = base.indexOf('#');
  const withoutFragmentDirective =
    hashIdx >= 0 ? base.replace(/:~:text=[^&]*/g, '').replace(/#$/, '') : base;

  const alignedPrefix = alignFragmentPrefix(prefix, 32).trim();
  const alignedSuffix = alignFragmentSuffix(suffix, 32).trim();

  let targetSpec = '';
  if (cleanSelection.length <= 140) {
    targetSpec = encodeTextFragmentComponent(cleanSelection);
  } else {
    let startPart = cleanSelection.slice(0, 64);
    const startSpace = startPart.lastIndexOf(' ');
    if (startSpace >= 24) startPart = startPart.slice(0, startSpace);
    let endPart = cleanSelection.slice(cleanSelection.length - 64);
    const endSpace = endPart.indexOf(' ');
    if (endSpace >= 0 && endSpace <= 40) endPart = endPart.slice(endSpace + 1);
    targetSpec = `${encodeTextFragmentComponent(startPart.trim())},${encodeTextFragmentComponent(endPart.trim())}`;
  }

  const parts: string[] = [];
  if (alignedPrefix !== '') parts.push(`${encodeTextFragmentComponent(alignedPrefix)}-`);
  parts.push(targetSpec);
  if (alignedSuffix !== '') parts.push(`-${encodeTextFragmentComponent(alignedSuffix)}`);

  const directive = `:~:text=${parts.join(',')}`;
  if (withoutFragmentDirective.includes('#')) {
    return `${withoutFragmentDirective}${directive}`;
  }
  return `${withoutFragmentDirective}#${directive}`;
}

/** 构造原生右键学习菜单事件载荷（剥离首尾空白并限制过长选区，可选附带无损公式 Markdown 与 W3C 深链）。 */
export function buildLearningContextMenuPayload(
  action: BrowserLearningAction,
  selectionText: string,
  pageUrl: string,
  pageTitle: string,
  extras?: {
    selectionMarkdown?: string;
    highlightUrl?: string;
  },
): BrowserLearningActionPayload {
  const trimmedSelection = selectionText.trim().slice(0, 8_000);
  const trimmedUrl = pageUrl.trim();
  const trimmedMarkdown =
    typeof extras?.selectionMarkdown === 'string' ? extras.selectionMarkdown.trim().slice(0, 12_000) : '';
  const trimmedHighlight = typeof extras?.highlightUrl === 'string' ? extras.highlightUrl.trim() : '';
  return {
    action,
    selectionText: trimmedSelection,
    ...(trimmedMarkdown !== '' ? { selectionMarkdown: trimmedMarkdown } : {}),
    ...(trimmedHighlight !== '' ? { highlightUrl: trimmedHighlight } : {}),
    pageUrl: trimmedUrl,
    pageTitle: pageTitle.trim().slice(0, 300),
  };
}
