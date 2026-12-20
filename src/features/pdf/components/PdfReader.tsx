import React, { useState, useCallback, useRef } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { open as dialogOpen } from '@tauri-apps/plugin-dialog';
import { extractFileName } from '@/utils/fileManager';
import { pickWebViewFiles } from '@/utils/pickWebViewFiles';
import { isAndroidMobileShell, isWebUiShell, supportsStreamProtocol } from '@/utils/platform';
import { useTranslation } from 'react-i18next';
import { UploadSimple, WarningCircle, X } from '@phosphor-icons/react';
import useTheme from '@/hooks/useTheme';
import { useMobileHeader } from '@/components/layout';
import { useDesktopHeader } from '@/components/layout/DesktopHeaderContext';
import { TITLEBAR_CONTROL_CLASS, TITLEBAR_ICON_CONTROL_CLASS } from '@/components/layout/desktopTitlebarTokens';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { addTypedEventListener, APP_EVENTS, dispatchAppEvent } from '@/events';
import { DsButton } from '@/components/ui/DsButton';
import { TauriAPI } from '@/utils/tauriApi';
import '../styles/pdf-reader.css';
import { EnhancedPdfViewer } from './EnhancedPdfViewer';
import { usePdfRenderTracker } from '@/utils/pdfDebug';
import { classifyPdfLoadError } from '@/features/learning-hub/apps/views/pdfLoadErrors';

interface ReaderDocument {
  source: File | string;
  name: string;
  version: number;
}

function pdfFile(bytes: Uint8Array, name: string) {
  // 只复制当前视图内的字节，避免把底层缓冲区中前后的无关数据写入 PDF。
  return new File([new Uint8Array(bytes)], name, { type: 'application/pdf' });
}

