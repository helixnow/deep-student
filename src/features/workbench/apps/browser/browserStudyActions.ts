/**
 * browserStudyActions — 内置浏览器学习闭环真实权威动作桥
 *
 * 严格遵守单向分层（foundation < platform < ui < feature）与公共出口门禁：
 * 1. 笔记图片持久化：`NotesAPI.saveAsset` -> `notes_assets/...`（兼容 `.dsnote` 归档与 DOCX 讲义导出）；
 *    闪卡图片持久化：`vfsFileApi.upload` -> `vfs://<sourceId>`；
 * 2. 学习笔记落库：`saveTextAsNote` / `appendTextToNoteAndNotify`（CAS 乐观锁防覆盖）；
 * 3. 闪卡直达复习：`ankiApiAdapter.saveAnkiCards` -> `invoke('fsrs_enqueue_cards')` 两步连调
 *    + `requestFlashcardsDueRefresh()` & `emitFlashcardsChanged('browser-capture')`；
 * 4. 双向秒级回跳：注册 `namespace: 'browser'` 的 `CustomSemanticAnchor` 处理器，
 *    同视频免刷新 `videoControl({ action: 'seek', timeSec })` 瞬跳，论文/网页跳 `#:~:text=` 原位高亮，
 *    非 Workbench 壳层回退外部打开 URL。
 */
import { invoke } from '@tauri-apps/api/core';
import { vfsFileApi } from '@/api/vfsFileApi';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import {
  BROWSER_APP_TYPE_ID,
  browserApi,
  useBrowserSessionStore,
  type BrowserTabInfo,
} from '@/features/browser';
import { emitFlashcardsChanged, requestFlashcardsDueRefresh } from '@/features/flashcards';
import i18n from '@/i18n';
import { ankiApiAdapter } from '@/services/ankiApiAdapter';
import {
  appendTextToNoteAndNotify,
  deriveNoteTitle,
  notifySaveTextAsNoteResult,
  saveTextAsNote,
  saveTextAsNoteAndNotify,
} from '@/shared/notes';
import { isWorkbenchHostEnabled, launchWorkbenchApp } from '@/shared/workbenchHost';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import {
  fnv1a64Hex,
  serializeSemanticAnchor,
  type CustomSemanticAnchor,
} from '@/ui-kernel/contracts/interop';
import { getErrorMessage } from '@/utils/errorUtils';
import { NotesAPI } from '@/utils/notesApi';
import { openUrl } from '@/utils/urlOpener';

export const BROWSER_ANCHOR_NAMESPACE = 'browser' as const;

export interface BrowserExcerptInput {
  selectionText?: string;
  semanticMarkdown?: string;
  rawTexList?: string[];
  imageDataUrl?: string | null;
  pageUrl: string;
  pageTitle?: string;
  folderId?: string | null;
  deckName?: string;
}

export interface BrowserCourseMomentResult {
  ok: boolean;
  noteId?: string;
  timeSec?: number;
  timestampLabel?: string;
  drmProtected?: boolean;
  appended?: boolean;
  error?: string;
}

type ParsedCaptureImage =
  | { kind: 'empty' }
  | { kind: 'existing'; ref: string }
  | {
      kind: 'data_url';
      mimeType: string;
      base64Content: string;
      normalizedDataUrl: string;
      ext: string;
    }
  | { kind: 'invalid' };

/** 转义 Markdown 反链与图片标签中的 `[`、`]` 与换行，防止破坏链接语法 */
export function escapeMarkdownLinkLabel(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?<!\\)\[/g, '\\[')
    .replace(/(?<!\\)\]/g, '\\]');
}

function parseCaptureImageInput(imageDataUrl?: string | null): ParsedCaptureImage {
  const trimmed = imageDataUrl?.trim() ?? '';
  if (!trimmed) return { kind: 'empty' };
  if (trimmed.startsWith('notes_assets/') || trimmed.startsWith('vfs://')) {
    return { kind: 'existing', ref: trimmed };
  }
  const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,([\s\S]+)$/.exec(trimmed);
  if (!match) return { kind: 'invalid' };
  const mimeType = match[1].toLowerCase();
  const base64Content = match[2].replace(/\s+/g, '');
  if (!base64Content) return { kind: 'invalid' };
  const ext =
    mimeType.includes('jpeg') || mimeType.includes('jpg')
      ? 'jpg'
      : mimeType.includes('webp')
        ? 'webp'
        : mimeType.includes('gif')
          ? 'gif'
          : mimeType.includes('bmp')
            ? 'bmp'
            : 'png';
  return {
    kind: 'data_url',
    mimeType,
    base64Content,
    normalizedDataUrl: `data:${mimeType};base64,${base64Content}`,
    ext,
  };
}

