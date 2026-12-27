/**
 * TextbookContentView - 教材内容视图
 *
 * 统一应用面板中的教材阅读视图。
 * 根据 previewType 路由到不同的预览组件：
 * - pdf: PDF 查看器
 * - docx: DOCX 富文本预览
 * - xlsx: Excel 表格预览
 * - text: 纯文本预览
 * 
 * 元数据字段：
 * - filePath: string - 文件路径
 * - readingProgress: { page: number; lastReadAt?: number } - 阅读进度（PDF专用）
 * - pageCount: number - 总页数
 */

import React, { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleNotch } from '@phosphor-icons/react';
import { TextbookPdfViewer, type ReadingProgress, type Bookmark } from '@/features/pdf/components/TextbookPdfViewer';
import type { ContentViewProps } from '../UnifiedAppPanel';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { invoke } from '@tauri-apps/api/core';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { usePdfLoader } from '@/hooks/usePdfLoader';
import {
  estimateBase64Size,
  LARGE_FILE_THRESHOLD,
  uint8ArrayToBase64,
} from '@/utils/base64FileUtils';
import { PreviewProvider, usePreviewContext } from './PreviewContext';
import type { ToolbarPreviewType } from './UnifiedPreviewToolbar';
import { resolveTextbookPreviewType } from './textbookPreviewResolver';
import { isDesktopOfficePreview, OFFICE_INLINE_MAX_BYTES, RichDocumentPreview } from './RichDocumentPreview';
import type { OfficeStreamSource } from './office/officeClient';
import { isContentDirty } from '@/shared/content/contentDirtyRegistry';
import { TextFilePreview } from './TextFilePreview';
import { markdownConversionHandler } from '../../dragDropRouting';
import EpubPreview from './EpubPreview';
import { loadTextPreviewContent } from './textPreviewLoader';
import { usePdfFocusListener } from './usePdfFocusListener';
import { isAndroidMobileShell, isMobilePlatform, isWebUiShell, supportsStreamProtocol } from '@/utils/platform';
import { pickWebViewFiles } from '@/utils/pickWebViewFiles';
import { withStagedTextbookFile } from '../../textbookFileImport';

/** 预览在 WebView 内整份 base64 + 解析；手机收紧到 30MB 防渲染进程 OOM（桌面 100MB） */
const MOBILE_PREVIEW_MAX_BYTES = 30 * 1024 * 1024;
const getPreviewMaxBytes = (): number =>
  (isMobilePlatform() ? MOBILE_PREVIEW_MAX_BYTES : LARGE_FILE_THRESHOLD);
import { PreviewStatus } from './PreviewStatus';
import { createPreviewPersistController, type PreviewPersistController } from './previewPersistence';
import { usePreviewPdfPageRefs } from './usePreviewPdfPageRefs';
import { useReferenceToChat } from '@/features/learning-hub/useReferenceToChat';
import { canOpenFilesExternally, openFileExternally } from '@/utils/systemFileOpener';
import {
  buildSelectionLocator,
  type PdfSelectionPayload,
} from '@/features/pdf/pdfSelectionActions';

const toToolbarPreviewType = (type: string | null): ToolbarPreviewType => {
  if (type === 'docx' || type === 'xlsx' || type === 'pptx' || type === 'text') {
    return type;
  }
  return 'other' as const;
};

// ★ 模块级定义，保持组件身份跨渲染稳定（避免作为 Suspense fallback 时被反复重挂载）
const LoadingSpinner: React.FC = () => {
  const { t } = useTranslation('common');
  return (
    <div className="flex items-center justify-center h-full" role="status" aria-label={t('loading')}>
      <CircleNotch className="h-6 w-6 animate-spin text-muted-foreground" aria-hidden="true" />
    </div>
  );
};

/**
 * 教材内容视图
 */
