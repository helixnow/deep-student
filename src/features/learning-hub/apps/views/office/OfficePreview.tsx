import React, { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { base64ToBlob } from '@/utils/base64FileUtils';
import { getErrorDetails } from '@/utils/errorUtils';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { DsButton } from '@/components/ui/DsButton';
import type { CustomSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { PreviewStatus } from '../PreviewStatus';
import { normalizeBase64 } from '../previewUtils';
import type { DocumentPreviewProps } from '../RichDocumentPreview';
import { convertOffice, convertOfficeSource, OfficeClient, officeCapabilities } from './officeClient';

const OfficeEditor = lazy(() => import('./OfficeEditor'));
const TextbookPdfViewer = lazy(() => import('@/features/pdf/components/TextbookPdfViewer'));
type Loaded = { client: OfficeClient } | { pdf: File | string; pages: number } | 'lightweight' | 'equations' | 'failed';

function hasUnsupportedContent(reason: unknown) {
  const { message, code } = getErrorDetails(reason);
  return message === 'OFFICE_UNSUPPORTED_CONTENT' || code === 'OFFICE_UNSUPPORTED_CONTENT';
}

function ConvertedPreview({ pdf, pages, source, onWordTarget }: {
  pdf: File | string; pages: number; source: DocumentPreviewProps; onWordTarget?: (anchor: CustomSemanticAnchor) => void;
}) {
  const { resourceId, isActive, focusScopeId, fileName, kind } = source;
  const [selected, select] = useState(new Set<number>());
  const [focus, setFocus] = useState<{ pageNumber: number; requestId: number }>();
  useEffect(() => {
    if (!resourceId || isActive === false) return;
    return getAppKernel().anchors.registerAnchorRevealHandler('custom', {
      scopeId: focusScopeId,
      canHandle: anchor => anchor.namespace === 'office' && anchor.resourceId === resourceId ? 'exact-focused' : false,
      reveal: (anchor, { signal }) => {
        const [format, value] = anchor.locator.split(':');
        const pageNumber = Number(value);
        if (onWordTarget && !signal?.aborted && kind === 'docx' && format === kind && anchor.params?.paragraph) {
          onWordTarget(anchor);
          return true;
        }
        if (signal?.aborted || kind !== format || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pages) return false;
        setFocus({ pageNumber, requestId: Date.now() });
        return true;
      },
    });
  }, [resourceId, focusScopeId, isActive, kind, pages, onWordTarget]);
  return (
    <TextbookPdfViewer file={typeof pdf === 'string' ? null : pdf} filePath={typeof pdf === 'string' ? pdf : ''}
      fileName={fileName} isActive={source.isVisible ?? isActive}
      toolbarVariant="preview" enableAutoPrepare={false} selectedPages={selected}
      onPageSelectionChange={select} focusRequest={focus} onFocusHandled={() => setFocus(undefined)} />
  );
}

export default function OfficePreview(props: DocumentPreviewProps & {
  lightweight: React.ReactNode;
  allowNative: boolean;
  onWordTarget?: (anchor: CustomSemanticAnchor) => void;
}) {
  const { kind, isActive = true, lightweight, allowNative, readOnly = false } = props;
  const { t } = useTranslation('learningHub');
  const [loaded, setLoaded] = useState<Loaded>();
  const streaming = 'streamSource' in props;
  const input = streaming ? props.streamSource : props.base64Content;
  const [content, setContent] = useState(input);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    // A refreshed library entry must not replace an in-progress edit of the same resource.
    if (typeof loaded === 'object' && 'client' in loaded && loaded.client.dirty) return;
    setContent(input);
  }, [input, loaded]);
  const visible = props.isVisible ?? isActive;
  const [activated, setActivated] = useState(visible);
  useEffect(() => { if (visible) setActivated(true); }, [visible]);
  useEffect(() => {
    if (!activated) return;
    let disposed = false;
    let session: OfficeClient | undefined;
    setLoaded(undefined);
    async function load(): Promise<Loaded> {
      if (typeof content !== 'string') return convertOfficeSource(kind, content);
      const caps = await officeCapabilities();
      if (disposed) return 'lightweight';
      const base64 = normalizeBase64(content);
      if (allowNative && caps?.native) {
        try {
          session = await OfficeClient.open(kind, base64, readOnly);
          if (disposed) await session.close();
          return { client: session };
        } catch (reason) {
          // The PDF converter uses the same importer and also drops the equation text box.
          if (kind === 'pptx' && hasUnsupportedContent(reason)) return 'equations';
          // A grid remains interactive in the lightweight spreadsheet viewer.
        }
      }
      if (!disposed && caps?.convert && kind !== 'xlsx') {
        const result = await convertOffice(kind, base64);
        const blob = base64ToBlob(result.base64, 'application/pdf');
        if (blob) return { pdf: new File([blob], 'preview.pdf', { type: blob.type }), pages: result.pageCount };
      }
      return 'lightweight';
    }
    void load().then(result => { if (!disposed) setLoaded(result); }, reason => {
      if (disposed) return;
      if (kind === 'pptx' && hasUnsupportedContent(reason)) setLoaded('equations');
      else setLoaded(typeof content === 'string' ? 'lightweight' : 'failed');
    });
    return () => {
      disposed = true;
      void session?.close().catch(() => undefined);
    };
  }, [activated, allowNative, content, kind, readOnly, attempt]);

  if (loaded === 'failed' && streaming && props.streamErrorFallback) {
    return <>{props.streamErrorFallback}</>;
  }
  if (loaded === 'failed') return (
    <PreviewStatus tone="error" title={t('file.loadFailed')} actions={[
      { id: 'retry', label: t('common:retry'), onClick: () => retry(n => n + 1), variant: 'default' },
      ...(streaming && props.streamOpenAction ? [props.streamOpenAction] : []),
      ...(props.onDownload ? [{
        id: 'save', label: t('file.saveToDevice'), onClick: props.onDownload, loading: props.isDownloading,
        disabled: streaming && props.streamOpenAction?.loading,
      }] : []),
    ]} />
  );
  if (loaded === 'lightweight') return <>{lightweight}</>;
  if (loaded === 'equations') return (
    <div className="flex h-full min-h-0 flex-col">
      <p role="status" className="shrink-0 px-3 py-1.5 text-center text-xs leading-5 text-muted-foreground">
        {t('officeEditor.formulaPreview')}
      </p>
      <div className="min-h-0 flex-1">{lightweight}</div>
    </div>
  );
  const pending = <PreviewStatus tone="loading" title={t('officeEditor.loading')} delayMs={150} />;
  if (!loaded) return pending;
  if ('pdf' in loaded) {
    const viewer = (
      <Suspense fallback={pending}>
        <ConvertedPreview pdf={loaded.pdf} pages={loaded.pages} source={props} onWordTarget={streaming ? undefined : anchor => {
          props.onWordTarget?.(anchor);
          setLoaded('lightweight');
        }} />
      </Suspense>
    );
    if (kind !== 'docx') return viewer;
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 border-b border-border/40 px-3">
          <p className="flex-1 basis-36 text-xs leading-5 text-muted-foreground">{t('officeSelection.convertedHint')}</p>
          {!streaming && <DsButton size="sm" variant="ghost" className="!px-0 text-xs text-primary underline"
            onClick={() => setLoaded('lightweight')}>
            {t('officeEditor.lightweight')}
          </DsButton>}
        </div>
        <div className="min-h-0 min-w-0 flex-1">{viewer}</div>
      </div>
    );
  }
  if (streaming) return pending;
  const { client } = loaded;
  return (
    <Suspense fallback={pending}>
      <OfficeEditor {...props} client={client} onFallback={() => {
        if (client.dirty) return;
        void client.close().catch(() => undefined);
        setLoaded('lightweight');
      }} />
    </Suspense>
  );
}