/** 格式化秒数为 `mm:ss` 或 `hh:mm:ss` */
export function formatVideoTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${String(hrs).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 提取网课视频的身份键（保留 YouTube `v`、B 站分 P `p`、中国大学 MOOC Hash 路径，忽略 `t` 时间参数） */
export function deriveVideoLessonKey(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
      const pathVideo = u.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
      const v = host === 'youtu.be' ? u.pathname.slice(1) : (pathVideo ?? u.searchParams.get('v'));
      if (v) return `yt:${v}:${u.searchParams.get('list') ?? ''}`;
    }
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const p = u.searchParams.get('p') ?? '1';
      return `bili:${u.pathname.replace(/\/+$/, '')}:p=${p}`;
    }
    if (host.includes('icourse163.org')) {
      const hashRoute = u.hash.split('&').filter((seg) => !/^t=\d+/i.test(seg)).join('&');
      return `mooc:${u.origin}${u.pathname}${hashRoute}`;
    }
    const cleanParams = new URLSearchParams(u.search);
    cleanParams.delete('t');
    cleanParams.delete('start');
    cleanParams.delete('time_continue');
    const qs = cleanParams.toString();
    const route = u.hash.startsWith('#/') || u.hash.startsWith('#!') ? u.hash : '';
    return `${u.origin}${u.pathname}${qs ? `?${qs}` : ''}${route}`;
  } catch {
    return rawUrl.trim();
  }
}

export function isSameVideoLessonUrl(urlA: string, urlB: string): boolean {
  if (!urlA || !urlB) return false;
  const keyA = deriveVideoLessonKey(urlA);
  const keyB = deriveVideoLessonKey(urlB);
  return Boolean(keyA && keyA === keyB);
}

/** 构造跨 5 大网课平台的标准外链时间戳 URL（严禁破坏中国大学 MOOC 等 `#/` Hash 路由） */
export function buildCanonicalVideoTimestampUrl(rawUrl: string, timeSec: number): string {
  if (!rawUrl) return '';
  const sec = Math.max(0, Math.floor(Number.isFinite(timeSec) ? timeSec : 0));
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host.includes('icourse163.org') || u.hash.startsWith('#/') || u.hash.startsWith('#!')) {
      // Hash 路由 SPA 播放器：保留完整原 URL，依靠语义锚点 params.timeSec 精确跳转
      return u.href;
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
      u.searchParams.set('t', `${sec}s`);
      return u.href;
    }
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      u.searchParams.set('t', String(sec));
      return u.href;
    }
    u.hash = `t=${sec}`;
    return u.href;
  } catch {
    return rawUrl;
  }
}

/** 构造 W3C Text Fragment 高亮链接（`#:~:text=...`），用于论文/网页原位回跳高亮 */
export function buildTextFragmentHighlightUrl(rawUrl: string, quoteText?: string | null): string {
  if (!rawUrl) return '';
  const base = rawUrl.split('#:~:text=')[0] ?? rawUrl;
  const cleanedQuote = (quoteText ?? '')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\$[^$\n]+\$/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_#>[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanedQuote.length < 4) return base;
  const snippet = Array.from(cleanedQuote).slice(0, 64).join('').trim();
  if (!snippet) return base;
  const encoded = encodeURIComponent(snippet);
  return base.includes('#') ? `${base}:~:text=${encoded}` : `${base}#:~:text=${encoded}`;
}

export function buildBrowserWebpageAnchor(params: {
  pageUrl: string;
  pageTitle?: string;
  quoteText?: string | null;
}): {
  anchor: CustomSemanticAnchor;
  anchorUri: string;
  highlightUrl: string;
} {
  const safeUrl = params.pageUrl.trim() || 'https://example.com/';
  const highlightUrl = buildTextFragmentHighlightUrl(safeUrl, params.quoteText);
  const resourceId = `web_${fnv1a64Hex(safeUrl.split('#')[0] || safeUrl)}`;
  const cleanTitle = params.pageTitle?.replace(/[\r\n]+/g, ' ').trim();
  const anchor: CustomSemanticAnchor = {
    kind: 'custom',
    namespace: BROWSER_ANCHOR_NAMESPACE,
    resourceId,
    locator: highlightUrl.slice(0, 1800),
    ...(cleanTitle ? { label: cleanTitle.slice(0, 80) } : {}),
    params: {
      mode: 'webpage',
      baseUrl: safeUrl.slice(0, 240),
      ...(params.quoteText?.trim() ? { quote: params.quoteText.trim().slice(0, 180) } : {}),
    },
  };
  return {
    anchor,
    anchorUri: serializeSemanticAnchor(anchor),
    highlightUrl,
  };
}

export function buildBrowserVideoAnchor(params: {
  pageUrl: string;
  pageTitle?: string;
  timeSec: number;
  canonicalTimestampUrl?: string;
  captionText?: string | null;
}): {
  anchor: CustomSemanticAnchor;
  anchorUri: string;
  canonicalTimestampUrl: string;
  timestampLabel: string;
} {
  const safeUrl = params.pageUrl.trim() || 'https://example.com/';
  const safeSec = Math.max(0, Math.round((Number.isFinite(params.timeSec) ? params.timeSec : 0) * 10) / 10);
  const timestampLabel = formatVideoTimestamp(safeSec);
  const canonicalTimestampUrl =
    params.canonicalTimestampUrl?.trim() || buildCanonicalVideoTimestampUrl(safeUrl, safeSec);
  const lessonKey = deriveVideoLessonKey(safeUrl) || safeUrl;
  const resourceId = `vid_${fnv1a64Hex(lessonKey)}`;
  const anchor: CustomSemanticAnchor = {
    kind: 'custom',
    namespace: BROWSER_ANCHOR_NAMESPACE,
    resourceId,
    locator: canonicalTimestampUrl.slice(0, 1800),
    label: timestampLabel,
    params: {
      mode: 'video',
      timeSec: String(safeSec),
      baseUrl: safeUrl.slice(0, 240),
      ...(params.captionText?.trim() ? { quote: params.captionText.trim().slice(0, 180) } : {}),
    },
  };
  return {
    anchor,
    anchorUri: serializeSemanticAnchor(anchor),
    canonicalTimestampUrl,
    timestampLabel,
  };
}

