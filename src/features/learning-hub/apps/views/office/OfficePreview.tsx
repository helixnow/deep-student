import React, { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { base64ToBlob } from '@/utils/base64FileUtils';
import { getErrorDetails } from '@/utils/errorUtils';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { DsButton } from '@/components/ui/DsButton';
import type { CustomSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { PreviewStatus } from '../PreviewStatus';
import { normalizeBase64 } from '../previewUtils';
import type { RichDocumentPreviewProps } from '../RichDocumentPreview';
import { convertOffice, OfficeClient, officeCapabilities } from './officeClient';

const OfficeEditor = lazy(() => import('./OfficeEditor'));
const TextbookPdfViewer = lazy(() => import('@/features/pdf/components/TextbookPdfViewer'));
type Loaded = { client: OfficeClient } | { pdf: File; pages: number } | 'lightweight' | 'equations';

function hasUnsupportedContent(reason: unknown) {
  const { message, code } = getErrorDetails(reason);
  return message === 'OFFICE_UNSUPPORTED_CONTENT' || code === 'OFFICE_UNSUPPORTED_CONTENT';
}

function ConvertedPreview({ pdf, pages, source, onWordTarget }: {
  pdf: File; pages: number; source: RichDocumentPreviewProps; onWordTarget: (anchor: CustomSemanticAnchor) => void;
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
        if (!signal?.aborted && kind === 'docx' && format === kind && anchor.params?.paragraph) {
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
    <TextbookPdfViewer file={pdf} filePath="" fileName={fileName} isActive={source.isVisible ?? isActive}
      toolbarVariant="preview" enableAutoPrepare={false} selectedPages={selected}
      onPageSelectionChange={select} focusRequest={focus} onFocusHandled={() => setFocus(undefined)} />
  );
}

export default function OfficePreview(props: RichDocumentPreviewProps & {
  lightweight: React.ReactNode;
  allowNative: boolean;
  onWordTarget?: (anchor: CustomSemanticAnchor) => void;
}) {
  const { kind, isActive = true, lightweight, allowNative, readOnly = false } = props;
  const { t } = useTranslation('learningHub');
  const [loaded, setLoaded] = useState<Loaded>();
  const [base64Content, setBase64Content] = useState(props.base64Content);
  useEffect(() => {
    // A refreshed library entry must not replace an in-progress edit of the same resource.
    if (typeof loaded === 'object' && 'client' in loaded && loaded.client.dirty) return;
    setBase64Content(props.base64Content);
  }, [props.base64Content, loaded]);
  const visible = props.isVisible ?? isActive;
  const [activated, setActivated] = useState(visible);
  useEffect(() => { if (visible) setActivated(true); }, [visible]);
  useEffect(() => {
    if (!activated) return;
    let disposed = false;
    let session: OfficeClient | undefined;
    setLoaded(undefined);
    async function load(): Promise<Loaded> {
      const caps = await officeCapabilities();
      if (disposed) return 'lightweight';
      const base64 = normalizeBase64(base64Content);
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
      if (!disposed) setLoaded(kind === 'pptx' && hasUnsupportedContent(reason) ? 'equations' : 'lightweight');
    });
    return () => {
      disposed = true;
      void session?.close().catch(() => undefined);
    };
  }, [activated, allowNative, base64Content, kind, readOnly]);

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
        <ConvertedPreview pdf={loaded.pdf} pages={loaded.pages} source={props} onWordTarget={anchor => {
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
          <DsButton size="sm" variant="ghost" className="!px-0 text-xs text-primary underline"
            onClick={() => setLoaded('lightweight')}>
            {t('officeEditor.lightweight')}
          </DsButton>
        </div>
        <div className="min-h-0 min-w-0 flex-1">{viewer}</div>
      </div>
    );
  }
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
