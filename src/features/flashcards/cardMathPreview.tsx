/**
 * 卡片列表（卡片库行、今日「接下来」）的公式与语义反链预览。
 *
 * 列表摘要原先直接输出 front/back 纯文本，`$f'(\xi)$`、`\frac{\pi}{2}` 以 TeX 源码
 * 显示；复习视图则走 KaTeX。列表与复习共用卡面渲染器（Pandoc 规则
 * 区分公式与货币，KaTeX trust:false，非公式文本已 HTML 转义），补上 Anki 常见的
 * `\( \)` / `\[ \]` 定界符，并支持受控 `[label](ds-anchor://v1/...)` 语义反链点击回跳。
 *
 * - `inline`（列表单行摘要）：空白折叠为单空格、display 公式降为行内，语义反链脱去裸 URI 保留可读 `[label]`；
 * - 默认（展开详情）：保留换行与 display 公式，并将合法 `ds-anchor://v1/...` 渲染为可点击反链。
 * 结果按 (模式, 文本) 缓存：分页列表反复重渲染时不重复跑 KaTeX。
 */
import React, { useCallback, useEffect, useMemo } from 'react';
import { renderCardInlineHtml, renderCardLatexText } from '@/components/anki/utils/cardFaceLatex';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { parseSemanticAnchor, serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { ensureKatexStyles } from '@/utils/lazyStyles';
import { normalizeSemanticAnchorUri, readablePdfReferences } from './library/cardMediaSource';

const CACHE_LIMIT = 400;
const htmlCache = new Map<string, string | null>();
const SEMANTIC_MARKDOWN_LINK_RE = /\[((?:\\.|[^\]])+)\]\((ds-anchor:\/\/v1\/[^\s)]+)\)/g;

function normalizeDelimiters(text: string, inline: boolean): string {
  const open = inline ? '$' : '$$';
  return text
    .replace(/\\\[([\s\S]+?)\\\]/g, (_match, body: string) => `${open}${body.trim()}${open}`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_match, body: string) => `$${body.trim()}$`);
}

function collapseDisplayMath(text: string): string {
  return text.replace(/\$\$([\s\S]+?)\$\$/g, (_match, body: string) => `$${body.trim()}$`);
}

function escapePlainHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractSemanticAnchorTokens(
  input: string,
  inline: boolean,
  pushToken: (html: string) => string,
): { prepared: string; replacedAny: boolean } {
  if (!input.includes('ds-anchor://v1/')) {
    return { prepared: input, replacedAny: false };
  }
  let replacedAny = false;
  const prepared = input.replace(
    SEMANTIC_MARKDOWN_LINK_RE,
    (fullMatch, rawLabel: string, rawUri: string) => {
      const parsed = parseSemanticAnchor(normalizeSemanticAnchorUri(rawUri));
      if (!parsed) return fullMatch;
      let canonicalUri: string;
      try {
        canonicalUri = serializeSemanticAnchor(parsed);
      } catch {
        return fullMatch;
      }
      replacedAny = true;
      const cleanLabel = rawLabel.replace(/\\([[\]])/g, '$1');
      if (inline) {
        return `[${cleanLabel}]`;
      }
      const safeHref = escapePlainHtml(canonicalUri);
      const safeLabel = escapePlainHtml(`[${cleanLabel}]`);
      return pushToken(
        `<a href="${safeHref}" data-ds-anchor="${safeHref}" class="text-primary underline underline-offset-2 hover:opacity-80">${safeLabel}</a>`,
      );
    },
  );
  return { prepared, replacedAny };
}

/**
 * 把卡面文本渲染为含行内格式、KaTeX 与合法语义反链的 HTML；纯文本返回 null。
 */