/** 将截图 DataURL 上传至 VFS 资料库，返回持久化 `vfs://<sourceId>` 引用（供闪卡资产使用） */
export async function uploadCaptureImageToVfs(
  imageDataUrl?: string | null,
  prefix = 'browser_capture',
): Promise<string | null> {
  const parsed = parseCaptureImageInput(imageDataUrl);
  if (parsed.kind === 'empty') return null;
  if (parsed.kind === 'existing') return parsed.ref;
  if (parsed.kind === 'invalid') return null;
  try {
    const uploaded = await vfsFileApi.upload({
      name: `${prefix}_${Date.now()}.${parsed.ext}`,
      mimeType: parsed.mimeType,
      base64Content: parsed.base64Content,
      fileType: 'image',
    });
    if (uploaded?.sourceId) {
      return `vfs://${uploaded.sourceId}`;
    }
  } catch (err) {
    void err;
  }
  return null;
}

async function uploadFlashcardImageStrict(
  parsed: Extract<ParsedCaptureImage, { kind: 'data_url' }>,
  prefix: string,
): Promise<string> {
  const uploaded = await vfsFileApi.upload({
    name: `${prefix}_${Date.now()}.${parsed.ext}`,
    mimeType: parsed.mimeType,
    base64Content: parsed.base64Content,
    fileType: 'image',
  });
  if (!uploaded?.sourceId) {
    throw new Error('Failed to upload flashcard image to study storage');
  }
  return `vfs://${uploaded.sourceId}`;
}

async function saveNoteCaptureAssetStrict(
  noteId: string,
  parsed: Extract<ParsedCaptureImage, { kind: 'data_url' }>,
): Promise<string> {
  const saved = await NotesAPI.saveAsset(noteId, parsed.normalizedDataUrl, parsed.ext);
  const relativePath =
    typeof saved?.relative_path === 'string' ? saved.relative_path.replace(/\\/g, '/').trim() : '';
  if (!relativePath) {
    throw new Error('Failed to save note image asset');
  }
  return relativePath;
}

async function cleanupSavedNoteAsset(assetPath: string | null): Promise<void> {
  if (!assetPath || !assetPath.startsWith('notes_assets/')) return;
  try {
    await NotesAPI.deleteAsset(assetPath);
  } catch {
    // Best-effort cleanup
  }
}

async function rollbackCreatedNote(noteId: string): Promise<void> {
  if (!noteId) return;
  try {
    await notesDstuAdapter.deleteNote(noteId);
  } catch {
    // Best-effort cleanup
  }
}

function cleanupUploadedVfsImage(ref: string | null): void {
  if (!ref || !ref.startsWith('vfs://')) return;
  const fileId = ref.replace(/^vfs:\/\/\/?/i, '').trim();
  if (!fileId) return;
  const maybeDelete = (vfsFileApi as { delete?: (id: string) => Promise<void> }).delete;
  if (typeof maybeDelete === 'function') {
    void maybeDelete.call(vfsFileApi, fileId).catch(() => undefined);
  }
}

function formatBlockquote(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n');
}

/**
 * 1. 右键划选 / 框选浮层 -> 真实落库学习笔记（通过 `NotesAPI.saveAsset` 存入 `notes_assets/...` + 双轨溯源锚点）
 */
