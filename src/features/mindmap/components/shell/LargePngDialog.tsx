import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretRight, FilePng, FileSvg, FileZip, TreeStructure } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog, DsDialogBody, DsDialogDescription, DsDialogHeader, DsDialogTitle } from '@/components/ui/DsDialog';
import type { ExportPhase, LargePngChoice, LargePngInfo, PngSettings } from '../../utils/exporters';
import { PngSettingsPanel, type PngPreviewSource } from './PngSettingsPanel';

export interface LargePngDialogHandle {
  configure: (source: PngPreviewSource) => Promise<PngSettings | null>;
  choose: (info: LargePngInfo) => Promise<LargePngChoice>;
  begin: () => void;
  isCancelled: () => boolean;
  progress: (done: number, total: number, phase?: ExportPhase) => boolean;
  close: () => void;
}

type View =
  | { kind: 'settings'; source: PngPreviewSource }
  | { kind: 'large'; info: LargePngInfo }
  | { kind: 'packing'; phase: ExportPhase; done: number; total: number };
type Answer = LargePngChoice | PngSettings;

/** 快捷 PNG 仅在整图放不下时询问。显式设置和大图共用取消、打包进度及卸载清理。 */
export const LargePngDialog = forwardRef<LargePngDialogHandle>(function LargePngDialog(_, ref) {
  const { t } = useTranslation('mindmap');
  const [view, setView] = useState<View | null>(null);
  const pending = useRef<((choice: Answer) => void) | null>(null);
  const active = useRef(false);
  const phase = useRef<ExportPhase>('prepare');
  const displayedPercent = useRef(-1);
  const begin = useCallback((next: ExportPhase = 'prepare') => {
    active.current = true;
    phase.current = next;
    displayedPercent.current = -1;
    setView({ kind: 'packing', phase: next, done: 0, total: 0 });
  }, []);
  const choose = useCallback((choice: Answer) => {
    if (choice === 'cancel') {
      active.current = false;
      setView(null);
    } else {
      const branches = typeof choice === 'object' ? choice.byBranch : choice === 'branches';
      begin(branches ? 'branches' : choice === 'tiles' ? 'tiles' : 'prepare');
    }
    pending.current?.(choice);
    pending.current = null;
  }, [begin]);

  useEffect(() => () => {
    pending.current?.('cancel');
    active.current = false;
  }, []);

  useImperativeHandle(ref, () => ({
    configure: source => new Promise<PngSettings | null>(resolve => {
      pending.current = answer => resolve(typeof answer === 'object' ? answer : null);
      setView({ kind: 'settings', source });
    }),
    choose: info => new Promise<LargePngChoice>(resolve => {
      pending.current = answer => resolve(typeof answer === 'string' ? answer : 'cancel');
      setView({ kind: 'large', info });
    }),
    begin,
    isCancelled: () => !active.current,
    progress: (done, total, next = phase.current) => {
      if (!active.current) return false;
      // 每个文件和 ZIP 数据块都能立即响应取消。界面按整数百分比更新，
      // 避免导出数千个小分支时反复渲染同一进度和播报相同状态。
      const percent = total ? Math.floor(done * 100 / total) : -1;
      if (phase.current !== next || displayedPercent.current !== percent) {
        phase.current = next;
        displayedPercent.current = percent;
        setView(v => v?.kind === 'packing' ? { ...v, done, total, phase: next } : v);
      }
      return true;
    },
    close: () => choose('cancel'),
  }), [begin, choose]);

  if (!view) return null;
  if (view.kind === 'packing') {
    const { done, total, phase } = view;
    const archive = phase === 'branches' || phase === 'tiles';
    const label = !total ? t('export.pngPreparing') :
      archive && done === total ? t('export.pngPacking', { total }) :
      t(phase === 'branches' ? 'export.pngBranchProgress' : phase === 'tiles' ? 'export.splitProgress'
        : phase === 'encode' ? 'export.pngEncoding' : 'export.pngCapturing', { done, total });
    return (
      <div className="mm-export-progress" data-testid="mm-export-progress">
        <span className="mm-export-detail">{label}</span>
        <span className="mm-export-compact" title={label}>
          {total && done < total ? t('export.pngPercent', { percent: Math.floor(done * 100 / total) })
            : t(archive && total ? 'export.pngFinishing' : 'export.pngPreparing')}
        </span>
        <progress aria-label={label} value={done < total ? done : undefined} max={total || 1} />
        <DsButton variant="ghost" size="sm" onClick={() => choose('cancel')} data-testid="mm-export-cancel">
          {t('common:cancel')}
        </DsButton>
      </div>
    );
  }
  const info = view.kind === 'large' ? view.info : null;
  const title = t(view.kind === 'settings' ? 'export.pngSettings' : 'export.largeTitle');
  const choices = info ? [
    { id: 'tiles', icon: FileZip, label: t('export.splitPng'), hint: t('export.splitHint', { total: info.total }) },
    ...(info.branches ? [{ id: 'branches' as const, icon: TreeStructure, label: t('export.pngBranchZip'),
      hint: t('export.pngBranchCount', { count: info.branches }) }] : []),
    { id: 'svg', icon: FileSvg, label: t('export.wholeSvg'), hint: t('export.svgHint') },
    { id: 'overview', icon: FilePng, label: t('export.singlePng'), hint: t('export.overviewSize', { width: info.width, height: info.height }) },
  ] as const : [];
  return (
    <DsDialog open onOpenChange={open => { if (!open) choose('cancel'); }}
      maxWidth={view.kind === 'settings' ? 'max-w-3xl' : 'max-w-md'} aria-label={title}>
      <DsDialogHeader>
        <DsDialogTitle>{title}</DsDialogTitle>
        {info && <DsDialogDescription>{t('export.largeHint')}</DsDialogDescription>}
      </DsDialogHeader>
      <DsDialogBody className="mm-png-options">
        {view.kind === 'settings' && <PngSettingsPanel source={view.source} onConfirm={choose} />}
        {choices.map(({ id, icon: Icon, label, hint }) => (
          <DsButton key={id} variant="ghost" className="mm-png-choice"
            onClick={() => choose(id)} data-testid={`mm-export-${id === 'svg' ? 'full-svg' : id}`}>
            <Icon size={24} aria-hidden />
            <span className="flex-1">{label}<small>{hint}</small></span>
            <CaretRight size={16} aria-hidden />
          </DsButton>
        ))}
        <DsButton variant="ghost" size="lg" onClick={() => choose('cancel')} data-testid="mm-export-cancel">
          {t('common:cancel')}
        </DsButton>
      </DsDialogBody>
    </DsDialog>
  );
});
