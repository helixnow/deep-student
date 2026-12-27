/**
 * 文件内容视图
 * 
 * 用于在 Learning Hub 中预览文档附件（PDF、DOCX、XLSX 等）。
 * 根据文件类型路由到不同的预览组件：
 * - DOCX: 富文本预览（docx-preview）
 * - XLSX: 表格预览（ExcelJS）
 * - PPTX: 演示文稿预览（pptx-preview）
 * - 其他: 纯文本预览
 * 
 * 统一工具栏架构：
 * - 缩放控制：所有预览类型
 * - 字号控制：仅 DOCX/XLSX
 * - 使用 PreviewContext 统一管理预览状态
 * - 使用 UnifiedPreviewToolbar 显示控制项
 */

import React, { Suspense, lazy, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleNotch } from '@phosphor-icons/react';
import type { ContentViewProps } from '../UnifiedAppPanel';
import { invoke } from '@tauri-apps/api/core';
import { getMediaStreamUrl } from './media/mediaStreamSource';
import { getMobileMediaBlob } from './media/mobileMediaBlob';
import type { MediaPlaybackError } from './media/useMediaPlayback';
import { PreviewProvider, usePreviewContext, type PreviewType } from './PreviewContext';
import type { ToolbarPreviewType } from './UnifiedPreviewToolbar';
import { usePdfLoader } from '@/hooks/usePdfLoader';
import { usePdfFocusListener } from './usePdfFocusListener';
import {
  base64ToBlob,
  cleanBase64String,
  LARGE_FILE_THRESHOLD,
  uint8ArrayToBase64,
} from '@/utils/base64FileUtils';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  archiveManifestDisplayText,
  buildZipManifestFromBytes,
  isArchiveManifestText,
} from './archiveManifest';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { saveFiltersForFileName, saveResourceToDevice } from './saveResourceToDevice';
import { canOpenFilesExternally, openFileExternally } from '@/utils/systemFileOpener';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { isMobilePlatform, isNativeMobileShell, isWebUiShell } from '@/utils/platform';

/**
 * 需要在 WebView 内整份解析的内联预览（桌面大 Office 文件由宿主转换）：
 * 一个文件同时存在 ArrayBuffer + base64 + 解码副本 + 解析产物。桌面维持 100MB，
 * 手机内存紧张（渲染进程 OOM 在 Android 上会杀掉整个应用），收紧到 30MB，
 * 超限显示「文件过大」并提供外部打开/保存。
 */
const MOBILE_RICH_PREVIEW_MAX_BYTES = 30 * 1024 * 1024;
const getRichPreviewMaxBytes = (): number =>
  (isMobilePlatform() ? MOBILE_RICH_PREVIEW_MAX_BYTES : LARGE_FILE_THRESHOLD);

// 懒加载图片、XMind 与划词学习操作条，避免影响主路径首屏包体积
const LazyImageContentView = lazy(() => import('./ImageContentView'));
const LazyXmindPreview = lazy(() => import('./XmindPreview'));
const LazyPdfSelectionActions = lazy(() =>
  import('@/features/pdf/components/PdfSelectionActions').then((m) => ({ default: m.PdfSelectionActions })),
);

// PDF 预览组件
import {
  TextbookPdfViewer,
  type Bookmark,
  type ReadingProgress,
} from '@/features/pdf/components/TextbookPdfViewer';
import { isRichDocumentPreviewMode, resolveFilePreviewMode } from './filePreviewResolver';
import { formatFileSize } from './previewUtils';
import { isDesktopOfficePreview, OFFICE_INLINE_MAX_BYTES, RichDocumentPreview } from './RichDocumentPreview';
import type { OfficeStreamSource } from './office/officeClient';
import { isContentDirty } from '@/shared/content/contentDirtyRegistry';
import { TextFilePreview } from './TextFilePreview';
import { readCodeSelection } from './TextFilePreviewSelection';
import { markdownConversionHandler } from '../../dragDropRouting';
import EpubPreview from './EpubPreview';
import {
  decodeTextPreviewBytes,
  loadTextPreviewContent,
  needsBackendTextExtraction,
} from './textPreviewLoader';
import {
  AUDIO_PREVIEW_EXTENSIONS,
  VIDEO_PREVIEW_EXTENSIONS,
  isLikelyUnsupportedMedia,
  resolveAudioMimeType,
  resolveVideoMimeType,
} from './mediaPreviewUtils';
import { PreviewStatus } from './PreviewStatus';
import { MediaStudyView } from './media/MediaStudyView';
import {
  bilibiliLinkApi,
  isBilibiliLinkItem,
  type BilibiliLinkDescriptor,
} from './media/bilibiliLinkApi';
import { createPreviewPersistController } from './previewPersistence';
import { usePreviewPdfPageRefs } from './usePreviewPdfPageRefs';
import { useReferenceToChat } from '@/features/learning-hub/useReferenceToChat';
import {
  buildSelectionLocator,
  type PdfSelectionPayload,
} from '@/features/pdf/pdfSelectionActions';

/** 加载指示延迟：对齐 UnifiedAppPanel 的 150ms 策略，快速加载不闪 spinner */
const LOADING_INDICATOR_DELAY_MS = 150;
const SLOW_DOCUMENT_LOAD_MS = 10_000;

/**
 * 媒体源描述
 * - stream: filestream:// 自定义协议流式播放（不进内存）
 * - blob:   移动端磁盘文件或小文件兼容回退的对象 URL
 */
interface MediaSourceState {
  url: string;
  kind: 'stream' | 'blob';
  sizeBytes?: number;
  failure?: MediaPlaybackError;
  retried?: boolean;
  loadSmallFile?: () => Promise<boolean>;
}