export async function saveBrowserExcerptAsNote(
  input: BrowserExcerptInput,
): Promise<{ ok: boolean; noteId?: string; error?: string }> {
  const bodyText = input.semanticMarkdown?.trim() || input.selectionText?.trim() || '';
  const parsedImage = parseCaptureImageInput(input.imageDataUrl);

  if (!bodyText && parsedImage.kind === 'empty') {
    const msg = i18n.t('workbench:browser.saveNoteEmpty', {
      defaultValue: '未选中可记入笔记的内容',
    });
    showGlobalNotification('warning', msg);
    return { ok: false, error: msg };
  }

  if (parsedImage.kind === 'invalid') {
    const errMsg = i18n.t('workbench:browser.saveNoteImageFailed', {
      error: 'Invalid image data',
      defaultValue: '保存笔记图片失败：{{error}}',
    });
    showGlobalNotification('error', errMsg);
    return { ok: false, error: errMsg };
  }

  const { anchor, anchorUri, highlightUrl } = buildBrowserWebpageAnchor({
    pageUrl: input.pageUrl,
    pageTitle: input.pageTitle,
    quoteText: bodyText,
  });
  const fallbackTitle = i18n.t('workbench:browser.excerptFallbackTitle', {
    defaultValue: '网页摘录',
  });
  const sourceLabel = i18n.t('workbench:browser.provenanceSourceLabel', {
    defaultValue: '来源',
  });
  const originalHighlightLabel = i18n.t('workbench:browser.openOriginalHighlight', {
    defaultValue: '原网页定位',
  });
  const rawDisplayTitle = input.pageTitle?.trim() || input.pageUrl || fallbackTitle;
  const safeDisplayTitle = escapeMarkdownLinkLabel(rawDisplayTitle);
  const safeHighlightLabel = escapeMarkdownLinkLabel(originalHighlightLabel);

  const buildNoteMarkdown = (imageRef: string | null): string => {
    const sections: string[] = [];
    if (bodyText) {
      sections.push(
        bodyText.includes('```') || bodyText.includes('$$')
          ? bodyText
          : formatBlockquote(bodyText),
      );
    }
    if (imageRef) {
      sections.push(`![${safeDisplayTitle}](${imageRef})`);
    }
    sections.push(
      `${sourceLabel}：[${safeDisplayTitle}](${anchorUri}) · [${safeHighlightLabel}](${highlightUrl})`,
    );
    return sections.join('\n\n');
  };

  const noteTitle = deriveNoteTitle(
    bodyText || rawDisplayTitle.replace(/[\r\n]+/g, ' ').trim(),
    rawDisplayTitle.replace(/[\r\n]+/g, ' ').trim(),
  );

  let savedNoteId: string;
  let savedNoteTitle: string;

  if (parsedImage.kind === 'data_url') {
    const created = await saveTextAsNote({
      content: buildNoteMarkdown(null),
      title: noteTitle,
      folderId: input.folderId ?? null,
      tags: ['browser-excerpt'],
    });
    if (!created.ok) {
      notifySaveTextAsNoteResult(created);
      return { ok: false, error: 'error' in created ? created.error : undefined };
    }

    let savedAssetPath: string | null = null;
    try {
      savedAssetPath = await saveNoteCaptureAssetStrict(created.noteId, parsedImage);
      const updated = await notesDstuAdapter.updateNoteContent(
        created.noteId,
        buildNoteMarkdown(savedAssetPath),
      );
      if (!updated.ok) {
        throw new Error(updated.error.toUserMessage());
      }
    } catch (err: unknown) {
      await cleanupSavedNoteAsset(savedAssetPath);
      await rollbackCreatedNote(created.noteId);
      const errText = getErrorMessage(err);
      const msg = i18n.t('workbench:browser.saveNoteImageFailed', {
        error: errText,
        defaultValue: '保存笔记图片失败：{{error}}',
      });
      showGlobalNotification('error', msg);
      return { ok: false, error: errText };
    }

    notifySaveTextAsNoteResult(created);
    savedNoteId = created.noteId;
    savedNoteTitle = created.title;
  } else {
    const existingRef = parsedImage.kind === 'existing' ? parsedImage.ref : null;
    const saved = await saveTextAsNoteAndNotify({
      content: buildNoteMarkdown(existingRef),
      title: noteTitle,
      folderId: input.folderId ?? null,
      tags: ['browser-excerpt'],
    });
    if (!saved.ok) {
      return { ok: false, error: 'error' in saved ? saved.error : undefined };
    }
    savedNoteId = saved.noteId;
    savedNoteTitle = saved.title;
  }

  try {
    const kernel = getAppKernel();
    await kernel?.anchors?.upsertAnchorEdges([
      {
        sourceKind: 'note',
        sourceResourceId: savedNoteId,
        sourceAnchor: { kind: 'note', resourceId: savedNoteId, label: savedNoteTitle },
        sourceLabel: savedNoteTitle,
        targetAnchor: anchor,
      },
    ]);
  } catch (err) {
    void err;
  }

  return { ok: true, noteId: savedNoteId };
}

/**
 * 2. 右键划选 / 框选浮层 -> 真实两步连调 `save_anki_cards` -> `fsrs_enqueue_cards` 制作闪卡
 */