const TextbookContentViewInner: React.FC<ContentViewProps> = ({
  node,
  isActive = true,
  isVisible = isActive,
  readOnly = false,
  onSaveStateChange,
  focusScopeId,
  pdfToolbarVariant,
}) => {
  const { t, i18n } = useTranslation(['textbook', 'common', 'learningHub', 'pdf']);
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

  // 每本教材独立持有控制器。卸载后迟到的回调不能再排入下一本教材的写队列。
  const persistControllerRef = useRef<PreviewPersistController | null>(null);
  
  // 非 PDF 内容：文本、内联 Base64，或交给宿主转换的 Office 文件位置。
  const [content, setContent] = useState<string | OfficeStreamSource | null>(null);
  const fileContent = typeof content === 'string' ? content : null;
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  
  // ★ 非 PDF 内容重新加载的触发计数器
  const [contentRetryCount, setContentRetryCount] = useState(0);

  // ★ PDF 初始态 spinner 超时检测（防止无限旋转）
  const [pdfInitTimedOut, setPdfInitTimedOut] = useState(false);

  // ★ 非 PDF 内容加载超时检测（同 PDF 初始态：避免 invoke 挂起时用户被困在 spinner）
  const [contentLoadTimedOut, setContentLoadTimedOut] = useState(false);

  const [bookmarks, setBookmarks] = useState<Bookmark[]>(() =>
    Array.isArray(node.metadata?.bookmarks) ? node.metadata.bookmarks as Bookmark[] : []);

  // 处理导出选中页面（已废弃，保留空回调以兼容 TextbookPdfViewer 接口）
  const handleExportSelectedPages = useCallback(() => {}, []);

  // 从 node.metadata.filePath 获取文件路径
  const filePath = node.metadata?.filePath as string | undefined;
  // 非 PDF 文件的本地路径探测结果
  const [filePathStat, setFilePathStat] = useState<{ size?: number; path?: string }>({ path: filePath });
  // ★ 2026-06-12（审阅 UI/UX）：文件失联后的"重新关联"支持
  const [relinkTick, setRelinkTick] = useState(0);
  const [isRelinking, setIsRelinking] = useState(false);
  // ★ 不支持预览的文件用系统默认应用打开（避免死胡同）
  const [isOpeningExternal, setIsOpeningExternal] = useState(false);

  // 根据 previewType 确定渲染模式（优先使用数据库值，若为 none 则根据扩展名推断）
  const resolvedPreviewType = resolveTextbookPreviewType(node.previewType, node.name);
  const isPdf = resolvedPreviewType === 'pdf';
  const isDocx = resolvedPreviewType === 'docx';
  const isXlsx = resolvedPreviewType === 'xlsx';
  const isPptx = resolvedPreviewType === 'pptx';
  const isEpub = resolvedPreviewType === 'epub';
  const isText = resolvedPreviewType === 'text';
  const isUnsupported = resolvedPreviewType === 'none';
  const isOffice = isDocx || isXlsx || isPptx;
  const desktopOffice = isOffice && isDesktopOfficePreview();
  const needsFileContent = isOffice || isEpub || isText;

  // ★ 使用共享 Hook 监听 PDF 页码跳转事件
  const [focusRequest, handleFocusHandled] = usePdfFocusListener({
    focusScopeId,
    enabled: isPdf,
    nodeId: node.id,
    nodeSourceId: node.sourceId,
    nodePath: node.path,
    nodeName: node.name,
  });

  useEffect(() => {
    const contextPreviewType = (isDocx || isXlsx || isPptx || isText)
      ? resolvedPreviewType
      : null;
    setPreviewType(contextPreviewType);
  }, [isDocx, isPptx, isText, isXlsx, resolvedPreviewType, setPreviewType]);

  // 对照阅读中两侧都可见。只在隐藏后暂停画布，保留同一份教材的视口。
  const [visibleBookId, setVisibleBookId] = useState(isVisible ? node.id : null);
  useEffect(() => {
    if (isVisible) setVisibleBookId(node.id);
  }, [isVisible, node.id]);
  const loadPdf = isPdf && (isVisible || visibleBookId === node.id);

  // 只在支持流式协议的平台校验原始路径。导入副本的查找、探测和字节回退
  // 由 usePdfLoader 统一执行，避免并发探测和在校验前就把失效路径交给 PDF.js。
  const originalPdfPath = loadPdf && supportsStreamProtocol() ? filePath : undefined;
  const [pdfAccess, setPdfAccess] = useState<{ path: string; attempt: number; available: boolean } | null>(null);
  const checkingPdfPath = !!originalPdfPath &&
    (pdfAccess?.path !== originalPdfPath || pdfAccess.attempt !== relinkTick);
  useEffect(() => {
    if (!originalPdfPath) return;
    let cancelled = false;
    void invoke<{ available: boolean }>('pdfstream_check_access', { path: originalPdfPath })
      .then(result => !!result?.available, () => false)
      .then(available => {
        if (!cancelled) setPdfAccess({ path: originalPdfPath, attempt: relinkTick, available });
      });
    return () => { cancelled = true; };
  }, [originalPdfPath, relinkTick]);

  // 非 PDF 文件仍使用本地读取，路径不可用时回退到 VFS。
  useEffect(() => {
    // Desktop Office checks the current path once, as part of choosing the conversion source.
    if (isPdf || desktopOffice) return;
    let isActive = true;

    const checkFilePath = async () => {
      try {
        if (!filePath) {
          setFilePathStat({});
          return;
        }

        const size = await invoke<number>('get_file_size', { path: filePath });
        if (!isActive) return;
        setFilePathStat({ size, path: filePath });
      } catch (err: unknown) {
        if (!isActive) return;
        console.warn('[TextbookContentView] filePath not accessible, fallback to DB:', filePath, err);
        setFilePathStat({});
      }
    };

    void checkFilePath();
    return () => {
      isActive = false;
    };
  }, [filePath, isPdf, desktopOffice, node.id, relinkTick]);

  // 使用统一的 PDF 加载 Hook（支持缓存、去重、大文件检测）
  const {
    file: pdfFile,
    filePath: pdfFilePath,
    error: pdfError,
    isLargeFile: isPdfLargeFile,
  } = usePdfLoader({
    nodeId: node.id,
    fileName: node.name,
    filePath: pdfAccess?.available ? originalPdfPath : undefined,
    cacheKey: `${node.id}:${node.updatedAt || ''}:${relinkTick}`,
    enabled: loadPdf && !checkingPdfPath,
  });

  const effectiveFilePath = isPdf ? pdfFilePath : desktopOffice ? filePath : filePathStat.path;
  const effectiveFileSize = desktopOffice ? undefined : filePathStat.size;

  const { selectedPages, selectionTarget, handlePageSelectionChange } = usePreviewPdfPageRefs({
    resourceKey: node.id,
    resourcePath: node.path,
    sourceId: node.sourceId || node.id,
    sourceName: node.name,
    file: pdfFile,
    filePath: effectiveFilePath,
  });

  
  // 加载非 PDF 文件内容
  useEffect(() => {
    if (!needsFileContent) return;
    if (isOffice && fileContent && isContentDirty('textbook', node.id)) return;
    
    let isMounted = true;
    setContentLoading(true);
    setContentError(null);
    
    const loadContent = async () => {
      try {
        // ★ text 模式：走后端 DocumentParser 提取（epub/xls/ods/rtf/html）或 UTF-8 解码，
        // 避免对二进制格式直接 decodeBase64ToText 产生乱码。
        if (isText) {
          let rawBase64: string | null = null;

          if (effectiveFilePath) {
            try {
              const fileSize = effectiveFileSize ?? await invoke<number>('get_file_size', { path: effectiveFilePath });
              if (!isMounted) return;
              if (fileSize > getPreviewMaxBytes()) {
                setContentError(t('learningHub:file.previewTooLarge'));
                setContentLoading(false);
                return;
              }
              const buffer = await invoke<ArrayBuffer>('read_file_bytes', { path: effectiveFilePath });
              if (!isMounted) return;
              rawBase64 = uint8ArrayToBase64(new Uint8Array(buffer));
            } catch (err: unknown) {
              console.warn('[TextbookContentView] Failed to read filePath for text preview, fallback to VFS:', err);
            }
          }

          if (!rawBase64) {
            const result = await invoke<{ content: string | null; found: boolean }>('vfs_get_attachment_content', {
              attachmentId: node.id,
              maxBytes: getPreviewMaxBytes(),
            });
            if (!isMounted) return;
            if (result?.found && result?.content) {
              const estimatedSize = estimateBase64Size(result.content);
              if (estimatedSize > getPreviewMaxBytes()) {
                setContentError(t('learningHub:file.previewTooLarge'));
                setContentLoading(false);
                return;
              }
              rawBase64 = result.content;
            }
          }

          const text = await loadTextPreviewContent({
            nodeId: node.id,
            fileName: node.name,
            rawBase64,
          });

          if (!isMounted) return;
          // ★ 空字符串是合法内容（空文件），只有 null 才代表"未找到"（与 FileContentView 一致）
          if (text !== null) {
            setContent(text);
            setContentLoading(false);
          } else {
            setContentError(t('learningHub:file.contentNotFound', { id: node.id }));
            setContentLoading(false);
          }
          return;
        }

        let documentContent: string | OfficeStreamSource | null = null;
        const knownSize = node.size ?? 0;
        if (!desktopOffice && knownSize > getPreviewMaxBytes()) {
          setContentError(t('learningHub:file.previewTooLarge'));
          setContentLoading(false);
          return;
        }

        // ★ 用标记区分"内容过大"与"内容不存在"，避免外层用"未找到文件内容"覆盖"文件过大"错误
        let vfsContentTooLarge = false;
        const loadFromVfs = async () => {
          if (desktopOffice) {
            if (knownSize > OFFICE_INLINE_MAX_BYTES) return { fileId: node.id };
            const path = await invoke<string | null>('vfs_get_file_blob_path', { id: node.id });
            if (!isMounted) return null;
            if (path && await invoke<number>('get_file_size', { path }) > OFFICE_INLINE_MAX_BYTES) {
              return { fileId: node.id };
            }
            if (!isMounted) return null;
          }
          const result = await invoke<{ content: string | null; found: boolean }>('vfs_get_attachment_content', {
            attachmentId: node.id,
            maxBytes: getPreviewMaxBytes(),
          });
          if (!isMounted) return null;

          if (result?.found && result?.content) {
            const estimatedSize = estimateBase64Size(result.content);
            if (estimatedSize > getPreviewMaxBytes()) {
              vfsContentTooLarge = true;
              return null;
            }
            return result.content;
          }
          return null;
        };
        
        // ★ 优先使用可用的 filePath 读取本地文件，失败则回退到 VFS
        if (effectiveFilePath) {
          try {
            const fileSize = effectiveFileSize ?? await invoke<number>('get_file_size', { path: effectiveFilePath });
            if (!isMounted) return;
            if (desktopOffice && fileSize > OFFICE_INLINE_MAX_BYTES) {
              documentContent = { path: effectiveFilePath };
            } else if (fileSize > getPreviewMaxBytes()) {
              setContentError(t('learningHub:file.previewTooLarge'));
              setContentLoading(false);
              return;
            } else {
              const buffer = await invoke<ArrayBuffer>('read_file_bytes', { path: effectiveFilePath });
              if (!isMounted) return;
              documentContent = uint8ArrayToBase64(new Uint8Array(buffer));
            }
          } catch (err: unknown) {
            console.warn('[TextbookContentView] Failed to read filePath, fallback to VFS:', err);
            if (!isMounted) return;
            documentContent = await loadFromVfs();
          }
        } else {
          documentContent = await loadFromVfs();
        }
        
        if (!isMounted) return;
        if (documentContent) {
          setContent(documentContent);
          setContentLoading(false);
        } else {
          setContentError(vfsContentTooLarge
            ? t('learningHub:file.previewTooLarge')
            : t('learningHub:file.contentNotFound', { id: node.id }));
          setContentLoading(false);
        }
      } catch (err: unknown) {
        console.error('[TextbookContentView] Failed to load file:', err);
        if (isMounted) {
          setContentError(err instanceof Error ? err.message : t('learningHub:file.loadFailed'));
          setContentLoading(false);
        }
      }
    };
    
    void loadContent();
    
    return () => {
      isMounted = false;
    };

  // eslint-disable-next-line react-hooks/exhaustive-deps -- fileContent is the output of this load, not a new load request.
  }, [needsFileContent, isOffice, desktopOffice, isText, effectiveFilePath, effectiveFileSize, node.id, node.name, node.size, t, contentRetryCount, relinkTick]);
  
  // 从 node.metadata 提取阅读进度
  const readingProgress = useMemo<ReadingProgress | undefined>(() => {
    const progress = node.metadata?.readingProgress as { page?: number; lastReadAt?: number } | undefined;
    if (progress && typeof progress.page === 'number' && progress.page > 0) {
      return {
        page: progress.page,
        lastReadAt: progress.lastReadAt,
      };
    }
    return undefined;
  }, [node.metadata?.readingProgress]);
  
  // 初始化书签数据
  useEffect(() => {
    const savedBookmarks = node.metadata?.bookmarks as Bookmark[] | undefined;
    if (savedBookmarks && Array.isArray(savedBookmarks)) {
      setBookmarks(savedBookmarks);
    } else {
      setBookmarks([]);
    }
  }, [node.metadata?.bookmarks]);

  const handleProgressChange = useCallback((progress: ReadingProgress) => {
    persistControllerRef.current?.scheduleProgress(progress);
  }, []);

  const handleBookmarksChange = useCallback((newBookmarks: Bookmark[]) => {
    setBookmarks(newBookmarks);
    persistControllerRef.current?.scheduleBookmarks(newBookmarks);
  }, []);

  // 划词「引用到对话」：selectedText + 页码 locator 随资源引用进入会话上下文
  const { referenceToChat } = useReferenceToChat();
  const handleQuoteToChat = useCallback((payload: PdfSelectionPayload) => {
    void referenceToChat({
      sourceType: 'textbook',
      sourceId: node.sourceId || node.id,
      metadata: {
        title: node.name,
        selectedText: payload.text,
        locator: buildSelectionLocator(payload.page),
      },
    });
  }, [referenceToChat, node.sourceId, node.id, node.name]);

  useEffect(() => {
    const controller = createPreviewPersistController(
      { kind: 'textbook', nodeId: node.id, nodePath: node.path },
      {
        onBookmarksError: (err) => {
          console.error('[TextbookContentView] Failed to save bookmarks:', err);
          showGlobalNotification('error', i18n.t('textbook:bookmarkSaveFailed'));
        },
      },
    );
    persistControllerRef.current = controller;
    return () => {
      persistControllerRef.current = null;
      void controller.dispose();
    };
  }, [node.id, node.path, i18n]);

  // ★ 非 PDF 文件重试加载
  const retryContentLoad = useCallback(() => {
    setContent(null);
    setContentError(null);
    setContentLoadTimedOut(false);
    setContentRetryCount((c) => c + 1);
  }, []);

  // ★ 2026-06-12（审阅 UI/UX）：原文件失联时让用户挑选新位置重新关联。
  // 后端 textbooks_relink 校验 SHA-256 一致后更新 original_path 并自愈 blob。
  const isRelinkingRef = useRef(false);
  const handleRelink = useCallback(async () => {
    if (isRelinkingRef.current || isRelinking) return;
    isRelinkingRef.current = true;
    setIsRelinking(true);
    try {
      if (isAndroidMobileShell() || isWebUiShell()) {
        const [file] = await pickWebViewFiles(false);
        if (!file) return;
        await withStagedTextbookFile(file, (newPath) => invoke('textbooks_relink', { id: node.id, newPath }));
      } else {
        const { open } = await import('@tauri-apps/plugin-dialog');
        const ext = node.name.includes('.') ? node.name.split('.').pop()?.toLowerCase() : undefined;
        const selected = await open({
          multiple: false,
          title: t('textbook:relink.dialogTitle'),
          filters: ext ? [{ name: node.name, extensions: [ext] }] : undefined,
        });
        if (!selected || typeof selected !== 'string') return;
        await invoke('textbooks_relink', { id: node.id, newPath: selected });
      }
      showGlobalNotification('success', t('textbook:relink.success'));
      setRelinkTick((c) => c + 1);
    } catch (err: unknown) {
      showGlobalNotification('error', getErrorMessage(err), t('textbook:relink.failed'));
    } finally {
      isRelinkingRef.current = false;
      setIsRelinking(false);
    }
  }, [isRelinking, node.id, node.name, t]);

  // ★ 用系统默认应用打开原文件（不支持预览类型的逃生出口）
  const handleOpenExternal = useCallback(async (path: string) => {
    setIsOpeningExternal(true);
    try {
      await openFileExternally(path);
    } catch (err: unknown) {
      showGlobalNotification('error', getErrorMessage(err));
    } finally {
      setIsOpeningExternal(false);
    }
  }, []);

  const relinkAction = {
    id: 'relink',
    label: t('textbook:relink.action'),
    onClick: () => { void handleRelink(); },
    variant: 'default' as const,
    loading: isRelinking,
  };

  // 超时覆盖原路径探测和实际文件读取。重试同时废弃两者的旧结果。
  const retryPdfLoad = useCallback(() => {
    setPdfInitTimedOut(false);
    setRelinkTick(tick => tick + 1);
  }, []);
  useEffect(() => {
    setPdfInitTimedOut(false);
    if (!loadPdf || pdfFilePath || pdfFile || pdfError) return;
    const timer = window.setTimeout(() => {
      setPdfInitTimedOut(true);
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [loadPdf, pdfFilePath, pdfFile, pdfError, relinkTick]);

  // ★ 非 PDF 内容加载超时检测（读文件 / VFS invoke 挂起时给用户重试出口）
  useEffect(() => {
    if (!needsFileContent || fileContent || contentError || !contentLoading) {
      setContentLoadTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setContentLoadTimedOut(true);
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [needsFileContent, fileContent, contentError, contentLoading, contentRetryCount]);

  // 非 PDF 内容首次加载视图（超时后显示提示 + 重试/重新关联按钮，与 PDF 初始态一致）
  const contentLoadingView = (
    <PreviewStatus
      tone="loading"
      title={t('common:loading')}
      description={contentLoadTimedOut ? t('textbook:loading.timeout') : undefined}
      actions={
        contentLoadTimedOut
          ? [
              { id: 'retry', label: t('common:retry'), onClick: retryContentLoad, variant: 'default' },
              relinkAction,
            ]
          : undefined
      }
    />
  );

  // ★ 移除 filePath 为空时的硬性错误，改为在内容加载失败时显示错误
  // 因为从 attachments 迁移的文件可能没有 filePath，但可以通过 vfs_get_attachment_content 获取内容
  
  if (isPdf && !loadPdf) return null;
  if (isPdf && !effectiveFilePath && !pdfFile) {
    if (pdfError) {
      return (
        <PreviewStatus
          tone="error"
          title={pdfError}
          description={t('textbook:relink.hint')}
          actions={[
            { id: 'retry', label: t('common:retry'), onClick: retryPdfLoad, variant: 'default' },
            relinkAction,
          ]}
        />
      );
    }
    // 初始状态，等待加载（超时后显示提示 + 重试按钮）
    return (
      <PreviewStatus
        tone="loading"
        title={t('common:loading')}
        description={pdfInitTimedOut ? t('textbook:loading.timeout') :
          isPdfLargeFile ? t('textbook:loading.largeFile') : undefined}
        actions={
          pdfInitTimedOut
            ? [
                { id: 'retry', label: t('common:retry'), onClick: retryPdfLoad, variant: 'default' },
                relinkAction,
              ]
            : undefined
        }
      />
    );
  }
  
  const contentFailure = (title: string) => (
    <PreviewStatus
      tone="error"
      title={title}
      actions={[
        { id: 'retry', label: t('common:retry'), onClick: retryContentLoad, variant: 'default' },
        relinkAction,
      ]}
    />
  );
  if (contentError) return contentFailure(contentError);

  const showRichToolbar = isOffice && !!fileContent && !!previewType;
  const renderRichDocumentPreview = (
    kind: 'docx' | 'xlsx' | 'pptx',
    content: string | OfficeStreamSource
  ) => (
    <RichDocumentPreview
      resourceType="textbook"
      isActive={isActive}
      isVisible={isVisible}
      readOnly={readOnly}
      focusScopeId={focusScopeId}
      onSaveStateChange={onSaveStateChange}
      kind={kind}
      {...typeof content === 'string' ? { base64Content: content } : {
        streamSource: content,
        streamErrorFallback: contentFailure(t('learningHub:file.loadFailed')),
      }}
      fileName={node.name}
      resourceId={node.id}
      showToolbar={showRichToolbar}
      previewType={toToolbarPreviewType(previewType)}
      zoomScale={zoomScale}
      fontScale={fontScale}
      onZoomChange={setZoomScale}
      onFontChange={setFontScale}
      onZoomReset={resetZoom}
      onFontReset={resetFont}
      fallback={<LoadingSpinner />}
      rootClassName="bg-background"
    />
  );

  // ★ stale-while-revalidate：同一节点重新加载（如重新关联后刷新）时保留已渲染内容，
  // 仅在完全没有内容时显示加载视图；不同教材的内部视图由 node.id 隔离。

  if (isOffice) {
    return content ? renderRichDocumentPreview(resolvedPreviewType, content) : contentLoadingView;
  }

  if (isEpub) {
    if (!fileContent) {
      return contentLoadingView;
    }
    return (
      <EpubPreview
        base64Content={fileContent}
        fileName={node.name}
        resourceId={node.id}
        metadataProgress={readingProgress}
        onProgressChange={handleProgressChange}
        isActive={isActive}
      />
    );
  }

  // 纯文本预览
  if (isText) {
    // ★ 空字符串是合法内容（空文件），由 TextFilePreview 渲染空状态；仅 null 表示仍在加载
    if (fileContent === null) {
      return contentLoadingView;
    }
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
        {/* orientation="both"：代码类（whitespace-pre）/CSV 表格（w-max）会横向溢出，
            仅纵向滚动时溢出内容不可达（窄屏尤甚）；真实 overflow-x:auto 同时让
            三屏手势豁免逻辑正确识别横向可滚动容器 */}
        <CustomScrollArea className="min-h-0 flex-1" orientation="both">
          <TextFilePreview
            content={fileContent}
            fileName={node.name}
            resourceId={node.id}
            sourceRevision={String(node.metadata?.contentHash || node.updatedAt || '')}
            focusScopeId={focusScopeId}
            isActive={isActive}
            canCoEdit={isActive && !readOnly}
            onConvertToNote={markdownConversionHandler(node, readOnly)}
          />
        </CustomScrollArea>
      </div>
    );
  }
  
  // 不支持预览的文件类型（如 PPTX）
  if (isUnsupported) {
    // 从文件名获取扩展名
    const ext = node.name.split('.').pop()?.toUpperCase() || '';
    return (
      <PreviewStatus
        tone="empty"
        icon="file"
        title={node.name}
        description={t('learningHub:textbook.unsupportedPreview', { ext })}
        actions={
          effectiveFilePath && canOpenFilesExternally()
            ? [{
                id: 'openExternal',
                label: t('common:openExternal'),
                onClick: () => { void handleOpenExternal(effectiveFilePath); },
                variant: 'default',
                loading: isOpeningExternal,
              }]
            : undefined
        }
      />
    );
  }

  // PDF 预览：直接渲染 TextbookPdfViewer（内部已自带全高 flex 容器，避免双层套娃包装）
  // 优先使用 filePath（本地文件），否则使用从数据库加载的 pdfFile
  return (
    <TextbookPdfViewer
      focusScopeId={focusScopeId}
      isActive={isVisible}
      file={pdfFile}
      filePath={effectiveFilePath || ''}
      fileName={node.name}
      selectedPages={selectedPages}
      selectionTarget={selectionTarget}
      onPageSelectionChange={handlePageSelectionChange}
      onExportSelectedPages={handleExportSelectedPages}
      focusRequest={focusRequest}
      onFocusHandled={handleFocusHandled}
      readingProgress={readingProgress}
      onProgressChange={handleProgressChange}
      resourcePath={node.path}
      bookmarks={bookmarks}
      onBookmarksChange={handleBookmarksChange}
      onQuoteToChat={handleQuoteToChat}
      selectionSourceId={node.sourceId || node.id}
      toolbarVariant={pdfToolbarVariant}
    />
  );
};

const TextbookContentView: React.FC<ContentViewProps> = (props) => (
  <PreviewProvider>
    <TextbookContentViewInner key={props.node.id} {...props} />
  </PreviewProvider>
);

export default TextbookContentView;