// A MIME type or an explicit preview mode alone must not authorize an OS file association.
function externalExtension(name: string, mode: ReturnType<typeof resolveFilePreviewMode>): string | undefined {
  if (/[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(name) || name.startsWith('.')) return;
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  if (!ext) return;
  if (mode === 'audio') return AUDIO_PREVIEW_EXTENSIONS.has(ext) ? ext : undefined;
  if (mode === 'video') return VIDEO_PREVIEW_EXTENSIONS.has(ext) ? ext : undefined;
  if (mode === 'text') return ['txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'json'].includes(ext) ? ext : undefined;
  if (mode === ext && ['docx', 'xlsx', 'pptx', 'epub', 'xmind'].includes(ext)) return ext;
}

interface PreviewReadResult {
  content: string | null;
  found: boolean;
  error?: string;
}

interface PreviewLimit {
  size?: number;
  maxBytes: number;
}

// A bounded file or attachment read can reject after an earlier, smaller size check.
function reportedPreviewLimit(message: string, maxBytes: number): PreviewLimit | null {
  const match = message.match(/(?:文件过大|attachment content exceeds preview limit|attachment file too large): (\d+)/i);
  const size = Number(match?.[1]);
  if (Number.isSafeInteger(size) && size > maxBytes) return { size, maxBytes };
  if (
    message.includes(`文件过大: 超过读取上限 ${maxBytes} 字节`) ||
    message.includes(`Attachment grew beyond the ${maxBytes} byte limit while reading`)
  ) return { maxBytes };
  return null;
}

function inlinePreviewBytes(content: string): number {
  const base64 = cleanBase64String(content);
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor(base64.length * 0.75) - padding;
}

function previewMeta(name: string, size?: number, maxBytes?: number): string {
  if (!size || size <= 0) return name;
  const formatted = formatFileSize(size);
  // A one-byte excess should not read as two identical sizes.
  const label = maxBytes && formatted === formatFileSize(maxBytes) ? `${size.toLocaleString()} B` : formatted;
  return `${name} · ${label}`;
}

const recoveryStatusClass = [
  'overflow-y-auto [justify-content:safe_center] [&>*]:shrink-0',
  '[&_p]:text-muted-foreground [&_p:first-child]:text-foreground [&_p:first-child]:text-base',
  '[&_[data-preview-action=open-external]]:bg-accent [&_[data-preview-action=open-external]]:text-foreground',
].join(' ');

const previewLimitStatusClass = [
  recoveryStatusClass,
  '[&_p:nth-child(2)]:text-balance',
  '[&_[data-preview-action=save]:only-child]:bg-accent [&_[data-preview-action=save]:only-child]:text-foreground',
].join(' ');

const STREAM_RETRY_DELAY_MS = 600;
const mediaErrorTitles = {
  timeout: 'learningHub:file.mediaTimeout',
  network: 'learningHub:file.mediaNetworkError',
  decode: 'learningHub:file.mediaDecodeFailed',
  unsupported: 'learningHub:file.mediaUnsupported',
  media: 'learningHub:file.mediaRenderFailed',
} as const;

/**
 * 将文件预览模式映射到 PreviewContext 类型
 */
const toContextPreviewType = (mode: ReturnType<typeof resolveFilePreviewMode>): PreviewType => {
  if (mode === 'docx' || mode === 'xlsx' || mode === 'pptx' || mode === 'text') {
    return mode;
  }
  return null;
};

/**
 * 将 PreviewType 转换为 ToolbarPreviewType
 */
const toToolbarPreviewType = (type: PreviewType): ToolbarPreviewType => {
  if (type === 'docx' || type === 'xlsx' || type === 'pptx' || type === 'image' || type === 'text') {
    return type;
  }
  return 'other';
};

/**
 * 文件内容视图内部组件
 * 包含主要逻辑，使用 PreviewContext 管理预览状态
 */
const FileContentViewInner: React.FC<ContentViewProps> = ({
  node,
  isActive = true,
  isVisible = isActive,
  readOnly = false,
  onSaveStateChange,
  focusScopeId,
  pdfToolbarVariant,
  hostWindowId,
  // onClose 暂未使用，保留接口以便后续扩展
}) => {
  const { t } = useTranslation(['learningHub', 'common', 'pdf', 'textbook']);
  const isMobileViewport = useIsMobile();
  const textPreviewContainerRef = useRef<HTMLDivElement>(null);
  
  // 从 PreviewContext 获取状态和方法
  const {
    zoomScale,
    fontScale,
    previewType,
    setZoomScale,
    setFontScale,
    resetZoom,
    resetFont,
    setPreviewType,
  } = usePreviewContext();
  
  // 状态
  const [textContent, setTextContent] = useState<string | null>(null);
  const [binaryContent, setBinaryContent] = useState<string | OfficeStreamSource | null>(null);
  const base64Content = typeof binaryContent === 'string' ? binaryContent : null;
  const [mediaSource, setMediaSource] = useState<MediaSourceState | null>(null);
  const [bilibiliLink, setBilibiliLink] = useState<BilibiliLinkDescriptor | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSlowLoad, setIsSlowLoad] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewLimit, setPreviewLimit] = useState<PreviewLimit | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isOpening, setIsOpening] = useState(false);

  // 从 node 的 metadata 获取文件信息
  const metadata = node.metadata as Record<string, unknown> | undefined;
  const { webpageSourceUrl, webpageBibtex } = useMemo(() => {
    const rawExtra = metadata?.extra;
    let extraRecord: Record<string, unknown> | null = null;
    if (rawExtra && typeof rawExtra === 'object' && !Array.isArray(rawExtra)) {
      extraRecord = rawExtra as Record<string, unknown>;
    } else if (typeof rawExtra === 'string' && rawExtra.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(rawExtra) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          extraRecord = parsed as Record<string, unknown>;
        }
      } catch {
        extraRecord = null;
      }
    }
    const sourceUrlCandidate = extraRecord?.sourceUrl ?? extraRecord?.source_url;
    const academicMeta =
      extraRecord?.academicMetadata && typeof extraRecord.academicMetadata === 'object' && !Array.isArray(extraRecord.academicMetadata)
        ? (extraRecord.academicMetadata as Record<string, unknown>)
        : null;
    const bibtexCandidate = extraRecord?.bibtex ?? academicMeta?.bibtex;
    return {
      webpageSourceUrl: typeof sourceUrlCandidate === 'string' && sourceUrlCandidate.trim()
        ? sourceUrlCandidate.trim()
        : undefined,
      webpageBibtex: typeof bibtexCandidate === 'string' && bibtexCandidate.trim()
        ? bibtexCandidate.trim()
        : undefined,
    };
  }, [metadata]);
  const mimeType = (metadata?.mimeType as string) || 'application/octet-stream';
  const contentHash = (metadata?.contentHash as string) || '';

  // 解析文件预览模式
  const previewMode = resolveFilePreviewMode(mimeType, node.name, node.previewType);
  const isEpub = previewMode === 'epub';
  const isImage = previewMode === 'image';
  const isXmind = previewMode === 'xmind';
  const isPdf = previewMode === 'pdf';
  const isAudio = previewMode === 'audio';
  const isVideo = previewMode === 'video';
  // B 站链接条目：内容是描述 JSON，没有本地音视频，走内嵌播放器
  const isBilibiliLink = (isAudio || isVideo) && isBilibiliLinkItem(mimeType, node.name);
  const needsRichPreview = isRichDocumentPreviewMode(previewMode);
  const desktopOffice = needsRichPreview && isDesktopOfficePreview();
  const needsBinaryPreview = (needsRichPreview || isEpub || isXmind || isAudio || isVideo) && !isBilibiliLink;
  const canPreviewText = previewMode === 'text';
  // ★ 2026-07-20：压缩包兜底预览——zip 导入时后端已生成条目清单（extracted_text），
  // 预览页尝试加载清单只读展示；rar/7z 无解析依赖，仅展示说明文案
  const archiveExt = (node.name.split('.').pop() || '').toLowerCase();
  const isArchive = previewMode === 'none' && ['zip', 'rar', '7z'].includes(archiveExt);

  const pdfProcessingStatus = typeof metadata?.processingStatus === 'string'
    ? metadata.processingStatus
    : undefined;
  const pdfProcessingError = typeof metadata?.processingError === 'string'
    ? metadata.processingError.trim()
    : '';
  const isPdfProcessingError = isPdf && pdfProcessingStatus === 'error';
  const [activatedPdfNodeId, setActivatedPdfNodeId] = useState<string | null>(
    isVisible ? node.id : null,
  );
  useEffect(() => {
    if (isVisible && activatedPdfNodeId !== node.id) {
      setActivatedPdfNodeId(node.id);
    }
  }, [isVisible, activatedPdfNodeId, node.id]);
  const isPdfActivated = isVisible || activatedPdfNodeId === node.id;

  // 使用统一的 PDF 加载 Hook（支持缓存、去重、大文件检测；后台未曾激活窗口与后端处理失败节点不提前拉起 PDF.js）
  const {
    file: pdfFile,
    filePath: pdfFilePath,
    loading: pdfLoading,
    error: pdfError,
    isLargeFile: isPdfLargeFile,
    retry: retryPdfLoad,
  } = usePdfLoader({
    nodeId: node.id,
    fileName: node.name,
    cacheKey: `${node.id}:${node.updatedAt || ''}`,
    enabled: isPdf && !isPdfProcessingError && isPdfActivated,
  });
  
  const { selectedPages, selectionTarget, handlePageSelectionChange } = usePreviewPdfPageRefs({
    resourceKey: node.id,
    resourcePath: node.path,
    sourceId: node.sourceId || node.id,
    sourceName: node.name,
    file: pdfFile,
    filePath: pdfFilePath,
  });
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);

  // ★ File PDF persist：仅 dstu.setMetadata（见 previewPersistence NOTE(backend)）
  const nodePathRef = useRef(node.path);
  const nodeIdRef = useRef(node.id);
  const nodeMetadataRef = useRef(node.metadata as Record<string, unknown> | undefined);
  useEffect(() => {
    nodePathRef.current = node.path;
    nodeIdRef.current = node.id;
    nodeMetadataRef.current = node.metadata as Record<string, unknown> | undefined;
  }, [node.path, node.id, node.metadata]);

  const persistControllerRef = useRef(
    createPreviewPersistController({
      kind: 'file',
      nodeId: node.id,
      nodePath: node.path,
      // ★ 创建时快照（白名单提取），dispose flush 不回读活 ref
      metadata: node.metadata as Record<string, unknown> | undefined,
    }),
  );

  // ★ R2：切换资源时在 render 阶段同步重置内容状态（组件实例跨节点复用）。
  // 仅靠 effect 重置会让"新节点 + 旧内容"先渲染一帧（如 md 内容被当作新文件名的 csv 解析）；
  // PDF 页面选择同理，避免上一个 PDF 的选择残留到新文件。
  const [prevNodeId, setPrevNodeId] = useState(node.id);
  if (prevNodeId !== node.id) {
    setPrevNodeId(node.id);
    setTextContent(null);
    setBinaryContent(null);
    setMediaSource(null);
    setBilibiliLink(null);
    setError(null);
    setPreviewLimit(null);
    const nextBookmarks = (node.metadata as Record<string, unknown> | undefined)?.bookmarks as Bookmark[] | undefined;
    setBookmarks(Array.isArray(nextBookmarks) ? nextBookmarks : []);
  }

  const readingProgress = useMemo<ReadingProgress | undefined>(() => {
    const progress = (node.metadata as Record<string, unknown> | undefined)?.readingProgress as
      | { page?: number; lastReadAt?: number }
      | undefined;
    if (progress && typeof progress.page === 'number' && progress.page > 0) {
      return { page: progress.page, lastReadAt: progress.lastReadAt };
    }
    return undefined;
  }, [node.metadata]);

  // Depend on bookmarks field only — any other metadata churn (e.g. readingProgress)
  // used to rewrite local renames with a stale node.metadata snapshot.
  const metadataBookmarks = (node.metadata as Record<string, unknown> | undefined)?.bookmarks;
  useEffect(() => {
    if (Array.isArray(metadataBookmarks)) {
      setBookmarks(metadataBookmarks as Bookmark[]);
    } else if (metadataBookmarks === undefined) {
      // Keep local edits when metadata briefly omits bookmarks.
      return;
    } else {
      setBookmarks([]);
    }
  }, [metadataBookmarks]);

  // node 切换时 flush 旧控制器再换新；unmount 时 dispose。
  // 旧控制器 dispose 用创建时快照，不读已指向新 node 的活 ref。
  useEffect(() => {
    persistControllerRef.current.dispose();
    persistControllerRef.current = createPreviewPersistController({
      kind: 'file',
      nodeId: nodeIdRef.current,
      nodePath: nodePathRef.current,
      metadata: nodeMetadataRef.current,
    });
    return () => {
      persistControllerRef.current.dispose();
    };
  }, [node.id]);

  const handleProgressChange = useCallback((progress: ReadingProgress) => {
    persistControllerRef.current.scheduleProgress(progress);
  }, []);

  const handleBookmarksChange = useCallback((newBookmarks: Bookmark[]) => {
    setBookmarks(newBookmarks);
    persistControllerRef.current.scheduleBookmarks(newBookmarks);
  }, []);

  // 划词「引用到对话」：selectedText + 页码 locator 随资源引用进入会话上下文
  const { referenceToChat } = useReferenceToChat();
  const handleQuoteToChat = useCallback((payload: PdfSelectionPayload) => {
    void referenceToChat({
      sourceType: 'file',
      sourceId: node.sourceId || node.id,
      metadata: {
        title: node.name,
        selectedText: payload.text,
        locator: buildSelectionLocator(payload.page),
      },
    });
  }, [referenceToChat, node.sourceId, node.id, node.name]);

  // ★ 使用共享 Hook 监听 PDF 页码跳转事件
  const [focusRequest, handleFocusHandled] = usePdfFocusListener({
    focusScopeId,
    enabled: isPdf,
    nodeId: node.id,
    nodeSourceId: node.sourceId,
    nodePath: node.path,
    nodeName: node.name,
  });

  // 稳定的空回调（避免每次渲染创建新函数）
  const noopExportPages = useCallback(() => {}, []);

  // 根据文件类型设置 previewType
  useEffect(() => {
    setPreviewType(toContextPreviewType(previewMode));
  }, [previewMode, setPreviewType]);

  const [retryCount, setRetryCount] = useState(0);
  const handleRetry = useCallback(() => setRetryCount(c => c + 1), []);

  // B 站链接条目：读描述（bvid / 分 P / 时长），交给内嵌播放器
  useEffect(() => {
    if (!isBilibiliLink) return;
    let cancelled = false;
    setError(null);
    setIsLoading(true);
    bilibiliLinkApi
      .getLink(node.id)
      .then((link) => {
        if (!cancelled) setBilibiliLink(link);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(getErrorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isBilibiliLink, node.id, retryCount]);

  // Only the current player may report a failure. A manual retry resolves the source anew.
  const handleMediaError = useCallback((reason: MediaPlaybackError = 'media') => {
    setMediaSource(current => current && current === mediaSource
      ? { ...current, failure: reason }
      : current);
  }, [mediaSource]);

  const retryStream = mediaSource?.kind === 'stream' && !mediaSource.retried &&
    (mediaSource.failure === 'timeout' || mediaSource.failure === 'network');
  useEffect(() => {
    if (!retryStream) return;
    const timer = window.setTimeout(() => {
      // Remount the same approved stream once, without reading the file into memory.
      setMediaSource(current => current && current === mediaSource
        ? { ...current, failure: undefined, retried: true }
        : current);
    }, STREAM_RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [mediaSource, retryStream]);

  const smallFileFallback = mediaSource?.failure === 'unsupported' || mediaSource?.failure === 'media'
    ? mediaSource.loadSmallFile : undefined;
  useEffect(() => {
    if (!smallFileFallback) return;
    const keepOriginalError = () => {
      setMediaSource(current => current && current === mediaSource
        ? { ...current, loadSmallFile: undefined }
        : current);
    };
    void smallFileFallback().then(loaded => {
      if (!loaded) keepOriginalError();
    }, keepOriginalError);
  }, [mediaSource, smallFileFallback]);

  const localMedia = (isVideo || isAudio) && !isBilibiliLink;
  const openExtension = externalExtension(node.name, previewMode);
  // ★ L-008 修复：文件过大时提供"保存到本地"操作
  // 共享双通道（saveResourceToDevice）：blob 直拷贝优先，legacy 内联回退 base64
  const streamedOffice = binaryContent !== null && typeof binaryContent !== 'string';
  const handleSaveFile = useCallback(async (openAfterSave = !localMedia && !streamedOffice, sourcePath?: string) => {
    const limit = getRichPreviewMaxBytes();
    const maxInlineBytes = (node.size ?? 0) > limit ? 0 : limit;
    setIsSaving(true);
    try {
      const saveResult = await saveResourceToDevice({
        nodeId: node.id,
        fileName: node.name,
        filters: saveFiltersForFileName(node.name),
        notFoundMessage: t(previewLimit ? 'learningHub:file.previewLimitSaveFailed' : 'learningHub:file.loadFailed'),
        openAfterSave,
        sourcePath,
        maxInlineBytes: previewLimit || streamedOffice ? 0 : localMedia || !openAfterSave ? maxInlineBytes : undefined,
      });
      if (!saveResult.canceled && saveResult.path) {
        showGlobalNotification('success', previewLimit && isWebUiShell()
          ? t('common:downloadRequested', { name: node.name })
          : t('learningHub:file.savedSuccessfully'));
        return saveResult.path;
      }
    } catch (err: unknown) {
      showGlobalNotification('error', getErrorMessage(err));
    } finally {
      setIsSaving(false);
    }
  }, [node.id, node.name, node.size, localMedia, previewLimit, streamedOffice, t]);

  const handleOpenExternal = async () => {
    if (!openExtension || !canOpenFilesExternally()) return;
    setIsOpening(true);
    try {
      const path = await invoke<string | null>('vfs_get_file_blob_path', { id: node.id });
      // Content-addressed blobs may have no playable file association. Preserve the original
      // extension on a user-selected copy instead of handing a .bin file to the OS.
      const target = path && !/\.bin$/i.test(path)
        ? path
        : await handleSaveFile(false, path ?? undefined);
      if (!target) return;
      const name = target.split(/[/\\]/).pop() ?? '';
      if (externalExtension(name, previewMode) !== openExtension) {
        showGlobalNotification('error', t('learningHub:file.externalOpenFailed'));
        return;
      }
      await openFileExternally(target);
    } catch {
      showGlobalNotification('error', t('learningHub:file.externalOpenFailed'));
    } finally {
      setIsOpening(false);
    }
  };

  // 加载文件内容
  useEffect(() => {
    // Metadata refreshes (including renames) must not unmount a writable Office draft.
    if (needsRichPreview && base64Content && isContentDirty('file', node.id)) return;
    let isMounted = true;

    const maxBytes = canPreviewText ? LARGE_FILE_THRESHOLD : getRichPreviewMaxBytes();
    const exceedsPreviewLimit = (size: number) => {
      if (!Number.isFinite(size) || size <= maxBytes) return false;
      setPreviewLimit({ size, maxBytes });
      return true;
    };
    const handleLimitError = (error: unknown) => {
      const limit = reportedPreviewLimit(getErrorMessage(error), maxBytes);
      if (limit) setPreviewLimit(limit);
      return Boolean(limit);
    };

    const loadTextContent = async () => {
      try {
        let content: string | null = null;
        // 纯文本类（csv/tsv/md/txt/json 等）优先读取原始文件字节解码：
        // 后端 vfs_resolve_resource_refs 对 .csv 会返回 extractText 生成的制表符分隔文本，
        // 若直接拿来做表格预览会把逗号分隔的 .csv 误判为「制表符分隔」并丢失引号结构。
        if (!needsBackendTextExtraction(node.name)) {
          // 内联回退可能整份读取，先检查已知大小，再按实际字节数兜底。
          if (typeof node.size === 'number' && exceedsPreviewLimit(node.size)) return;
          try {
            const blobPath = await invoke<string | null>('vfs_get_file_blob_path', { id: node.id });
            if (!isMounted) return;
            if (blobPath) {
              const rawSize = await invoke<number>('get_file_size', { path: blobPath }).catch(() => 0);
              if (!isMounted) return;
              if (exceedsPreviewLimit(rawSize)) return;
              const buffer = await invoke<ArrayBuffer>('read_file_bytes', { path: blobPath, maxBytes });
              if (!isMounted || exceedsPreviewLimit(buffer.byteLength)) return;
              content = decodeTextPreviewBytes(new Uint8Array(buffer));
            }
          } catch (err) {
            if (!isMounted || handleLimitError(err)) return;
            // blob 直读不可用时回退 VFS 原始字节读取
          }

          if (content === null) {
            try {
              const direct = node.id.startsWith('att_')
                ? await invoke<PreviewReadResult>('vfs_get_attachment_content', {
                    attachmentId: node.id, maxBytes,
                  })
                : await invoke<PreviewReadResult>('vfs_get_file_content', {
                    fileId: node.id,
                  });
              if (!isMounted) return;
              if (direct?.error && handleLimitError(direct.error)) return;
              if (direct?.found && typeof direct.content === 'string') {
                if (exceedsPreviewLimit(inlinePreviewBytes(direct.content))) return;
                content = direct.content.length === 0
                  ? ''
                  : await loadTextPreviewContent({
                      nodeId: node.id,
                      fileName: node.name,
                      contentHash,
                      rawBase64: direct.content,
                    });
                if (!isMounted) return;
              }
            } catch (err) {
              if (!isMounted || handleLimitError(err)) return;
              // 非 file_*/att_* 节点或未注册命令时静默回退 vfs_resolve_resource_refs
            }
          }
        }

        if (content === null) {
          content = await loadTextPreviewContent({
            nodeId: node.id,
            fileName: node.name,
            contentHash,
          });
        }
        if (!isMounted) return;
        // 空字符串是合法内容（空文件），由 TextFilePreview 渲染空状态
        if (content !== null) {
          setTextContent(content);
        } else {
          setError(t('learningHub:file.contentNotFound', { id: node.id }));
        }
      } catch (textErr: unknown) {
        console.warn('[FileContentView] loadTextContent failed:', textErr);
        if (isMounted) {
          setError(getErrorMessage(textErr));
        }
      }
    };

    // The request owns its object URL even when a resource switch prevents a React commit.
    let objectUrl: string | undefined;
    const mountMediaBlob = (blob: Blob) => {
      objectUrl = URL.createObjectURL(blob);
      setMediaSource({ url: objectUrl, kind: 'blob', sizeBytes: blob.size });
    };
    const streamUnavailable = () => setError(t('learningHub:file.mediaSourceUnavailable'));

    const loadBinaryContent = async () => {
      const blobPath = await invoke<string | null>('vfs_get_file_blob_path', { id: node.id });
      if (!isMounted) return;

      if (blobPath) {
        if (localMedia) {
          const mediaMimeType = isAudio
            ? resolveAudioMimeType(mimeType, node.name)
            : resolveVideoMimeType(mimeType, node.name);
          const mediaBlob = await getMobileMediaBlob(blobPath, mediaMimeType);
          if (!isMounted) return;
          if (mediaBlob) return mountMediaBlob(mediaBlob);

          const url = await getMediaStreamUrl(blobPath, mediaMimeType);
          if (!isMounted) return;
          const limit = getRichPreviewMaxBytes();
          const loadSmallFile = async () => {
            const size = await invoke<number>('get_file_size', { path: blobPath });
            if (!isMounted || !Number.isSafeInteger(size) || size <= 0 || size > limit) return false;
            const buffer = await invoke<ArrayBuffer>('read_file_bytes', { path: blobPath, maxBytes: limit });
            if (!isMounted || buffer.byteLength === 0 || buffer.byteLength > limit) return false;
            mountMediaBlob(new Blob([buffer], { type: mediaMimeType }));
            return true;
          };
          if (url) {
            // Some shells reject custom protocols even for playable media. Retain one
            // compatibility fallback only for known small files, checking disk size again.
            setMediaSource({
              url, kind: 'stream', sizeBytes: node.size,
              loadSmallFile: node.size && node.size > 0 && node.size <= limit ? loadSmallFile : undefined,
            });
            return;
          }
          if (typeof node.size === 'number' && node.size > limit) return streamUnavailable();
          if (!await loadSmallFile() && isMounted) streamUnavailable();
          return;
        }

        const fileSize = await invoke<number>('get_file_size', { path: blobPath });
        if (!isMounted) return;
        if (desktopOffice && fileSize > OFFICE_INLINE_MAX_BYTES) {
          setBinaryContent({ fileId: node.id });
          return;
        }
        if (exceedsPreviewLimit(fileSize)) return;

        const buffer = await invoke<ArrayBuffer>('read_file_bytes', { path: blobPath, maxBytes });
        if (!isMounted || exceedsPreviewLimit(buffer.byteLength)) return;
        setBinaryContent(uint8ArrayToBase64(new Uint8Array(buffer)));
        return;
      }

      // Large media must never be materialized as inline base64, even if path resolution failed.
      if (localMedia && typeof node.size === 'number' && node.size > getRichPreviewMaxBytes()) {
        return streamUnavailable();
      }
      let result = await invoke<PreviewReadResult>('vfs_get_attachment_content', {
        attachmentId: node.id, maxBytes,
      });

      if (!isMounted) return;
      // A refused bounded read must not fall through to the unrestricted legacy command.
      if (result?.error) {
        if (localMedia) return streamUnavailable();
        if (!handleLimitError(result.error)) setError(t('learningHub:file.loadFailed'));
        return;
      }

      // Old small-file uploads wrote an empty inline row without a blob. Try
      // the file-content command (blob-first) before giving up.
      if (!result?.found || !result.content) {
        // vfs_get_file_content does not accept a byte limit.
        if (localMedia) return streamUnavailable();
        // Attachment ids may not resolve as file ids. Keep the original missing-content result.
        const direct = await invoke<PreviewReadResult>('vfs_get_file_content', {
          fileId: node.id,
        }).catch(() => null);
        if (!isMounted) return;
        if (direct?.found && direct.content) result = direct;
      }

      if (result?.found && result?.content) {
        const inlineSize = inlinePreviewBytes(result.content);
        if (localMedia && inlineSize > maxBytes) return streamUnavailable();
        if (exceedsPreviewLimit(inlineSize)) return;

        if (isAudio || isVideo) {
          const mediaMimeType = isAudio
            ? resolveAudioMimeType(mimeType, node.name)
            : resolveVideoMimeType(mimeType, node.name);
          const mediaBlob = base64ToBlob(result.content, mediaMimeType);

          if (!mediaBlob) {
            setError(t('learningHub:file.mediaDecodeFailed'));
            return;
          }

          return mountMediaBlob(mediaBlob);
        }

        setBinaryContent(result.content);
        return;
      }

      setError(t('learningHub:file.contentNotFound', { id: node.id }));
    };

    const loadContent = async () => {
      // 重置状态，切换资源时清除上一个文件的残留
      setError(null);
      setPreviewLimit(null);
      setTextContent(null);
      setBinaryContent(null);
      setMediaSource(null);

      // ★ 压缩包：优先加载后端生成的条目清单（zip 导入时写入 extracted_text），
      //   历史/直导 .zip 若未命中清单则前端按需用 JSZip 读取只读目录兜底（上限 50MB）
      if (isArchive) {
        setIsLoading(true);
        try {
          const manifest = await loadTextPreviewContent({
            nodeId: node.id,
            fileName: node.name,
            contentHash,
          });
          if (!isMounted) return;
          // 仅当返回的是清单文本时展示（识别走机器标记，含 legacy 中文前缀兼容）
          if (manifest && isArchiveManifestText(manifest)) {
            setTextContent(archiveManifestDisplayText(manifest));
            return;
          }
          if (/\.zip$/i.test(node.name)) {
            const maxZipInspectBytes = 50 * 1024 * 1024;
            const blobPath = await invoke<string | null>('vfs_get_file_blob_path', { id: node.id });
            if (!isMounted) return;
            if (blobPath) {
              const zipSize = await invoke<number>('get_file_size', { path: blobPath });
              if (!isMounted) return;
              if (zipSize > 0 && zipSize <= maxZipInspectBytes) {
                const zipBuffer = await invoke<ArrayBuffer>('read_file_bytes', { path: blobPath });
                if (!isMounted) return;
                const clientManifest = await buildZipManifestFromBytes(zipBuffer, node.name);
                if (!isMounted) return;
                if (clientManifest) {
                  setTextContent(clientManifest);
                }
              }
            }
          }
        } catch (archiveErr: unknown) {
          console.warn('[FileContentView] load archive manifest failed:', archiveErr);
        } finally {
          if (isMounted) setIsLoading(false);
        }
        return;
      }

      // PDF 有独立的加载 Hook；不可预览类型无需加载 → 跳过，避免无意义的 loading 闪烁
      if (!needsBinaryPreview && !canPreviewText) {
        // 上一份文件被取消后不会再清除 loading。链接条目由独立的 effect 管理。
        if (!isBilibiliLink) setIsLoading(false);
        return;
      }

      setIsLoading(true);
      try {
        const knownSize = typeof node.size === 'number' ? node.size : null;
        if (desktopOffice && knownSize !== null && knownSize > OFFICE_INLINE_MAX_BYTES) {
          setBinaryContent({ fileId: node.id });
          return;
        }
        // ★ 音视频不做入口大小拦截：filestream 流式播放不受大小限制，
        //   仅在流式不可用、回退整读内存时再做阈值检查（见 loadBinaryContent）
        if (needsBinaryPreview && !localMedia && knownSize !== null && exceedsPreviewLimit(knownSize)) return;

        if (needsBinaryPreview) {
          await loadBinaryContent();
        } else {
          await loadTextContent();
        }
      } catch (err: unknown) {
        // 审计修复: 二进制加载失败时设置错误状态（原代码静默吞掉）
        // （loadTextContent 内部自带 try/catch，此处仅捕获二进制加载异常）
        if (isMounted) {
          if (localMedia) streamUnavailable();
          else if (!handleLimitError(err)) setError(getErrorMessage(err));
        }
      } finally {
        if (isMounted) {
          setIsLoading(false);
        }
      }
    };

    // 与教材一致，慢读时保留原请求，用户主动重试才让旧请求失效。
    setIsSlowLoad(false);
    const slowTimer = isArchive || canPreviewText || (needsBinaryPreview && !isAudio && !isVideo)
      ? window.setTimeout(() => setIsSlowLoad(true), SLOW_DOCUMENT_LOAD_MS)
      : undefined;
    void loadContent().finally(() => window.clearTimeout(slowTimer));

    return () => {
      isMounted = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      window.clearTimeout(slowTimer);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- t 不加入依赖：语言切换不应重新加载文件；retryCount 用于手动重试
  }, [
    canPreviewText,
    contentHash,
    desktopOffice,
    isArchive,
    isBilibiliLink,
    isAudio,
    isVideo,
    mimeType,
    needsBinaryPreview,
    node.id,
    node.name,
    node.size,
    retryCount,
    localMedia,
  ]);
  const showToolbar = Boolean(needsRichPreview && base64Content && previewType);

  const externalActions = openExtension && !isMobilePlatform() && canOpenFilesExternally() ? [{
    id: 'open-external',
    label: t(localMedia ? 'learningHub:file.openInPlayer' : 'common:openExternal'),
    onClick: () => { void handleOpenExternal(); },
    variant: 'primary' as const,
    loading: isOpening,
    disabled: isSaving,
  }] : [];

  const renderRichDocumentPreview = (
    kind: 'docx' | 'xlsx' | 'pptx',
    content: string | OfficeStreamSource
  ) => (
    <RichDocumentPreview
      resourceType="file"
      isActive={isActive}
      isVisible={isVisible}
      readOnly={readOnly}
      focusScopeId={focusScopeId}
      onSaveStateChange={onSaveStateChange}
      kind={kind}
      {...typeof content === 'string' ? { base64Content: content } : { streamSource: content, streamOpenAction: externalActions[0] }}
      fileName={node.name}
      resourceId={node.id}
      showToolbar={showToolbar}
      previewType={toToolbarPreviewType(previewType)}
      zoomScale={zoomScale}
      fontScale={fontScale}
      onZoomChange={setZoomScale}
      onFontChange={setFontScale}
      onZoomReset={resetZoom}
      onFontReset={resetFont}
      onDownload={() => { void handleSaveFile(); }}
      isDownloading={isSaving}
      fallback={<div className="flex items-center justify-center h-full"><CircleNotch className="h-6 w-6 animate-spin text-muted-foreground" /></div>}
      rootClassName="bg-background"
    />
  );

  // 渲染内容
  const renderContent = () => {
    if (smallFileFallback) {
      return <PreviewStatus tone="loading" title={t('learningHub:loading.content')} delayMs={LOADING_INDICATOR_DELAY_MS} />;
    }
    if (retryStream) {
      return <PreviewStatus tone="loading" title={t('learningHub:file.mediaReconnecting')} />;
    }
    const failure = mediaSource?.failure;
    if (error || failure || previewLimit) {
      const recoverable = localMedia || Boolean(previewLimit);
      // The native mobile shell exposes disk paths for media only. Large documents
      // cannot be copied through the inline fallback without exceeding the preview budget.
      const originalOnly = previewLimit && isNativeMobileShell() && !isWebUiShell();
      const external = recoverable && externalActions.length > 0;
      const connectionError = failure === 'timeout' || failure === 'network';
      let title = failure ? t(mediaErrorTitles[failure]) : error ?? '';
      let description: string | undefined;
      if (previewLimit) {
        title = t('learningHub:file.previewTooLarge');
        description = t(originalOnly ? 'learningHub:file.previewLimitOriginalHint' : 'learningHub:file.previewLimitHint', {
          limit: formatFileSize(previewLimit.maxBytes),
        });
      } else if (localMedia) {
        description = connectionError ? t('learningHub:file.mediaConnectionHint')
          : !failure ? t('learningHub:file.mediaSourceHint')
          : failure === 'unsupported' ? t('learningHub:file.mediaUnsupportedHint')
          : t('learningHub:file.mediaRenderFailedHint');
      }
      return (
        <PreviewStatus
          tone="error"
          className={previewLimit ? previewLimitStatusClass : localMedia ? recoveryStatusClass : undefined}
          title={title}
          description={description}
          meta={recoverable ? previewMeta(node.name, previewLimit ? previewLimit.size : node.size, previewLimit?.maxBytes) : undefined}
          actions={[
            ...(external ? externalActions : []),
            ...(previewLimit ? [] : [{
              id: 'retry',
              label: t('common:retry'),
              onClick: handleRetry,
              variant: 'ghost' as const,
            }]),
            ...(recoverable && !originalOnly ? [{
              id: 'save',
              label: t(localMedia ? 'learningHub:file.saveMedia' : 'common:saveAs'),
              onClick: () => { void handleSaveFile(false); },
              variant: external ? 'default' as const : 'primary' as const,
              loading: isSaving,
              disabled: isOpening,
            }] : []),
          ]}
        />
      );
    }
    if (isLoading) {
      return (
        <PreviewStatus
          tone="loading"
          title={t('learningHub:loading.content')}
          description={isSlowLoad ? t('textbook:loading.timeout') : undefined}
          actions={isSlowLoad
            ? [{ id: 'retry', label: t('common:retry'), onClick: handleRetry, variant: 'default' }]
            : undefined}
          delayMs={LOADING_INDICATOR_DELAY_MS}
        />
      );
    }

    // PDF 预览
    if (isPdf) {
      const handleOpenPdfExternal = async () => {
        try {
          const targetPath = pdfFilePath || await invoke<string | null>('vfs_get_file_blob_path', { id: node.id });
          if (targetPath && canOpenFilesExternally()) {
            await openFileExternally(targetPath);
            return;
          }
          await handleSaveFile();
        } catch (err: unknown) {
          showGlobalNotification('error', getErrorMessage(err));
        }
      };

      const buildPdfRecoveryActions = (onRetry: () => void) => [
        {
          id: 'retry',
          label: t('common:retry'),
          onClick: onRetry,
          variant: 'ghost' as const,
        },
        {
          id: 'save',
          label: t('learningHub:file.saveToDevice'),
          onClick: () => { void handleSaveFile(); },
          variant: canOpenFilesExternally() ? ('default' as const) : ('primary' as const),
          loading: isSaving,
        },
        ...(canOpenFilesExternally()
          ? [{
              id: 'open-external',
              label: t('common:openExternal'),
              onClick: () => { void handleOpenPdfExternal(); },
              variant: 'primary' as const,
            }]
          : []),
      ];

      if (isPdfProcessingError) {
        return (
          <PreviewStatus
            tone="error"
            title={t('learningHub:finder.dragDrop.corruptPdfReason', {
              defaultValue: 'Corrupted or invalid PDF file',
            })}
            description={pdfProcessingError || t('learningHub:file.loadFailed')}
            meta={`${node.name}${typeof node.size === 'number' && node.size > 0 ? ` · ${formatFileSize(node.size)}` : ''}`}
            actions={buildPdfRecoveryActions(() => {
              retryPdfLoad();
              handleRetry();
            })}
          />
        );
      }
      if (!isPdfActivated) {
        return <div className="h-full w-full" data-testid="pdf-background-deferred" />;
      }
      if (pdfLoading) {
        return (
          <PreviewStatus
            tone="loading"
            title={t('learningHub:loading.content')}
            description={isPdfLargeFile ? t('learningHub:file.loadingLargeFile') : undefined}
            delayMs={LOADING_INDICATOR_DELAY_MS}
          />
        );
      }
      if (pdfError) {
        return (
          <PreviewStatus
            tone="error"
            title={pdfError}
            meta={`${node.name}${typeof node.size === 'number' && node.size > 0 ? ` · ${formatFileSize(node.size)}` : ''}`}
            actions={buildPdfRecoveryActions(retryPdfLoad)}
          />
        );
      }
      if (pdfFile || pdfFilePath) {
        return (
          <TextbookPdfViewer
            focusScopeId={focusScopeId ?? hostWindowId}
            file={pdfFile}
            filePath={pdfFilePath || ''}
            fileName={node.name}
            selectedPages={selectedPages}
            selectionTarget={selectionTarget}
            onPageSelectionChange={handlePageSelectionChange}
            onExportSelectedPages={noopExportPages}
            enableAutoPrepare={false}
            focusRequest={focusRequest}
            onFocusHandled={handleFocusHandled}
            resourcePath={node.path}
            readingProgress={readingProgress}
            onProgressChange={handleProgressChange}
            bookmarks={bookmarks}
            onBookmarksChange={handleBookmarksChange}
            onQuoteToChat={handleQuoteToChat}
            selectionSourceId={node.sourceId || node.id}
            toolbarVariant={pdfToolbarVariant}
            isActive={isVisible}
          />
        );
      }
      // 正在等待加载
      return (
        <PreviewStatus
          tone="loading"
          title={t('learningHub:loading.content')}
          delayMs={LOADING_INDICATOR_DELAY_MS}
        />
      );
    }

    // DOCX / Excel / PPTX 富文档预览（ui-rise-in 轻量淡入，避免二进制解码完成后的生硬切换）
    if (needsRichPreview && binaryContent) {
      return <div className="h-full ui-rise-in">{renderRichDocumentPreview(previewMode, binaryContent)}</div>;
    }
    // 图片 / SVG 预览（委托 ImageContentView：浏览器 <img> 沙箱天然隔离 SVG 脚本并支持缩放/旋转/棋盘格）
    if (isImage) {
      return (
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center">
              <CircleNotch className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          }
        >
          <LazyImageContentView
            node={node}
            isActive={isActive}
            focusScopeId={focusScopeId}
            hostWindowId={hostWindowId}
          />
        </Suspense>
      );
    }

    // XMind 多画布只读大纲预览
    if (isXmind && base64Content) {
      return (
        <div className="h-full ui-rise-in">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center">
                <CircleNotch className="h-6 w-6 animate-spin text-muted-foreground" />
              </div>
            }
          >
            <LazyXmindPreview
              base64Content={base64Content}
              fileName={node.name}
              hideTitle={Boolean(hostWindowId)}
            />
          </Suspense>
        </div>
      );
    }

    if (isEpub && base64Content) {
      return (
        <div className="h-full min-h-0 overflow-hidden ui-rise-in">
          <EpubPreview
            base64Content={base64Content}
            fileName={node.name}
            resourceId={node.id}
            metadataProgress={readingProgress}
            onProgressChange={handleProgressChange}
            isActive={isActive}
            hideTitle={Boolean(hostWindowId)}
          />
        </div>
      );
    }

    if (isBilibiliLink && bilibiliLink) {
      return (
        <MediaStudyView
          key={node.id}
          kind="video"
          src=""
          bilibili={bilibiliLink}
          resourceId={node.id}
          sourceId={node.sourceId}
          nodePath={node.path}
          fileName={node.name}
          isActive={isActive}
          focusScopeId={focusScopeId}
          onError={handleMediaError}
        />
      );
    }

    // 音视频预览：自定义播放器（流式优先；播放失败时统一错误态）
    if ((isAudio || isVideo) && mediaSource) {
      const compatibilityHint = isLikelyUnsupportedMedia(node.name, isAudio ? 'audio' : 'video')
        ? t('learningHub:file.mediaUnsupportedWarning')
        : undefined;

      // 播放器 + 转写/字幕面板 + 时间戳跳转（media-ref:focus）+ 断点续播 + 截帧引用；
      // 以 node.id 为 key：切资源时转写状态/续播/字幕轨整体重建（播放器内部按 src 重挂）
      return (
        <MediaStudyView
          key={node.id}
          kind={isAudio ? 'audio' : 'video'}
          src={mediaSource.url}
          sourceKind={mediaSource.kind}
          sourceSizeBytes={mediaSource.sizeBytes}
          resourceId={node.id}
          sourceId={node.sourceId}
          nodePath={node.path}
          fileName={node.name}
          meta={
            typeof node.size === 'number' && node.size > 0
              ? formatFileSize(node.size)
              : undefined
          }
          compatibilityHint={compatibilityHint}
          isActive={isActive}
          focusScopeId={focusScopeId}
          onError={handleMediaError}
        />
      );
    }

    // 文本预览（md 富渲染 / csv 表格化 / 纯文本，带滚动容器与划词学习工具条）
    // ★ 空字符串也进入此分支：TextFilePreview 会渲染"文件内容为空"空状态
    if (textContent !== null) {
      return (
        <div ref={textPreviewContainerRef} className="relative h-full min-h-0 overflow-hidden">
          <CustomScrollArea className="h-full min-h-0" orientation="both">
            <TextFilePreview
              content={textContent}
              fileName={node.name}
              resourceId={node.id}
              sourceRevision={contentHash || String(node.updatedAt ?? '')}
              focusScopeId={focusScopeId ?? hostWindowId}
              isActive={isActive}
              canCoEdit={isActive && !readOnly}
              sourceUrl={webpageSourceUrl}
              bibtex={webpageBibtex}
              onConvertToNote={markdownConversionHandler(node, readOnly)}
            />
          </CustomScrollArea>
          {Boolean(node.id) && (
            <Suspense fallback={null}>
              <LazyPdfSelectionActions
                containerRef={textPreviewContainerRef}
                enabled
                isMobileLike={isMobileViewport}
                documentTitle={node.name}
                selectionSourceId={node.id}
                selectionKind="document"
                readDocumentSelection={range => readCodeSelection(range, node.id, node.name)}
              />
            </Suspense>
          )}
        </div>
      );
    }

    // 无法预览 — 显示文件信息以帮助排查
    return (
      <PreviewStatus
        tone="empty"
        icon="file"
        title={isArchive ? t('learningHub:file.archiveNoPreview') : t('learningHub:file.noPreview')}
        description={
          isArchive ? t('learningHub:file.archiveNoManifestHint') : t('learningHub:file.downloadHint')
        }
        meta={`${node.name} · ${mimeType}${
          typeof node.size === 'number' && node.size > 0 ? ` · ${formatFileSize(node.size)}` : ''
        }`}
        actions={[
          {
            id: 'save',
            label: t('learningHub:file.saveToDevice'),
            onClick: () => { void handleSaveFile(); },
            variant: 'primary',
            loading: isSaving,
          },
          {
            id: 'retry',
            label: t('common:retry'),
            onClick: handleRetry,
            variant: 'ghost',
          },
        ]}
      />
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {renderContent()}
    </div>
  );
};

/**
 * 文件内容视图组件
 * 使用 PreviewProvider 包装，提供统一的预览状态管理
 */
const FileContentView: React.FC<ContentViewProps> = (props) => (
  <PreviewProvider>
    <FileContentViewInner {...props} />
  </PreviewProvider>
);

export default FileContentView;