export function renderCardPreviewMathHtml(text: string, options: { inline?: boolean } = {}): string | null {
  const hasMath = Boolean(text && (text.includes('$') || text.includes('\\(') || text.includes('\\[')));
  const hasSemanticLink = Boolean(text && text.includes('ds-anchor://v1/'));
  if (!text || (!hasMath && !hasSemanticLink && !text.includes('**') && !text.includes('`'))) return null;
  const inline = options.inline === true;
  const key = `${inline ? 'i' : 'b'}:${text}`;
  if (htmlCache.has(key)) return htmlCache.get(key) ?? null;

  const linkTokens: string[] = [];
  const pushLinkToken = (htmlTag: string) => {
    const idx = linkTokens.length;
    linkTokens.push(htmlTag);
    return `\uE000DSLINK_${idx}\uE001`;
  };

  const { prepared, replacedAny } = extractSemanticAnchorTokens(text, inline, pushLinkToken);
  let source = normalizeDelimiters(prepared, inline);
  if (inline) source = collapseDisplayMath(source.replace(/\s+/g, ' ').trim());
  const formatted = renderCardInlineHtml(source, renderCardLatexText);
  if (formatted === null && !replacedAny) {
    htmlCache.set(key, null);
    return null;
  }
  const baseHtml = formatted ?? escapePlainHtml(source);
  const html =
    linkTokens.length > 0
      ? baseHtml.replace(/\uE000DSLINK_(\d+)\uE001/g, (_m, rawIdx: string) => linkTokens[Number(rawIdx)] ?? '')
      : baseHtml;

  if (htmlCache.size >= CACHE_LIMIT) {
    const oldest = htmlCache.keys().next().value;
    if (oldest !== undefined) htmlCache.delete(oldest);
  }
  htmlCache.set(key, html);
  return html;
}