export async function createBrowserFlashcardAndEnqueue(
  input: BrowserExcerptInput,
): Promise<{ ok: boolean; cardIds?: string[]; error?: string }> {
  const bodyText = input.semanticMarkdown?.trim() || input.selectionText?.trim() || '';
  const parsedImage = parseCaptureImageInput(input.imageDataUrl);

  if (!bodyText && parsedImage.kind === 'empty') {
    const msg = i18n.t('workbench:browser.saveFlashcardEmpty', {
      defaultValue: '未选中可制作闪卡的内容',
    });
    showGlobalNotification('warning', msg);
    return { ok: false, error: msg };
  }

  if (parsedImage.kind === 'invalid') {
    const errText = 'Invalid image data';
    showGlobalNotification(
      'error',
      i18n.t('workbench:browser.flashcardSaveFailed', {
        error: errText,
        defaultValue: '制作闪卡失败：{{error}}',
      }),
    );
    return { ok: false, error: errText };
  }

  let persistentImageRef: string | null = null;
  const newlyUploaded = parsedImage.kind === 'data_url';
  let cardPersisted = false;

  try {
    if (parsedImage.kind === 'data_url') {
      persistentImageRef = await uploadFlashcardImageStrict(parsedImage, 'browser_card');
    } else if (parsedImage.kind === 'existing') {
      persistentImageRef = parsedImage.ref;
    }

    const { anchor, anchorUri, highlightUrl } = buildBrowserWebpageAnchor({
      pageUrl: input.pageUrl,
      pageTitle: input.pageTitle,
      quoteText: bodyText,
    });

    const pageTitle =
      input.pageTitle?.replace(/[\r\n]+/g, ' ').trim() ||
      i18n.t('workbench:browser.excerptFallbackTitle', { defaultValue: '网页摘录' });
    const lines = bodyText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    let front = '';
    let back = '';
    if (lines.length >= 2) {
      front = lines[0];
      back = lines.slice(1).join('\n\n');
    } else if (bodyText && persistentImageRef) {
      front = pageTitle;
      back = bodyText;
    } else if (bodyText) {
      const snippet = bodyText.length > 72 ? `${bodyText.slice(0, 72)}…` : bodyText;
      const explainPrompt = i18n.t('workbench:browser.flashcardExplainPrompt', {
        title: pageTitle,
        defaultValue: '{{title}}：请解释或推导以下内容',
      });
      front = `${explainPrompt}\n\n${snippet}`;
      back = bodyText;
    } else {
      front = pageTitle;
      back = input.pageUrl || pageTitle;
    }

    const normalizedDocKey = (() => {
      try {
        const u = new URL(input.pageUrl);
        return `${u.origin}${u.pathname}`;
      } catch {
        return input.pageUrl.split('#')[0] || input.pageUrl || 'browser_capture';
      }
    })();
    const documentId = `brdoc_${fnv1a64Hex(normalizedDocKey)}`;
    const cardSeed = `${input.pageUrl}|${bodyText.slice(0, 240)}|${persistentImageRef ?? ''}`;
    const deterministicId = `brcard_${fnv1a64Hex(cardSeed)}`;

    const response = await ankiApiAdapter.saveAnkiCards({
      documentId,
      cards: [
        {
          id: deterministicId,
          front,
          back,
          text: `${front}\n\n${back}`,
          tags: ['browser-capture'],
          images: persistentImageRef ? [persistentImageRef] : [],
          fields: {
            Front: front,
            Back: back,
            _source_origin: 'browser_capture',
            _source_anchor: anchorUri,
            SourceUrl: highlightUrl,
          },
        },
      ],
      options: {
        deck_name:
          input.deckName ||
          i18n.t('workbench:browser.defaultDeckName', { defaultValue: '网页学习摘录' }),
        note_type: 'basic',
        enable_images: Boolean(persistentImageRef),
        max_cards_per_source: 1,
      },
    });

    const savedIds = (response.savedIds ?? []).filter(Boolean);
    const duplicatedIds = (response.duplicatedIds ?? []).filter(Boolean);
    const mappingIds = (response.cardIdMappings ?? [])
      .map((m) => m.persistedId)
      .filter(Boolean);
    const persistedIds = Array.from(new Set([...savedIds, ...duplicatedIds, ...mappingIds]));
    if (persistedIds.length === 0) {
      throw new Error(response.failed?.[0]?.error || 'save_anki_cards returned empty card IDs');
    }

    // 卡片已成功落库：若后续入队异常，严禁误删已引用该图片的落库闪卡资产！
    cardPersisted = true;

    // 关键第 2 步：显式入队复习队列，确保今日待复习计数立即生效！
    await invoke('fsrs_enqueue_cards', { ankiCardIds: persistedIds });
    requestFlashcardsDueRefresh();
    emitFlashcardsChanged('browser-capture');

    try {
      const kernel = getAppKernel();
      await kernel?.anchors?.upsertAnchorEdges(
        persistedIds.map((cardId) => ({
          sourceKind: 'flashcard' as const,
          sourceResourceId: cardId,
          sourceAnchor: {
            kind: 'custom' as const,
            namespace: 'flashcard',
            resourceId: cardId,
            locator: cardId,
            label: pageTitle.slice(0, 60),
          },
          sourceLabel: pageTitle.slice(0, 60),
          targetAnchor: anchor,
        })),
      );
    } catch (edgeErr) {
      void edgeErr;
    }

    showGlobalNotification(
      'success',
      i18n.t('workbench:browser.flashcardSavedAndEnqueued', {
        defaultValue: '已生成闪卡并加入今日待复习队列',
      }),
      undefined,
      {
        action: {
          label: i18n.t('workbench:apps.flashcards', { defaultValue: '闪卡' }),
          onClick: () => {
            launchWorkbenchApp({ typeId: 'flashcards', reason: 'api' });
          },
        },
      },
    );
    return { ok: true, cardIds: persistedIds };
  } catch (err: unknown) {
    if (newlyUploaded && !cardPersisted) {
      cleanupUploadedVfsImage(persistentImageRef);
    }
    const errText = getErrorMessage(err);
    showGlobalNotification(
      'error',
      i18n.t('workbench:browser.flashcardSaveFailed', {
        error: errText,
        defaultValue: '制作闪卡失败：{{error}}',
      }),
    );
    return { ok: false, error: errText };
  }
}

