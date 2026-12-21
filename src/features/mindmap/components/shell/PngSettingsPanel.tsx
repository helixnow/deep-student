import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretLeft, CaretRight, DownloadSimple } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import type { CanvasExportLayout, MindMapDocument } from '../../types';
import { branchPngSize, renderBranchSvg } from '../../utils/branchPngExport';
import {
  captureRichNodes, exportToPureVectorSvg, PNG_LAYOUT_PADDING, pngOutputSize, richNodeIds, type ImageExportOptions, type PngSettings,
} from '../../utils/exporters';

export interface PngPreviewSource {
  doc: MindMapDocument;
  layout: CanvasExportLayout;
  layoutId: string;
  backgroundColor: string;
}

function movePreview(el: HTMLDivElement | null, fraction: number) {
  if (!el) return;
  el.scrollTop = (el.scrollHeight - el.clientHeight) * fraction;
  el.scrollLeft = (el.scrollWidth - el.clientWidth) * fraction;
}

/** 同一轮预览中，翻页、切换范围和 1×/2× 不重复采集。布局或采样精度变化时取消旧批次。 */
function usePngImages(layout: CanvasExportLayout, sampleScale: number) {
  const ids = useMemo(() => richNodeIds(layout), [layout]);
  const takePreview = useRef<PngSettings['takePreview']>(undefined);
  const [result, setResult] = useState<PngSettings['prepared']>();
  const [failed, setFailed] = useState(false);
  const [done, setDone] = useState(0);
  useEffect(() => {
    setResult(undefined);
    setFailed(false);
    setDone(0);
    if (!ids.length) return;
    let cancelled = false;
    let owner: ImageExportOptions | undefined;
    const pending = captureRichNodes(layout, ids, sampleScale, () =>
      owner ? !!owner.isCancelled?.() : cancelled, (count, total) => {
      if (owner) owner.onPngProgress?.(count, total, 'capture');
      else if (!cancelled) setDone(count);
    });
    takePreview.current = (source, options) => {
      // 点击事件关闭面板与接手预览在同一轮内，React 可以先执行卸载清理。
      if (source !== layout || Math.max(2, options.pngSettings?.scale ?? 2) !== sampleScale) return;
      owner = options;
      return pending;
    };
    pending.then(images => {
      if (!cancelled && !owner && images) setResult({ layout, sampleScale, images });
    }).catch(() => {
      if (!cancelled && !owner) setFailed(true);
    });
    return () => {
      cancelled = true;
      takePreview.current = undefined;
    };
  }, [ids, layout, sampleScale]);
  const prepared = result?.layout === layout && result.sampleScale === sampleScale ? result : undefined;
  return { prepared, takePreview, failed, done, total: ids.length, preparing: !!ids.length && !prepared && !failed };
}