const SAFE_ANKI_HTML_RE = /<\/?(?:b|strong|i|em|u|s|del|sub|sup|br|p|div|span|font|center|ul|ol|li|hr|h[1-6]|blockquote|img|audio|video|html|body|head|script|style|link|meta|code|pre|a|table|thead|tbody|tfoot|tr|td|th)\b[^>]*>|<!--|<!doctype\b|\[sound:[^\]]+\]|&(?:nbsp|amp|lt|gt|quot|apos|#(?:x[0-9a-f]+|\d+));/i;
const DISCARD_HTML_RE = /<(head|style|script)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<!doctype\b[^>]*>|<(?:link|meta)\b[^>]*>/gi;
const IMG_TAG_RE = /<img\b([^>]*?)\/?>/gi;
const AUDIO_TAG_RE = /<audio\b[^>]*>[\s\S]*?<\/audio>|<audio\b[^>]*\/?>/gi;
const VIDEO_TAG_RE = /<video\b[^>]*>[\s\S]*?<\/video>|<video\b[^>]*\/?>/gi;
const SOUND_TOKEN_RE = /\[sound:([^\]]+)\]/gi;
const SAFE_INLINE_TAG_RE = /<(\/?)(b|strong|i|em|u|s|del|sub|sup|br)\b[^>]*>/gi;
const STRIP_WRAPPER_TAG_RE = /<\/?(?:span|font|center|html|body|code|a)\b[^>]*>/gi;
const BLOCK_BREAK_TAG_RE = /<\/?(?:p|div|ul|ol|li|hr|h[1-6]|blockquote|pre|table|thead|tbody|tfoot|tr|td|th)\b[^>]*>/gi;
const MEDIA_FILENAME_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico|tiff?|mp3|ogg|oga|opus|wav|m4a|aac|flac|webm|mp4)(?:$|[?#])/i;
const IMAGE_FILENAME_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico|tiff?)(?:$|[?#])/i;
const AUDIO_FILENAME_EXT_RE = /\.(?:mp3|ogg|oga|opus|wav|m4a|aac|flac|webm)(?:$|[?#])/i;
const VALID_IMAGE_SRC_SCHEME_RE = /^(?:https?:\/\/|data:image\/|blob:|asset:\/\/|anki-media:\/\/|vfs:\/\/|\/api\/)/i;

/**
 * 校验 `<img src=...>` 是否指向真实合法图片源（协议 URL、本地资产/API 路径或标准图片文件名），
 * 避免把 XSS 测试串（如 `<img src=x onerror=alert(1)>`）或非法占位符误计为图片。
 */
export function isValidCardImageSrc(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  // Quoted Anki filenames may contain spaces, including in OPFS paths.
  if (!trimmed || /[\r\n\t<>"`]/.test(trimmed)) return false;
  if (/^(?:javascript|vbscript|file):/i.test(trimmed)) return false;
  if (VALID_IMAGE_SRC_SCHEME_RE.test(trimmed)) return true;
  if (trimmed.includes(':')) return false;
  return IMAGE_FILENAME_EXT_RE.test(trimmed);
}

function extractImgSrc(attrs: string): string {
  const srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i.exec(attrs);
  return (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim();
}

function isLikelyMediaFilename(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && MEDIA_FILENAME_EXT_RE.test(trimmed);
}

function decodeBasicHtmlEntities(value: string): string {
  return value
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
    .replace(/&amp;/gi, '&');
}

function formatImgPlaceholder(attrs: string): string {
  const alt = /\balt\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
  const altText = (alt?.[1] ?? alt?.[2] ?? '').trim();
  // 只展示有意义的 alt 说明，绝不把裸文件名（如 qa_img_63.png）泄露进列表
  if (altText && !isLikelyMediaFilename(altText)) {
    return `[图片: ${altText}]`;
  }
  return '[图片]';
}

export interface CardMediaSummary {
  imageCount: number;
  audioCount: number;
}

function mediaSummaryKey(raw: string): string {
  const cleaned = raw.trim().replace(/^anki-media:\/\/\/?/i, '').split(/[?#]/)[0] ?? raw;
  const parts = cleaned.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? cleaned;
  try {
    return decodeURIComponent(base).toLowerCase();
  } catch {
    return base.toLowerCase();
  }
}

/** 统计单张卡片的嵌入式图片与音频数量（汇总 card.images 与字段里的 <img>/[sound:]/<audio>）。 */
export function summarizeCardMedia(card: {
  front?: string | null;
  back?: string | null;
  text?: string | null;
  images?: readonly string[] | null;
  fields?: Record<string, string> | null;
  extra_fields?: Record<string, string> | null;
  extraFields?: Record<string, string> | null;
}): CardMediaSummary {
  const images = new Set<string>();
  const audios = new Set<string>();
  let anonymousAudio = 0;

  for (const item of card.images ?? []) {
    const trimmed = item?.trim();
    if (!trimmed) continue;
    const key = mediaSummaryKey(trimmed);
    if (!key) continue;
    if (AUDIO_FILENAME_EXT_RE.test(trimmed)) {
      audios.add(key);
    } else if (!/\.mp4(?:$|[?#])/i.test(trimmed) && isValidCardImageSrc(trimmed)) {
      images.add(key);
    }
  }

  const texts = [
    card.front ?? '',
    card.back ?? '',
    card.text ?? '',
    ...Object.values(card.fields ?? {}),
    ...Object.values(card.extra_fields ?? {}),
    ...Object.values(card.extraFields ?? {}),
  ];
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(IMG_TAG_RE)) {
      const src = extractImgSrc(match[1] ?? '');
      if (isValidCardImageSrc(src)) images.add(mediaSummaryKey(src));
    }
    for (const match of text.matchAll(SOUND_TOKEN_RE)) {
      const name = (match[1] ?? '').trim();
      if (name) audios.add(mediaSummaryKey(name));
      else anonymousAudio += 1;
    }
    for (const match of text.matchAll(AUDIO_TAG_RE)) {
      const src = extractImgSrc(match[0]);
      if (src) audios.add(mediaSummaryKey(src));
      else anonymousAudio += 1;
    }
  }

  return {
    imageCount: images.size,
    audioCount: audios.size + anonymousAudio,
  };
}

/**
 * 清理 Anki 导入卡里的安全排版标签与媒体标记（`<img>` / `[sound:...]` / `<audio>`），
 * 避免在卡片库预览里露出裸 HTML 源码或裸文件名。
 * - `inline`（列表单行摘要）：正文中剔除媒体标记（由行内媒体徽标呈现）；若整段纯媒体则回退 `[图片]` / `[音频]`；
 * - 默认（块级预览）：仅还原白名单无属性排版标签（b/strong/i/em/u/s/del/sub/sup/br）与受控语义反链，媒体用干净占位 `[图片]` / `[音频]`，其余不安全标签仍按纯文本转义。
 */
export function renderAnkiCardPreviewHtml(text: string | null | undefined, options: { inline?: boolean } = {}): string | null {
  if (!text) return null;
  if (!SAFE_ANKI_HTML_RE.test(text)) return renderCardPreviewMathHtml(text, options);

  const inline = options.inline === true;
  const key = `rich:${inline ? 'i' : 'b'}:${text}`;
  if (htmlCache.has(key)) return htmlCache.get(key) ?? null;

  const tokens: string[] = [];
  const placeholder = (htmlTag: string) => {
    const idx = tokens.length;
    tokens.push(htmlTag);
    return `\uE000ANKI_${idx}\uE001`;
  };

  let sawImg = false;
  let sawAudio = false;
  const { prepared: withSemanticTokens } = extractSemanticAnchorTokens(
    text.replace(DISCARD_HTML_RE, ''),
    inline,
    placeholder,
  );
  let prepared: string;
  if (inline) {
    prepared = withSemanticTokens
      .replace(IMG_TAG_RE, (fullMatch, attrs: string) => {
        if (!isValidCardImageSrc(extractImgSrc(attrs))) return fullMatch;
        sawImg = true;
        return ' ';
      })
      .replace(AUDIO_TAG_RE, () => {
        sawAudio = true;
        return ' ';
      })
      .replace(VIDEO_TAG_RE, ' ')
      .replace(SOUND_TOKEN_RE, () => {
        sawAudio = true;
        return ' ';
      })
      .replace(STRIP_WRAPPER_TAG_RE, ' ')
      .replace(BLOCK_BREAK_TAG_RE, ' ')
      .replace(SAFE_INLINE_TAG_RE, ' ');
    prepared = decodeBasicHtmlEntities(prepared);
    if (!prepared.replace(/\s+/g, '').trim()) {
      if (sawImg && sawAudio) prepared = '[图片 · 音频]';
      else if (sawImg) prepared = '[图片]';
      else if (sawAudio) prepared = '[音频]';
    }
  } else {
    prepared = withSemanticTokens
      .replace(IMG_TAG_RE, (fullMatch, attrs: string) => {
        if (!isValidCardImageSrc(extractImgSrc(attrs))) return fullMatch;
        return formatImgPlaceholder(attrs);
      })
      .replace(AUDIO_TAG_RE, '[音频]')
      .replace(VIDEO_TAG_RE, '[视频]')
      .replace(SOUND_TOKEN_RE, '[音频]')
      .replace(STRIP_WRAPPER_TAG_RE, '')
      .replace(BLOCK_BREAK_TAG_RE, '\n')
      .replace(SAFE_INLINE_TAG_RE, (_m, slash: string, tag: string) => {
        const lower = tag.toLowerCase();
        if (lower === 'br') return placeholder('<br />');
        return placeholder(`<${slash}${lower}>`);
      });
    prepared = decodeBasicHtmlEntities(prepared);
  }

  let source = normalizeDelimiters(prepared, inline);
  if (inline) source = collapseDisplayMath(source.replace(/\s+/g, ' ').trim());
  // 导入的代码卡在上面已脱掉 pre/code 外壳，保留代码原文。
  const formatted = /<(?:code|pre)\b/i.test(text)
    ? renderCardLatexText(source)
    : renderCardInlineHtml(source, renderCardLatexText);
  const escaped = formatted ?? escapePlainHtml(source);
  const restored = escaped.replace(/\uE000ANKI_(\d+)\uE001/g, (_m, rawIdx: string) => tokens[Number(rawIdx)] ?? '');

  if (htmlCache.size >= CACHE_LIMIT) {
    const oldest = htmlCache.keys().next().value;
    if (oldest !== undefined) htmlCache.delete(oldest);
  }
  htmlCache.set(key, restored);
  return restored;
}

interface CardMathTextProps {
  text: string;
  /** 列表单行摘要：折叠空白 + display 公式降为行内 */
  inline?: boolean;
  /** 允许渲染 Anki 导入卡的基础安全 HTML（b/i/u/br/img 占位），默认 false 保持纯文本契约 */
  allowBasicHtml?: boolean;
  className?: string;
}

/** 卡面文字只解析行内排版、公式与合法语义反链，普通文本直接输出。 */
export const CardMathText: React.FC<CardMathTextProps> = ({
  text: rawText,
  inline = false,
  allowBasicHtml = false,
  className,
}) => {
  const text = readablePdfReferences(rawText);
  const html = useMemo(
    () => (allowBasicHtml ? renderAnkiCardPreviewHtml(text, { inline }) : renderCardPreviewMathHtml(text, { inline })),
    [text, inline, allowBasicHtml],
  );

  useEffect(() => {
    if (html?.includes('class="katex')) ensureKatexStyles();
  }, [html]);

  const handleClick = useCallback((event: React.MouseEvent<HTMLSpanElement>) => {
    const target = event.target instanceof Element ? event.target.closest('a[data-ds-anchor]') : null;
    if (!target) return;
    const anchorUri = target.getAttribute('data-ds-anchor');
    if (!anchorUri) return;
    event.preventDefault();
    event.stopPropagation();
    void getAppKernel().anchors.reveal(anchorUri, { splitIfClosed: true, pulse: true });
  }, []);

  if (html === null) return className ? <span className={className}>{text}</span> : <>{text}</>;
  return (
    <span
      className={className}
      data-card-math=""
      onClick={inline ? undefined : handleClick}
      // 安全：非公式文本已 HTML 转义，仅白名单无属性排版标签、受控 ds-anchor 链接与 KaTeX（trust:false）输出
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
};