interface QueuedLessonBatchState {
  tail: Promise<BrowserCourseMomentResult>;
  pendingCount: number;
  resolvedNoteId: string | null;
}

const activeLessonCaptureQueues = new Map<string, QueuedLessonBatchState>();

/**
 * 3. 网课时间轴一键截帧记笔记（同课并发串行化；图片经 `NotesAPI.saveAsset` 落入 `notes_assets/...`）
 */
export async function captureCourseVideoNoteMoment(params: {
  sessionId: string;
  fallbackUrl: string;
  fallbackTitle?: string;
  existingNoteId?: string | null;
  folderId?: string | null;
}): Promise<BrowserCourseMomentResult> {
  const queueKey = `${params.sessionId}:${deriveVideoLessonKey(params.fallbackUrl) || params.fallbackUrl}`;
  let batch = activeLessonCaptureQueues.get(queueKey);
  if (!batch) {
    batch = {
      tail: Promise.resolve({ ok: false }),
      pendingCount: 0,
      resolvedNoteId: params.existingNoteId ?? null,
    };
    activeLessonCaptureQueues.set(queueKey, batch);
  } else if (params.existingNoteId && !batch.resolvedNoteId) {
    batch.resolvedNoteId = params.existingNoteId;
  }
  batch.pendingCount += 1;
  const currentBatch = batch;

  const nextTask = currentBatch.tail
    .catch(() => ({ ok: false } as BrowserCourseMomentResult))
    .then(async (): Promise<BrowserCourseMomentResult> => {
      try {
        const moment = await browserApi.captureVideoMoment(params.sessionId, {
          hideOverlayChrome: true,
        });
        if (!moment.ok) {
          throw new Error(moment.error || 'Unable to capture video moment');
        }

        const pageUrl = moment.pageUrl || params.fallbackUrl;
        // The capture RPC acts on the host's active tab, which can change
        // between the click and capture. Never append another lesson's frame.
        if (params.fallbackUrl && !isSameVideoLessonUrl(pageUrl, params.fallbackUrl)) {
          throw new Error(i18n.t('common:cancelled', { defaultValue: '已取消' }));
        }
        const rawPageTitle =
          moment.pageTitle ||
          params.fallbackTitle ||
          i18n.t('workbench:browser.videoCompanion.defaultCourseTitle', {
            defaultValue: '网课视频伴读',
          });
        const cleanPageTitle = rawPageTitle.replace(/[\r\n]+/g, ' ').trim();

        const parsedFrameImage: ParsedCaptureImage =
          !moment.drmProtected && moment.imageDataUrl
            ? parseCaptureImageInput(moment.imageDataUrl)
            : { kind: 'empty' };
        if (parsedFrameImage.kind === 'invalid') {
          throw new Error('Invalid video frame image data');
        }

        const { anchor, anchorUri, canonicalTimestampUrl, timestampLabel } = buildBrowserVideoAnchor({
          pageUrl,
          pageTitle: cleanPageTitle,
          timeSec: moment.currentTime,
          canonicalTimestampUrl: moment.canonicalTimestampUrl,
          captionText: moment.activeCaptionText,
        });

        const originalTimeLabel = i18n.t('workbench:browser.videoCompanion.originalTimestamp', {
          defaultValue: '原视频时间点',
        });
        const frameAltLabel = i18n.t('workbench:browser.videoCompanion.frameImageAlt', {
          time: timestampLabel,
          defaultValue: '{{time}} 课堂截帧',
        });
        const safeTimeLabel = escapeMarkdownLinkLabel(timestampLabel);
        const safeOrigTimeLabel = escapeMarkdownLinkLabel(originalTimeLabel);
        const safeFrameAlt = escapeMarkdownLinkLabel(frameAltLabel);

        const buildBlockMarkdown = (imageRef: string | null): string => {
          const lines: string[] = [
            `### [${safeTimeLabel}](${anchorUri}) · [${safeOrigTimeLabel}](${canonicalTimestampUrl})`,
          ];
          if (imageRef) {
            lines.push(`![${safeFrameAlt}](${imageRef})`);
          }
          if (moment.activeCaptionText?.trim()) {
            lines.push(formatBlockquote(moment.activeCaptionText));
          }
          return lines.join('\n\n');
        };

        const effectiveExistingNoteId = params.existingNoteId ?? currentBatch.resolvedNoteId;
        if (effectiveExistingNoteId) {
          let appendAssetRef: string | null = null;
          if (parsedFrameImage.kind === 'data_url') {
            appendAssetRef = await saveNoteCaptureAssetStrict(
              effectiveExistingNoteId,
              parsedFrameImage,
            );
          } else if (parsedFrameImage.kind === 'existing') {
            appendAssetRef = parsedFrameImage.ref;
          }

          const appended = await appendTextToNoteAndNotify({
            noteId: effectiveExistingNoteId,
            content: buildBlockMarkdown(appendAssetRef),
          });
          if (appended.ok) {
            currentBatch.resolvedNoteId = appended.noteId;
            try {
              const kernel = getAppKernel();
              await kernel?.anchors?.upsertAnchorEdges([
                {
                  sourceKind: 'note',
                  sourceResourceId: appended.noteId,
                  sourceAnchor: {
                    kind: 'note',
                    resourceId: appended.noteId,
                    label: appended.title || cleanPageTitle,
                  },
                  sourceLabel: `${appended.title || cleanPageTitle} (${timestampLabel})`,
                  targetAnchor: anchor,
                },
              ]);
            } catch (edgeErr) {
              void edgeErr;
            }
            return {
              ok: true,
              noteId: appended.noteId,
              timeSec: moment.currentTime,
              timestampLabel,
              drmProtected: moment.drmProtected,
              appended: true,
            };
          }

          if (parsedFrameImage.kind === 'data_url') {
            await cleanupSavedNoteAsset(appendAssetRef);
          }
          const appendErr = 'error' in appended ? appended.error : '';
          const isNoteMissing = /not\s*found|不存在|已删除|deleted|missing/i.test(appendErr);
          if (!isNoteMissing) {
            return { ok: false, error: appendErr || 'Failed to append to course note' };
          }
          currentBatch.resolvedNoteId = null;
        }

        const noteSuffix = i18n.t('workbench:browser.videoCompanion.noteTitleSuffix', {
          title: cleanPageTitle,
          defaultValue: '{{title}} · 网课笔记',
        });
        const noteTitle = deriveNoteTitle(noteSuffix, noteSuffix);

        let createdNoteId: string;
        let createdNoteTitle: string;

        if (parsedFrameImage.kind === 'data_url') {
          const created = await saveTextAsNote({
            content: `# ${cleanPageTitle}\n\n${buildBlockMarkdown(null)}`,
            title: noteTitle,
            folderId: params.folderId ?? null,
            tags: ['video-notes'],
          });
          if (!created.ok) {
            notifySaveTextAsNoteResult(created);
            return { ok: false, error: 'error' in created ? created.error : undefined };
          }

          let createdAssetRef: string | null = null;
          try {
            createdAssetRef = await saveNoteCaptureAssetStrict(created.noteId, parsedFrameImage);
            const updated = await notesDstuAdapter.updateNoteContent(
              created.noteId,
              `# ${cleanPageTitle}\n\n${buildBlockMarkdown(createdAssetRef)}`,
            );
            if (!updated.ok) {
              throw new Error(updated.error.toUserMessage());
            }
          } catch (assetErr: unknown) {
            await cleanupSavedNoteAsset(createdAssetRef);
            await rollbackCreatedNote(created.noteId);
            throw assetErr;
          }

          notifySaveTextAsNoteResult(created);
          createdNoteId = created.noteId;
          createdNoteTitle = created.title;
        } else {
          const existingRef =
            parsedFrameImage.kind === 'existing' ? parsedFrameImage.ref : null;
          const created = await saveTextAsNoteAndNotify({
            content: `# ${cleanPageTitle}\n\n${buildBlockMarkdown(existingRef)}`,
            title: noteTitle,
            folderId: params.folderId ?? null,
            tags: ['video-notes'],
          });
          if (!created.ok) {
            return { ok: false, error: 'error' in created ? created.error : undefined };
          }
          createdNoteId = created.noteId;
          createdNoteTitle = created.title;
        }

        currentBatch.resolvedNoteId = createdNoteId;
        try {
          const kernel = getAppKernel();
          await kernel?.anchors?.upsertAnchorEdges([
            {
              sourceKind: 'note',
              sourceResourceId: createdNoteId,
              sourceAnchor: { kind: 'note', resourceId: createdNoteId, label: createdNoteTitle },
              sourceLabel: `${createdNoteTitle} (${timestampLabel})`,
              targetAnchor: anchor,
            },
          ]);
        } catch (edgeErr) {
          void edgeErr;
        }

        return {
          ok: true,
          noteId: createdNoteId,
          timeSec: moment.currentTime,
          timestampLabel,
          drmProtected: moment.drmProtected,
          appended: false,
        };
      } catch (err: unknown) {
        const errMsg = getErrorMessage(err);
        showGlobalNotification(
          'error',
          i18n.t('workbench:browser.videoCompanion.captureFailed', {
            error: errMsg,
            defaultValue: '网课截帧失败：{{error}}',
          }),
        );
        return { ok: false, error: errMsg };
      } finally {
        currentBatch.pendingCount -= 1;
        if (currentBatch.pendingCount <= 0 && activeLessonCaptureQueues.get(queueKey) === currentBatch) {
          activeLessonCaptureQueues.delete(queueKey);
        }
      }
    });

  currentBatch.tail = nextTask;
  return nextTask;
}