export function PngSettingsPanel({ source, onConfirm }: {
  source: PngPreviewSource;
  onConfirm: (settings: PngSettings) => void;
}) {
  const { t } = useTranslation('mindmap');
  const [scope, setScope] = useState<'whole' | 'branches'>('whole');
  const [scale, setScale] = useState<'1' | '2' | '3'>('2');
  const [index, setIndex] = useState(0);
  const [url, setUrl] = useState('');
  const figure = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number; shortSide: number }>();
  const { layout, doc } = source;
  const { prepared, takePreview, preparing, failed, done, total } = usePngImages(layout, Math.max(2, Number(scale)));
  const { root } = layout;
  const count = root.collapsed ? 0 : root.children.length;
  const byBranch = scope === 'branches';
  const title = (byBranch ? root.children[index] : root).text;
  const preview = size && pngOutputSize(size.width, size.height, Number(scale));
  const branchSize = size && byBranch ? branchPngSize(size.width, size.height, Number(scale)) : null;
  const needsChoice = !byBranch && preview && preview.scale < 1;
  // 和最终导出共用实测高度、公式与图片，不在准备期间显示错误的预计尺寸。
  useEffect(() => {
    setSize(undefined);
    if (preparing) {
      setUrl('');
      return;
    }
    const { doc, ...rest } = source;
    const options = { ...rest, ...prepared?.images, padding: PNG_LAYOUT_PADDING, forRasterization: true };
    const svg = byBranch ? renderBranchSvg(doc, options, index) : exportToPureVectorSvg(doc, options);
    const objectUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [source, byBranch, index, prepared, preparing]);

  const ratio = size ? size.width / size.height : 1;
  const crop = ratio < 0.5 ? 'tall' : ratio > 4 ? 'wide' : undefined;
  // 整图缩到短边不足一个节点时，保留可读局部，支持快速跳转和自由滚动。
  const jump = crop && size && size.shortSide < 36;
  const detail = crop && (!fit || jump) ? crop : undefined;
  useEffect(() => {
    if (size && detail) movePreview(figure.current, 0.5);
  }, [size, detail]);
  return (
    <div className="mm-png-settings">
      <div className="mm-png-preview">
        <div className="mm-png-stage">
          <div ref={figure} className="mm-png-figure" data-crop={detail}
            data-state={preparing ? 'preparing' : failed ? 'error' : 'ready'} aria-busy={preparing}>
            {preparing ? <div role="status" className="mm-png-loading">
              {t('export.pngMeasuring', { done, total })}
              <progress value={done} max={total} />
            </div> : url && <img key={url} src={url} alt={t('export.pngPreview')}
              onLoad={event => {
                const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                const el = figure.current;
                if (!el) return;
                const fitScale = Math.min(el.clientWidth / width, el.clientHeight / height);
                setSize({ width, height, shortSide: Math.min(width, height) * fitScale });
              }} />}
          </div>
        </div>
        <div className="mm-png-pager">
          {byBranch && <DsButton variant="ghost" iconOnly aria-label={t('export.pngPrevious')}
            disabled={!index} onClick={() => setIndex(index - 1)}><CaretLeft size={18} /></DsButton>}
          <span aria-live="polite" className="min-w-0 flex-1 truncate" title={title}>
            {byBranch && <b className="me-2">{index + 1} / {count}</b>}{title}
          </span>
          {crop && !preparing && (jump ?
            <div className="mm-png-jumps">
              {(['pngStart', 'pngMiddle', 'pngEnd'] as const).map((label, i) =>
                <DsButton key={label} variant="ghost" onClick={() => movePreview(figure.current, i / 2)}>
                  {t(`export.${label}`)}
                </DsButton>)}
            </div> :
            <DsButton variant="ghost" className="mm-png-fit" onClick={() => setFit(!fit)}>
              {t(fit ? 'export.pngDetail' : 'export.pngFit')}
            </DsButton>)}
          {byBranch && <DsButton variant="ghost" iconOnly aria-label={t('export.pngNextBranch')}
            disabled={index === count - 1} onClick={() => setIndex(index + 1)}><CaretRight size={18} /></DsButton>}
        </div>
      </div>
      <div className="mm-png-fields">
        {count > 1 && <>
          <strong>{t('export.pngScope')}</strong>
          <SegmentedControl<'whole' | 'branches'> stretch ariaLabel={t('export.pngScope')} value={scope}
            onValueChange={setScope} options={[
              { value: 'whole', label: t(root.id === doc.root.id ? 'export.pngWhole' : 'export.pngCurrent') },
              { value: 'branches', label: t('export.pngBranches') },
            ]} />
        </>}
        <strong>{t('export.pngScale')}</strong>
        <SegmentedControl<'1' | '2' | '3'> stretch ariaLabel={t('export.pngScale')} value={scale}
          onValueChange={setScale} options={(['1', '2', '3'] as const).map(value => ({ value, label: value + '×' }))} />
        <div className="mm-png-hint" aria-live="polite">
          {failed ? <span role="alert">{t('export.pngPreviewError')}</span> : byBranch ? <>
            {size && (branchSize ? t('export.pngSize', branchSize) : t('export.pngBranchSvg'))}
            <br />{t('export.pngBranchNote')}
          </> :
            preview && <>{t('export.pngSize', { width: preview.width, height: preview.height })}
              {preview.scale < Number(scale) && <><br />{t(needsChoice ? 'export.largeHint' : 'export.pngLimit')}</>}</>}
        </div>
        <DsButton size="lg" className="mm-png-confirm" data-testid="mm-png-confirm"
          onClick={() => onConfirm({
            byBranch, scale: Number(scale) as PngSettings['scale'], prepared,
            takePreview: preparing ? takePreview.current : undefined,
          })}>
          <DownloadSimple size={18} />{byBranch ? t('export.pngSaveBranches', { count }) :
            t(needsChoice ? 'export.pngNext' : 'export.pngSave')}
        </DsButton>
      </div>
    </div>
  );
}