export const PdfReader: React.FC = () => {
  const { t } = useTranslation(['pdf', 'common']);
  const { isDarkMode } = useTheme();

  const [documentSource, setDocumentSource] = useState<ReaderDocument | null>(null);
  const file = documentSource?.source instanceof File ? documentSource.source : null;
  const externalUrl = typeof documentSource?.source === 'string' ? documentSource.source : null;
  const fileName = documentSource?.name ?? 'document.pdf';
  const [numPages, setNumPages] = useState<number | null>(null);
  const { isSmallScreen } = useBreakpoint();
  const hasDocument = !!documentSource;
  const [pageNumber, setPageNumber] = useState<number>(1);
  // 加载阶段：parsing=pdf.js 解析中；idle=就绪
  const [loadingStage, setLoadingStage] = useState<'idle' | 'parsing'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [errorHint, setErrorHint] = useState<string | null>(null);

  // 切换、关闭和卸载均使上一次选取/读取失效，同时释放 WebView 的临时文件选择器。
  const opening = useRef<AbortController | null>(null);
  const beginOpen = useCallback(() => {
    opening.current?.abort();
    opening.current = new AbortController();
    return opening.current.signal;
  }, []);
  React.useEffect(() => () => opening.current?.abort(), []);
  const containerRef = useRef<HTMLDivElement>(null);

  // ★ Blob URL 生命周期由 effect 管理（而非 useMemo 副作用）：
  // StrictMode / 并发渲染下 useMemo 可能重复执行或结果被丢弃，
  // 在其中 create/revoke 会误 revoke 仍在使用的 URL。
  // state 同时记录 URL 所属的 File：file 切换到新 URL 就绪之间有一次
  // 中间渲染，若只存 URL 会把上一个（将被 revoke 的）blob URL 交给 viewer。
  const [fileBlob, setFileBlob] = useState<{ file: File; url: string } | null>(null);
  React.useEffect(() => {
    if (!file) {
      setFileBlob(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setFileBlob({ file, url });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  // 生成 viewer URL（纯计算，无副作用）
  const viewerUrl = React.useMemo(() => {
    if (file) {
      // blob URL 尚未就绪（或还挂着旧 file 的 URL）时返回 undefined，渲染层会等待
      return fileBlob && fileBlob.file === file ? fileBlob.url : undefined;
    }
    // 外部路径已转为 pdfstream:// 协议 URL，可直接使用
    return externalUrl ?? undefined;
  }, [file, fileBlob, externalUrl]);

  // 渲染追踪
  usePdfRenderTracker('PdfReader', {
    hasFile: hasDocument,
    fileName,
    numPages,
    pageNumber,
    loadingStage,
    hasError: !!error,
  });

  const clearError = useCallback(() => {
    setError(null);
    setErrorHint(null);
  }, []);

  /** 分类加载错误 → 语义化文案 + 提示（与 EnhancedPdfViewer 内部错误面板同一分类源） */
  const applyClassifiedError = useCallback((err: unknown) => {
    const classified = classifyPdfLoadError(err);
    switch (classified.kind) {
      case 'password':
        setError(t('pdf:errors.password_protected'));
        setErrorHint(t('pdf:errors.password_protected_hint'));
        break;
      case 'invalid':
        setError(t('pdf:errors.invalid_pdf'));
        setErrorHint(t('pdf:errors.invalid_pdf_hint'));
        break;
      case 'network':
        setError(t('pdf:errors.stream_failed'));
        setErrorHint(t('pdf:errors.stream_failed_hint'));
        break;
      case 'too-large':
        setError(t('pdf:errors.too_large_simple'));
        setErrorHint(t('pdf:errors.too_large_hint'));
        break;
      default:
        setError(t('pdf:errors.load_failed'));
        setErrorHint(classified.rawMessage || null);
        break;
    }
  }, [t]);

  // 校验及读取成功后再一起提交文件名与来源，失败时保留正在阅读的文档和页码。
  const showDocument = useCallback((source: File | string, name: string) => {
    if (typeof source === 'string' ? !source : !source.size) {
      setError(t('pdf:errors.invalid_file'));
      setErrorHint(null);
      return;
    }
    // 同一路径也可能已替换或修复。显式重新打开时不能复用上一次的 PDF.js 错误状态。
    setDocumentSource(previous => ({ source, name, version: (previous?.version ?? 0) + 1 }));
    setNumPages(null);
    setPageNumber(1);
    setLoadingStage('parsing');
    clearError();
  }, [t, clearError]);

  const handleViewerPageChange = useCallback((idx: number) => {
    setPageNumber(idx + 1);
  }, []);

  const handleViewerDocumentLoad = useCallback((n: number) => {
    setNumPages(n);
    setLoadingStage('idle');
  }, []);

  const readPath = useCallback(async (path: string, name: string, signal: AbortSignal) => {
    try {
      const bytes = await TauriAPI.readFileAsBytes(path);
      if (!signal.aborted) showDocument(pdfFile(bytes, name), name);
    } catch (err) {
      if (!signal.aborted) applyClassifiedError(err);
    }
  }, [showDocument, applyClassifiedError]);

  const handleSelectFile = useCallback(async () => {
    const signal = beginOpen();
    // WebUI 的通用对话框会把文件暂存到服务器。独立阅读只需本地 File。
    if (!isWebUiShell() && !isAndroidMobileShell()) {
      try {
        const selected = await dialogOpen({
          multiple: false,
          directory: false,
          filters: [{ name: 'PDF', extensions: ['pdf'] }],
        });
        if (signal.aborted || !selected || typeof selected !== 'string') return;
        return readPath(selected, extractFileName(selected) || 'document.pdf', signal);
      } catch (err) {
        if (signal.aborted) return;
        // 仅在原生对话框不可用时回退，已选文件读取失败不能再弹一次选择器。
        console.warn('[PdfReader] Native dialog unavailable:', err);
      }
    }
    try {
      const [selected] = await pickWebViewFiles(false, '.pdf,application/pdf', { signal });
      if (signal.aborted || !selected) return;
      const genericType = !selected.type || selected.type === 'application/octet-stream';
      if (selected.type !== 'application/pdf' && !(genericType && /\.pdf$/i.test(selected.name))) {
        setError(t('pdf:errors.invalid_file'));
        setErrorHint(null);
        return;
      }
      showDocument(selected, selected.name || 'document.pdf');
    } catch (err) {
      if (!signal.aborted) applyClassifiedError(err);
    }
  }, [beginOpen, readPath, showDocument, applyClassifiedError, t]);

  const handleClearFile = useCallback(() => {
    opening.current?.abort();
    setDocumentSource(null);
    setNumPages(null);
    setPageNumber(1);
    setLoadingStage('idle');
    clearError();
  }, [clearError]);

  React.useEffect(() => {
    return addTypedEventListener<{ path?: unknown; name?: unknown; data?: unknown }>('OPEN_PDF_FILE', payload => {
      const signal = beginOpen();
      try {
        const detail = payload ?? {};
        const path = typeof detail.path === 'string' ? detail.path : '';
        const name = (typeof detail.name === 'string' && detail.name.trim()) ||
          (path && extractFileName(path)) || 'document.pdf';
        const safeName = /\.pdf$/i.test(name) ? name : name + '.pdf';
        if (detail.data instanceof Uint8Array && detail.data.byteLength) {
          showDocument(pdfFile(detail.data, safeName), safeName);
        } else if (path && supportsStreamProtocol()) {
          showDocument(convertFileSrc(path, 'pdfstream'), safeName);
        } else if (path) {
          void readPath(path, safeName, signal);
        } else {
          setError(t('pdf:errors.invalid_file'));
          setErrorHint(null);
        }
      } catch (err) {
        applyClassifiedError(err);
      }
    });
  }, [t, beginOpen, readPath, showDocument, applyClassifiedError]);

  const fileActions = (mobile: boolean) => hasDocument ? (
    <>
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly={mobile}
        className={mobile ? undefined : TITLEBAR_CONTROL_CLASS}
        aria-label={t('pdf:empty.select_button')}
        onClick={handleSelectFile}
      >
        <UploadSimple size={mobile ? 18 : 14} />
        {!mobile && <span>{t('pdf:empty.select_button')}</span>}
      </DsButton>
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly
        className={mobile ? undefined : TITLEBAR_ICON_CONTROL_CLASS}
        aria-label={t('pdf:actions.close')}
        title={t('pdf:actions.close')}
        onClick={handleClearFile}
      >
        <X size={mobile ? 18 : 14} />
      </DsButton>
    </>
  ) : undefined;

  useMobileHeader('pdf-reader', {
    title: t('common:navigation.pdf_reader'),
    showBackArrow: true,
    onMenuClick: () => dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'chat-v2' }),
    rightActions: fileActions(true),
  }, [t, hasDocument, handleSelectFile, handleClearFile]);

  useDesktopHeader(
    'pdf-reader',
    {
      breadcrumbs: hasDocument
        ? [
            { id: 'pdf-root', label: t('common:navigation.pdf_reader') },
            { id: 'pdf-file', label: fileName },
          ]
        : [{ id: 'pdf-root', label: t('common:navigation.pdf_reader') }],
      actions: fileActions(false),
    },
    [t, hasDocument, fileName, handleSelectFile, handleClearFile],
    !isSmallScreen,
  );

  return (
    <div className={`pdf-reader-container ${isDarkMode ? 'dark-mode' : 'light-mode'}`}>
      {error && (
        <div className="pdf-reader-status ui-drop-in border-b border-destructive/25 bg-destructive/[0.04]" role="alert">
          <WarningCircle size={18} className="pdf-reader-status__icon" aria-hidden />
          <div className="pdf-reader-status__body">
            <p className="pdf-reader-status__title">{error}</p>
            {errorHint && <p className="pdf-reader-status__hint">{errorHint}</p>}
          </div>
          <div className="pdf-reader-status__actions">
            <DsButton variant="ghost" size="sm" onClick={handleSelectFile} className="gap-1.5">
              <UploadSimple size={14} />
              {t('pdf:empty.select_button')}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t('pdf:a11y.close')}
              onClick={clearError}
            >
              <X size={14} />
            </DsButton>
          </div>
        </div>
      )}

      {!hasDocument && !error && (
        <div className="pdf-empty-state ui-rise-in">
          <div className="pdf-empty-state__icon-wrap">
            <UploadSimple size={32} className="empty-icon" />
          </div>
          <h2>{t('pdf:empty.title')}</h2>
          <p>{t('pdf:empty.description')}</p>
          <DsButton variant="primary" size="sm" onClick={handleSelectFile} className="mt-4 gap-1.5">
            <UploadSimple size={16} />
            {t('pdf:empty.select_button')}
          </DsButton>
        </div>
      )}

      {viewerUrl && (
        <div className="pdf-viewer-container" ref={containerRef}>
          <EnhancedPdfViewer
            key={documentSource?.version}
            url={viewerUrl}
            fileName={fileName}
            onPageChange={handleViewerPageChange}
            onDocumentLoad={handleViewerDocumentLoad}
            onFileSelect={handleSelectFile}
            onFileClear={handleClearFile}
            hasFile={hasDocument}
            isDarkMode={isDarkMode}
          />
        </div>
      )}
    </div>
  );
};

export default PdfReader;