/**
 * 4. 执行 `'browser'` 语义锚点揭示：
 *    - 非 Workbench 壳层：安全回退外部打开目标 HTTP(S) URL；
 *    - 网课锚点：同课视频已打开（当前页或其他 Tab）-> 激活 Tab 并免刷新直接 `seek`；未打开 -> 导航并在就绪后 `seek`；
 *    - 网页/论文锚点：跳转至 `locator`（含 `#:~:text=` 原位高亮片段）。
 */
export async function executeBrowserAnchorReveal(
  anchor: CustomSemanticAnchor,
  options?: {
    signal?: AbortSignal;
    sessionId?: string | null;
    currentUrl?: string;
    tabs?: readonly BrowserTabInfo[];
    activeTabId?: string | null;
    switchTab?: (tabId: string) => Promise<void>;
    navigate?: (url: string, opts?: { forceUserControl?: boolean }) => Promise<void>;
  },
): Promise<boolean> {
  if (anchor.namespace !== BROWSER_ANCHOR_NAMESPACE) return false;
  const mode = anchor.params?.mode === 'video' ? 'video' : 'webpage';
  const targetUrl = anchor.locator.trim();
  if (!/^https?:\/\//i.test(targetUrl) || options?.signal?.aborted) return false;
  const baseUrl = anchor.params?.baseUrl?.trim() || targetUrl;
  const rawTime = anchor.params?.timeSec != null ? Number(anchor.params.timeSec) : Number.NaN;
  const timeSec = Number.isFinite(rawTime) && rawTime >= 0 ? rawTime : undefined;

  const workbenchEnabled =
    typeof isWorkbenchHostEnabled === 'function' ? isWorkbenchHostEnabled() : true;
  if (!workbenchEnabled) {
    if (/^https?:\/\//i.test(targetUrl)) {
      await openUrl(targetUrl);
      return true;
    }
    return false;
  }

  launchWorkbenchApp({
    typeId: BROWSER_APP_TYPE_ID,
    payload: { showContent: true, fromAgent: false },
    reason: 'api',
  });

  const store = useBrowserSessionStore.getState();
  const sessionId = options?.sessionId ?? store.sessionId;
  const currentUrl = options?.currentUrl ?? store.currentUrl;
  const tabs = options?.tabs ?? store.tabs;
  const activeTabId = options?.activeTabId ?? store.activeTabId;
  const switchTabFn = options?.switchTab ?? store.switchTab;
  const navigateFn = options?.navigate ?? store.navigate;

  const pending = mode === 'video' && timeSec !== undefined
    ? { mode, url: targetUrl, timeSec, createdAt: Date.now() } as const
    : null;
  if (pending && sessionId) {
    const alreadyHere = isSameVideoLessonUrl(currentUrl, baseUrl);
    const other = !alreadyHere && tabs.find(
      (tab) => tab.tabId !== activeTabId && isSameVideoLessonUrl(tab.url, baseUrl),
    );
    if (other) {
      try {
        await switchTabFn(other.tabId);
      } catch {
        return false;
      }
      const live = useBrowserSessionStore.getState();
      if (live.sessionId !== sessionId || live.activeTabId !== other.tabId ||
          !isSameVideoLessonUrl(live.currentUrl, baseUrl)) return false;
    }
    if (alreadyHere || other) {
      if (options?.signal?.aborted) return false;
      const before = useBrowserSessionStore.getState();
      const video = await browserApi
        .videoControl(sessionId, { action: 'seek', timeSec: pending.timeSec })
        .catch(() => null);
      const live = useBrowserSessionStore.getState();
      if (options?.signal?.aborted || live.sessionId !== before.sessionId ||
          live.activeTabId !== before.activeTabId || live.currentUrl !== before.currentUrl) return false;
      // Reuse the window's bounded readiness retry for a player still starting.
      if (video?.hasVideo) live.setActiveVideo(video);
      else live.setPendingAnchorReveal(pending);
      return true;
    }
  }

  // The source link was explicitly selected by the user. As in the address
  // bar, it can replace a page still loading, including a cold launch.
  if (store.loading) store.stopLoading();
  store.setPendingAnchorReveal(pending);
  try {
    await navigateFn(targetUrl, { forceUserControl: true });
  } catch {
    if (useBrowserSessionStore.getState().pendingAnchorReveal === pending) store.setPendingAnchorReveal(null);
    return false;
  }
  return !options?.signal?.aborted;
}

let fallbackHandlerRegistered = false;

/** 注册冷启动兜底锚点处理器（即便内置浏览器窗口尚未挂载，点击笔记/闪卡溯源仍可自动唤起并跳转） */
export function ensureBrowserFallbackAnchorHandler(): void {
  if (fallbackHandlerRegistered) return;
  try {
    const kernel = getAppKernel();
    if (!kernel?.anchors) return;
    kernel.anchors.registerAnchorRevealHandler('custom', {
      canHandle: (anchor) => (anchor.namespace === BROWSER_ANCHOR_NAMESPACE ? 'exact-mounted' : false),
      reveal: (anchor, { signal }) => executeBrowserAnchorReveal(anchor, { signal }),
    });
    fallbackHandlerRegistered = true;
  } catch {
    // 测试环境未初始化 kernel 时静默跳过
  }
}
