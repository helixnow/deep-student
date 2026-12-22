import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowBendUpLeft, ArrowBendUpRight, CaretDown, Check, CircleNotch, DotsThree, FloppyDisk,
  PencilSimple, Presentation, TextB, TextItalic, TextUnderline,
} from '@phosphor-icons/react';
import { vfsFileApi } from '@/api/vfsFileApi';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DsButton } from '@/components/ui/DsButton';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuSeparator, AppMenuTrigger } from '@/components/ui/app-menu';
import { emitDstuFolderChange } from '@/dstu/folderEvents';
import { dispatchTypedEvent } from '@/events/registry';
import { registerContentDirtyChecker, registerContentSaveHandler } from '@/shared/content/contentDirtyRegistry';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { getErrorMessage } from '@/utils/errorUtils';
import type { RichDocumentPreviewProps } from '../RichDocumentPreview';
import { stepZoom, ZOOM_PRESETS } from '../previewUtils';
import { OfficeViewport } from './OfficeViewport';
import { OfficeParts } from './OfficeParts';
import { OfficePresentation } from './OfficePresentation';
import { OfficeSelectionActions } from './OfficeSelectionActions';
import { officePages } from './officeViewportGeometry';
import type { OfficeClient, OfficeFormat, OfficeInfo } from './officeClient';

const mime: Record<OfficeFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

interface Props extends RichDocumentPreviewProps { client: OfficeClient; onFallback: () => void }

function sameGeometry(a: OfficeInfo, b: OfficeInfo) {
  return a.width === b.width && a.height === b.height && a.rectangles === b.rectangles &&
    a.part === b.part && a.parts.length === b.parts.length &&
    a.parts.every((part, index) => part.name === b.parts[index]?.name);
}

function Tool({ title, onClick, pressed, disabled, children, className = '', buttonRef }: {
  title: string; onClick: () => void; pressed?: boolean; disabled?: boolean;
  children: React.ReactNode; className?: string; buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <DsButton ref={buttonRef} size="icon" iconOnly variant="ghost" title={title} aria-label={title} aria-pressed={pressed}
      disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={onClick}
      className={'!h-8 !w-8 shrink-0 ' + (pressed ? 'bg-accent text-accent-foreground ' : '') + className}>
      {children}
    </DsButton>
  );
}

