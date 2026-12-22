import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowSquareOut, Check, CircleNotch, DotsThree, FloppyDisk, PencilSimple, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dispatchTypedEvent } from '@/events/registry';
import { registerContentDirtyChecker, registerContentSaveHandler } from '@/shared/content/contentDirtyRegistry';
import { getErrorMessage } from '@/utils/errorUtils';
import type { RichDocumentPreviewProps } from '../RichDocumentPreview';
import type { OfficePackageEdit } from './officePackageEdit';

interface Copy { id: string; name: string; base64: string }

/** The source stays immutable. The active view keeps reading the last saved copy until closed. */
export function useOfficePackageEdit({
  resourceId, resourceType = 'file', base64Content, kind, fileName, readOnly, showToolbar, onSaveStateChange,
  onDownload, isDownloading,
}: RichDocumentPreviewProps, compact = false) {
  const { t } = useTranslation('learningHub');
  const allowed = Boolean(resourceId && showToolbar && !readOnly && kind !== 'docx' && base64Content);
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copy, setCopy] = useState<Copy>();
  const [source, setSource] = useState(base64Content);
  const build = useRef<() => Promise<string>>();
  const pending = useRef<Promise<void>>();
  const onChange = useCallback<OfficePackageEdit['onChange']>(next => {
    build.current = next;
    setDirty(Boolean(next));
  }, []);

  useEffect(() => {
    if (!editing && source !== base64Content) {
      setSource(base64Content);
      setCopy(undefined);
    }
  }, [editing, base64Content, source]);
  useEffect(() => {
    if (allowed) onSaveStateChange?.(saving ? 'saving' : dirty ? 'dirty' : 'saved');
  }, [allowed, onSaveStateChange, dirty, saving]);

  const save = useCallback(() => {
    if (pending.current) return pending.current;
    const snapshot = build.current;
    if (!allowed || !snapshot) return Promise.resolve();
    setSaving(true);
    const persist = async () => {
      const base64 = await snapshot();
      const { saveOfficeCopy, officeCopyName } = await import('./officePackageEdit');
      const name = officeCopyName(fileName, t('officeEditor.copyName', { name: '', format: kind }));
      const result = await saveOfficeCopy(kind, name, base64);
      if (snapshot === build.current) {
        setCopy({ ...result, base64 });
        onChange();
        setEditing(false);
      }
      showGlobalNotification('success', t('officeEditor.saved', { name: result.name }));
    };
    pending.current = persist().finally(() => {
      pending.current = undefined;
      setSaving(false);
    });
    return pending.current;
  }, [allowed, fileName, kind, t, onChange]);

  useEffect(() => {
    if (!allowed || !resourceId) return;
    const off = registerContentDirtyChecker(resourceType, resourceId, () => Boolean(build.current));
    const offSave = registerContentSaveHandler(resourceType, resourceId, async () => {
      await save();
      if (build.current) throw new Error(t('officeEditor.changed'));
    });
    return () => { off(); offSave(); };
  }, [allowed, resourceType, resourceId, t, save]);

  const runSave = () => {
    void save().catch(reason => showGlobalNotification('error', t('officeEditor.failed', { reason: getErrorMessage(reason) })));
  };
  const finish = async () => {
    if (dirty) {
      const { requestContentCloseDecision } = await import('@/features/workbench/apps/content/ContentCloseConfirmation');
      const answer = await requestContentCloseDecision({ description: t('officeEditor.leaveDraft'), offerSave: true });
      if (answer === 'cancel') return;
      if (answer === 'save') { runSave(); return; }
    }
    onChange();
    setEditing(false);
  };
  const button = (label: string, icon: React.ReactNode, click: () => void, primary = false) => (
    <DsButton size="icon" variant={primary ? 'primary' : 'ghost'} iconOnly disabled={saving}
      className={primary ? 'size-7 shrink-0 max-md:size-11 pointer-coarse:size-11' : 'modern-viewer-icon-button max-md:!size-11'}
      aria-label={label} title={label} onClick={click}>
      {icon}
    </DsButton>
  );
  const openCopy = () => {
    if (copy) dispatchTypedEvent('NAVIGATE_TO_VIEW', { view: 'learning-hub', openResource: '/' + copy.id });
  };
  const fileMenu = compact && copy && onDownload;
  const actions = allowed && (
    <div className="modern-viewer-toolbar-group">
      {editing ? <>
        {dirty && button(t('officeEditor.save'), saving ? <CircleNotch className="animate-spin" size={17} /> :
          <FloppyDisk size={17} />, runSave, true)}
        {button(t('officeEditor.finish'), dirty ? <X size={17} /> : <Check size={17} />, () => void finish())}
      </> : <>
        {button(t('officeEditor.edit'), <PencilSimple size={17} />, () => setEditing(true))}
        {fileMenu ? (
          <AppMenu mode="dropdown">
            <AppMenuTrigger asChild>
              <DsButton variant="ghost" size="icon" className="!size-11 shrink-0" aria-label={t('officeEditor.more')}>
                <DotsThree size={17} />
              </DsButton>
            </AppMenuTrigger>
            <AppMenuContent align="start">
              <AppMenuItem onClick={openCopy}>{t('officeEditor.openCopy')}</AppMenuItem>
              <AppMenuItem disabled={isDownloading} onClick={() => void onDownload()}>{t('officeEditor.original')}</AppMenuItem>
            </AppMenuContent>
          </AppMenu>
        ) : copy && button(t('officeEditor.openCopy'), <ArrowSquareOut size={17} />, openCopy)}
      </>}
    </div>
  );
  const editSession: OfficePackageEdit | undefined = allowed ? { editing, saving, onChange } : undefined;
  return { actions, editSession, runSave, copy, content: copy?.base64 ?? (editing ? source : base64Content),
    toolbarDownload: editing || fileMenu ? undefined : onDownload };
}