export default function OfficeEditor({
  client, base64Content, fileName, resourceId, resourceType = 'file', kind, isActive = true, focusScopeId,
  onZoomChange, zoomScale, readOnly, onSaveStateChange, onFallback, onDownload, isDownloading,
}: Props) {
  const { t } = useTranslation('learningHub');
  const [info, setInfo] = useState(client.state.info);
  const [revision, setRevision] = useState(client.state.revision);
  const [saved, setSaved] = useState(revision);
  const [{ selection, version }, setSelection] = useState({
    selection: client.state.selection, version: client.selectionVersion,
  });
  const [editing, setEditing] = useState(false);
  const [part, setPart] = useState(kind === 'docx' ? 0 : info.part);
  const [jump, setJump] = useState<{ part: number }>();
  const [presenting, setPresenting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copy, setCopy] = useState<{ name: string; id: string }>();
  const [failure, setFailure] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const restorePlayFocus = useRef(false);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node || presenting) return;
    if (restorePlayFocus.current && isActive) playButton.current?.focus({ preventScroll: true });
    restorePlayFocus.current = false;
    const measure = () => setWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [presenting, isActive]);
  const compact = width < 400;
  const showHistory = width >= 570;
  const showFormatting = width >= 700;
  const inFlight = useRef<Promise<void>>();
  const pages = useMemo(() => officePages(info), [info]);
  const dirty = revision !== saved;
  const editable = editing && !readOnly;
  const sourceId = dirty ? undefined : copy?.id ?? resourceId;
  const sourceName = dirty ? t('officeEditor.draft', { name: fileName }) : copy?.name ?? fileName;
  const copyName = t('officeEditor.copyName', { name: fileName.replace(/\.(docx|pptx|xlsx)$/i, ''), format: kind });

  useEffect(() => client.subscribe(next => {
    setInfo(previous => sameGeometry(previous, next.info) ? previous : next.info);
    if (kind !== 'docx') setPart(next.info.part);
    setRevision(next.revision);
    const version = client.selectionVersion;
    setSelection(previous => previous.selection === next.selection && previous.version === version
      ? previous : { selection: next.selection, version });
  }), [client, kind]);

  useEffect(() => {
    onSaveStateChange?.(saving ? 'saving' : dirty ? 'dirty' : 'saved');
  }, [saving, dirty, onSaveStateChange]);

  const saveCopy = useCallback(() => {
    if (inFlight.current) return inFlight.current;
    if (readOnly || !client.dirty) return Promise.resolve();
    setSaving(true);
    const save = async () => {
      const snapshot = await client.snapshot();
      const { file, sourceId } = await vfsFileApi.upload({
        name: copyName, base64Content: snapshot.base64, mimeType: mime[kind],
        fileType: 'document', duplicateMode: 'independent',
      });
      client.markSaved(snapshot.revision);
      setSaved(snapshot.revision);
      setCopy({ id: file.id || sourceId, name: file.fileName });
      emitDstuFolderChange({ kind: 'item-added', itemId: file.id, itemType: 'file', folderId: null });
      showGlobalNotification('success', t('officeEditor.saved', { name: file.fileName }));
    };
    inFlight.current = save().finally(() => {
      inFlight.current = undefined;
      setSaving(false);
    });
    return inFlight.current;
  }, [client, copyName, kind, readOnly, t]);

  useEffect(() => {
    if (!resourceId || readOnly) return;
    const off = registerContentDirtyChecker(resourceType, resourceId, () => client.dirty);
    const offSave = registerContentSaveHandler(resourceType, resourceId, async () => {
      await saveCopy();
      // A close request may have joined a save while the user was still typing.
      if (client.dirty) throw new Error('Office document changed during save');
    });
    return () => { off(); offSave(); };
  }, [client, resourceType, resourceId, saveCopy, readOnly]);

  const actionFailed = useCallback((error: unknown) => {
    if ((error as Error)?.name !== 'AbortError') {
      showGlobalNotification('error', t('officeEditor.failed', { reason: getErrorMessage(error) }));
    }
  }, [t]);
  const viewFailed = useCallback((error: unknown) => {
    if ((error as Error)?.name !== 'AbortError') setFailure(true);
  }, []);
  const select = useCallback(async (index: number) => {
    if (index < 0 || index >= pages.length || presenting) return false;
    if (kind === 'docx') {
      setPart(index);
      setJump({ part: index });
    } else {
      await client.setPart(index);
    }
    return true;
  }, [client, pages.length, kind, presenting]);
  const navigate = useCallback((index: number) => { void select(index).catch(actionFailed); }, [select, actionFailed]);
  useEffect(() => {
    if (!isActive || !sourceId || presenting) return;
    return getAppKernel().anchors.registerAnchorRevealHandler('custom', {
      scopeId: focusScopeId,
      canHandle: anchor => anchor.namespace === 'office' && anchor.resourceId === sourceId ? 'exact-focused' : false,
      reveal: (anchor, { signal }) => {
        const match = /^(docx|xlsx|pptx):([1-9]\d*)$/.exec(anchor.locator);
        if (!match || signal?.aborted || match[1] !== kind) return false;
        return select(Number(match[2]) - 1);
      },
    });
  }, [sourceId, isActive, focusScopeId, kind, select, presenting]);

  const keydown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // Portalled menus and other panes own their own shortcuts, regardless of pointer position.
    if (!isActive || event.defaultPrevented || event.nativeEvent.isComposing ||
        !(event.ctrlKey || event.metaKey) || event.altKey || !event.currentTarget.contains(event.target as Node)) return;
    const save = event.key.toLowerCase() === 's' && !readOnly;
    if (!save && !['+', '=', '-', '0'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (save) void saveCopy().catch(actionFailed);
    else onZoomChange(event.key === '0' ? 1 : stepZoom(zoomScale, event.key === '-' ? -1 : 1));
  };

  const run = (cmd: Parameters<OfficeClient['command']>[0]) => { void client.command(cmd).catch(actionFailed); };
  const formatActions = [
    ['Bold', t('officeEditor.bold'), TextB],
    ['Italic', t('officeEditor.italic'), TextItalic],
    ['Underline', t('officeEditor.underline'), TextUnderline],
  ] as const;

  if (presenting) {
    return <OfficePresentation client={client} info={info} current={part} isActive={isActive} onExit={index => {
      restorePlayFocus.current = isActive;
      setPresenting(false);
      if (index !== info.part) void client.setPart(index).catch(actionFailed);
    }} />;
  }

  return (
    <div ref={root} onKeyDown={keydown} data-rich-document-preview={kind} data-office-editor={editable ? 'edit' : 'read'}
      className="@container relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background">
      <div className="flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border/40 px-1.5 text-muted-foreground [scrollbar-width:thin]"
        role="group" aria-label={t('officeEditor.tools')}>
        <OfficeParts client={client} info={info} current={part} onSelect={navigate} refresh={revision} />
        {!compact && <AppMenu mode="dropdown">
          <AppMenuTrigger className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs tabular-nums hover:bg-accent"
            aria-label={t('previewToolbar.currentZoom', { value: Math.round(zoomScale * 100) + '%' })}>
            {Math.round(zoomScale * 100)}%<CaretDown size={12} aria-hidden />
          </AppMenuTrigger>
          <AppMenuContent align="start" width={160}>
            {ZOOM_PRESETS.map(scale => <AppMenuItem key={scale} checked={scale === zoomScale} onClick={() => onZoomChange(scale)}>
              {scale === 1 && kind !== 'xlsx' ? t('officeEditor.fit') : Math.round(scale * 100) + '%'}
            </AppMenuItem>)}
          </AppMenuContent>
        </AppMenu>}
        {kind === 'pptx' && <Tool buttonRef={playButton} title={t('officeSlides.start')} onClick={() => setPresenting(true)}>
          <Presentation size={17} />
        </Tool>}
        {editable && showHistory && (
          <div className="flex shrink-0 items-center">
            <Tool title={t('officeEditor.undo')} onClick={() => run('Undo')}><ArrowBendUpLeft size={16} /></Tool>
            <Tool title={t('officeEditor.redo')} onClick={() => run('Redo')}><ArrowBendUpRight size={16} /></Tool>
            {showFormatting && formatActions.map(([cmd, title, Icon]) =>
              <Tool key={cmd} title={title} onClick={() => run(cmd)}><Icon size={16} /></Tool>)}
          </div>
        )}
        <span className="flex-1" />
        <OfficeSelectionActions format={kind} fileName={sourceName} resourceId={sourceId} part={part}
          partName={kind === 'xlsx' ? info.parts[part]?.name : t(kind === 'docx' ? 'officeEditor.page' : 'officeEditor.slide', { n: part + 1 })}
          selection={selection} version={version} editing={editable} readOnly={readOnly}
          selectionAfterInput={() => client.selectionAfterInput()}
          onApply={async (before, after) => {
            if (readOnly || !await client.replaceSelection(version, before, after)) throw new Error(t('officeEditor.changed'));
            setEditing(true);
          }} />
        {!readOnly && <>
          <Tool title={t(editable ? 'officeEditor.finish' : 'officeEditor.edit')} pressed={editable}
            onClick={() => setEditing(!editing)}><PencilSimple size={16} /></Tool>
          {(dirty || editable || copy) && (
            <DsButton size="sm" variant={dirty ? 'primary' : 'ghost'} disabled={!dirty || saving}
              title={t('officeEditor.save')} aria-label={t('officeEditor.save')} className="shrink-0 gap-1 !px-2 text-xs"
              onClick={() => void saveCopy().catch(actionFailed)}>
              {saving ? <CircleNotch size={16} className="animate-spin" /> : !dirty && copy ? <Check size={16} /> : <FloppyDisk size={16} />}
              <span className="hidden @[490px]:inline">{t(!dirty && copy ? 'officeEditor.savedLabel' : 'officeEditor.save')}</span>
            </DsButton>
          )}
        </>}
        <AppMenu mode="dropdown">
          <AppMenuTrigger asChild>
            <DsButton variant="ghost" size="icon" className="!h-8 !w-8 shrink-0" aria-label={t('officeEditor.more')} title={t('officeEditor.more')}>
              <DotsThree size={19} weight="bold" />
            </DsButton>
          </AppMenuTrigger>
          <AppMenuContent align="end" width={220}>
            {compact && <>
              <AppMenuItem onClick={() => onZoomChange(stepZoom(zoomScale, 1))}>{t('previewToolbar.zoomIn')}</AppMenuItem>
              <AppMenuItem onClick={() => onZoomChange(stepZoom(zoomScale, -1))}>{t('previewToolbar.zoomOut')}</AppMenuItem>
              <AppMenuItem onClick={() => onZoomChange(1)}>{t('previewToolbar.resetZoom')} · {Math.round(zoomScale * 100)}%</AppMenuItem>
              <AppMenuSeparator />
            </>}
            {editable && !showFormatting && <>
              {!showHistory && <>
                <AppMenuItem onClick={() => run('Undo')}>{t('officeEditor.undo')}</AppMenuItem>
                <AppMenuItem onClick={() => run('Redo')}>{t('officeEditor.redo')}</AppMenuItem>
              </>}
              {formatActions.map(([cmd, title]) => <AppMenuItem key={cmd} onClick={() => run(cmd)}>{title}</AppMenuItem>)}
              <AppMenuSeparator />
            </>}
            {copy && <AppMenuItem disabled={dirty} onClick={() => dispatchTypedEvent('NAVIGATE_TO_VIEW', {
              view: 'learning-hub', openResource: '/' + copy.id,
            })}>{t('officeEditor.openCopy')}</AppMenuItem>}
            {onDownload && <AppMenuItem disabled={isDownloading} onClick={() => void onDownload()}>{t('officeEditor.original')}</AppMenuItem>}
            <AppMenuItem disabled={dirty || saving} onClick={onFallback}>{t('officeEditor.lightweight')}</AppMenuItem>
          </AppMenuContent>
        </AppMenu>
      </div>
      {failure ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4 text-sm">
          <p>{t('officeEditor.viewFailed')}</p>
          <DsButton variant="outline" onClick={() => setFailure(false)}>{t('officeEditor.retry')}</DsButton>
          {!client.dirty && <DsButton variant="ghost" onClick={onFallback}>{t('officeEditor.lightweight')}</DsButton>}
        </div>
      ) : (
        <OfficeViewport client={client} info={info} zoom={zoomScale} part={part} jump={jump} base64Content={base64Content}
          onPartChange={kind === 'docx' ? setPart : navigate} editing={editable} onError={viewFailed}
          onInputError={actionFailed} onZoomChange={onZoomChange} refresh={revision} />
      )}
    </div>
  );
}
