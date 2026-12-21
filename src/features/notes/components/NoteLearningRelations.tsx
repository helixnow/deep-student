import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { DsButton } from '@/components/ui/DsButton';
import { nanoid } from 'nanoid';
import { useTranslation } from 'react-i18next';
import { getErrorMessage } from '@/utils/errorUtils';
import { addTypedEventListener } from '@/events';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { NOTE_RELATIONS_CHANGED, isNoteRelationUsable, noteRelationsService, type NoteRelation, type NoteRelationType, type NoteRelationsService } from '../noteRelations';
import { NoteRelationPreview } from './NoteRelationPreview';
import { NoteRelationTargetPicker } from './NoteRelationTargetPicker';
import { NoteRelationTitle } from './NoteRelationTitle';
import { ArrowSquareOut, Cards, FilePdf, LinkBreak, LinkSimple, PencilSimple, Plus, Question, WarningCircle } from '@phosphor-icons/react';
import '../styles/notes-form-controls.css';
import './NoteLearningRelations.css';

export function NoteLearningRelations(props: { noteId: string; readOnly?: boolean; service?: NoteRelationsService }) {
  // Switching notes remounts the entire draft and invalidates all in-flight callbacks.
  return <RelationsForNote key={props.noteId} {...props} />;
}
function RelationsForNote({ noteId, readOnly, service = noteRelationsService }: { noteId: string; readOnly?: boolean; service?: NoteRelationsService }) {
  const { t } = useTranslation('notes');
  const [relations, setRelations] = useState<NoteRelation[]>([]);
  const [loading, setLoading] = useState(true);
  const idPrefix = useId();
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [type, setType] = useState<NoteRelationType>('source');
  const [resourceId, setResourceId] = useState('');
  const [location, setLocation] = useState('');
  const [editing, setEditing] = useState<NoteRelation>();
  const [selectedLabel, setSelectedLabel] = useState('');
  const [preview, setPreview] = useState<NoteRelation>();
  const [picking, setPicking] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const mounted = useRef(true);
  const sequence = useRef(0);
  const maintenance = useSystemStatusStore((state) => state.maintenanceMode);
  const load = useCallback(async () => {
    const ticket = ++sequence.current;
    try {
      const rows = await service.list(noteId);
      if (!mounted.current || ticket !== sequence.current) return;
      const latest = Array.isArray(rows) ? rows : [];
      setRelations(latest);
      setLoadError('');
      setPreview((current) => current && latest.some((row) =>
        row.id === current.id && row.revision === current.revision && isNoteRelationUsable(row)
      ) ? current : undefined);
      return latest;
    } catch (cause) {
      if (mounted.current && ticket === sequence.current) setLoadError(getErrorMessage(cause));
    } finally {
      if (mounted.current && ticket === sequence.current) setLoading(false);
    }
  }, [noteId, service]);
  useEffect(() => {
    mounted.current = true;
    void load();
    const refresh = (event: Event) => {
      const owner = (event as CustomEvent<{ noteId: string }>).detail?.noteId;
      if (!owner || owner === noteId) void load();
    };
    const disposeChanged = addTypedEventListener<{ noteId: string }>(NOTE_RELATIONS_CHANGED, (_detail, event) => refresh(event));
    const disposeFocus = addTypedEventListener('focus', (_detail, event) => refresh(event));
    return () => { mounted.current = false; disposeChanged(); disposeFocus(); };
  }, [load, noteId]);
  const run = async (action: () => Promise<void>, reloadOnFailure = true) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await action();
    } catch (cause) {
      if (mounted.current && reloadOnFailure) await load();
      if (mounted.current) setError(getErrorMessage(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const locked = readOnly || maintenance || busy || loading;
  const staleDraft = editing && !relations.some((row) => row.id === editing.id && row.revision === editing.revision);
  const changedMessage = t('learning.relations.changed', { defaultValue: '关系已变更或解除，请核对最新列表后重新选择。' });
  const clearTarget = () => { setResourceId(''); setLocation(''); setSelectedLabel(''); };
  const resetDraft = () => { setEditing(undefined); clearTarget(); setFormOpen(false); setError(''); };
  const typeLabel = (value: NoteRelationType) => t(`learning.relations.types.${value}`, { defaultValue: value === 'source' ? '来源 PDF' : value === 'card' ? '关联卡片' : '关联错题' });
  const TypeIcon = (value: NoteRelationType) => value === 'source' ? FilePdf : value === 'card' ? Cards : Question;
  const locatorLabel = type === 'source' ? t('learning.relations.page', { defaultValue: 'PDF 页码' }) : type === 'card' ? t('learning.relations.card_id', { defaultValue: '卡片 ID' }) : t('learning.relations.question_id', { defaultValue: '题目 ID' });
  const title = t('learning.relations.title', { defaultValue: '学习资源关系' });
  const showForm = !readOnly && (formOpen || Boolean(editing));
  const invalidPage = type === 'source' && location.trim() !== '' &&
    (!Number.isInteger(Number(location)) || Number(location) < 1);
  return <section className="notes-rel" aria-label={title}>
    <div className="notes-props-header">
      <LinkSimple size={13} aria-hidden="true" />
      <h3>{title}</h3>
      {relations.length > 0 && <span className="notes-props-count">{relations.length}</span>}
    </div>
    {loading && <p role="status" className="notes-props-empty">{t('learning.loading')}</p>}
    {loadError && <div role="alert" className="notes-props-error">
      <p>{loadError}</p>
      <DsButton variant="ghost" size="sm" disabled={loading || busy} onClick={() => {
        setLoading(true);
        void load();
      }}>{t('common:retry', { defaultValue: '重试' })}</DsButton>
    </div>}
    {!loading && !loadError && !relations.length && <p className="notes-props-empty">{t('learning.relations.empty', { defaultValue: '尚未关联学习资源' })}</p>}
    {relations.length > 0 && <ul className="notes-rel-list">{relations.map((relation, index) => {
      const description = `${idPrefix}-relation-${index}`;
      const usable = isNoteRelationUsable(relation);
      const Icon = TypeIcon(relation.type);
      const locator = relation.locator.type === 'whole'
        ? t('learning.relations.whole', { defaultValue: '整个资源' })
        : relation.locator.type === 'page'
          ? t('learning.relations.page_n', { defaultValue: '第 {{page}} 页', page: relation.locator.value })
          : String(relation.locator.value);
      return <li key={relation.id} className="notes-rel-row" data-invalid={!usable || undefined} data-editing={editing?.id === relation.id || undefined}>
        <span className="notes-rel-row-icon" aria-hidden="true"><Icon size={14} /></span>
        <div className="notes-rel-row-body" id={description}>
          <p className="notes-rel-row-title"><NoteRelationTitle relation={relation} /></p>
          <p className="notes-rel-row-meta">{typeLabel(relation.type)} · {locator}</p>
          {!usable && <p className="notes-rel-row-warning"><WarningCircle size={11} aria-hidden="true" />{t('learning.relations.missing', { defaultValue: '资源或定位目标已失效' })}</p>}
        </div>
        <div className="notes-rel-row-actions">
          <DsButton variant="ghost" size="sm" iconOnly className="notes-rel-icon-button" aria-describedby={description} disabled={busy || !usable}
            aria-label={t('learning.relations.open', { defaultValue: '打开关联资源' })} title={t('learning.relations.open', { defaultValue: '打开关联资源' })}
            onClick={() => void run(async () => {
              const status = await service.referenceStatus(relation.resource_id, relation.locator);
              if (!mounted.current) return;
              // The old PDF can still exist after a different window has
              // removed or retargeted this particular relationship.
              const latest = await load();
              if (!latest) return;
              const current = latest.find((row) => row.id === relation.id);
              if (current?.revision !== relation.revision) throw new Error(changedMessage);
              if (!status.resource_exists || !status.locator_exists || !isNoteRelationUsable(current)) {
                throw new Error(t('learning.relations.missing', { defaultValue: '资源或定位目标已失效' }));
              }
              setPreview(current);
            }, false)}><ArrowSquareOut size={13} aria-hidden="true" /></DsButton>
          {!readOnly && <>
            <DsButton variant="ghost" size="sm" iconOnly className="notes-rel-icon-button" aria-describedby={description} disabled={locked}
              aria-label={t('learning.relations.edit', { defaultValue: '编辑关系' })} title={t('learning.relations.edit', { defaultValue: '编辑关系' })}
              onClick={() => { setError(''); setEditing(relation); setType(relation.type); setSelectedLabel(''); setResourceId(relation.resource_id); setLocation(relation.locator.type === 'whole' ? '' : String(relation.locator.value)); }}>
              <PencilSimple size={13} aria-hidden="true" /></DsButton>
            <DsButton variant="ghost" size="sm" iconOnly className="notes-rel-icon-button" aria-describedby={description} data-tone="danger" disabled={locked}
              aria-label={t('learning.relations.delete', { defaultValue: '解除关系' })} title={t('learning.relations.delete', { defaultValue: '解除关系' })}
              onClick={() => void run(async () => {
                if (!await service.delete(relation.id, relation.revision)) throw new Error(t('learning.relations.delete_failed', { defaultValue: '关系未删除，请刷新后重试。' }));
                if (mounted.current) {
                  if (editing?.id === relation.id) resetDraft();
                  await load();
                }
              })}><LinkBreak size={13} aria-hidden="true" /></DsButton>
          </>}
        </div>
      </li>;
    })}</ul>}
    {!readOnly && !showForm && <DsButton variant="ghost" size="sm" className="notes-props-add-button" disabled={locked} onClick={() => setFormOpen(true)}>
      <Plus size={12} aria-hidden="true" />{t('learning.relations.add', { defaultValue: '添加关联' })}
    </DsButton>}
    {showForm && <fieldset disabled={locked} className="notes-rel-form">
      <label className="notes-field"><span>{t('learning.relations.type', { defaultValue: '关系类型' })}</span>
        <select className="notes-input notes-select" value={type} onChange={(event) => { setType(event.target.value as NoteRelationType); clearTarget(); }}>
          <option value="source">{typeLabel('source')}</option><option value="card">{typeLabel('card')}</option><option value="mistake">{typeLabel('mistake')}</option>
        </select></label>
      <NoteRelationTargetPicker key={`${type}:${editing?.id ?? 'new'}`} type={type} disabled={locked}
        onOpenChange={setPicking} onSearchChange={clearTarget} onChoose={(id, target, label) => { setResourceId(id); setLocation(target); setSelectedLabel(label); }} />
      {selectedLabel && <p className="notes-rel-selected">{selectedLabel}</p>}
      <details className="notes-disclosure"><summary>{t('learning.relations.manual', { defaultValue: '按资源 ID 关联' })}</summary>
        <label className="notes-field"><span>{t('learning.relations.resource_id', { defaultValue: '资源 ID（卡片填文档 ID）' })}</span>
          <input className="notes-input" value={resourceId} onChange={(event) => { setResourceId(event.target.value); setSelectedLabel(''); }} /></label>
      </details>
      <label className="notes-field"><span>{locatorLabel}</span>
        <input className="notes-input" type={type === 'source' ? 'number' : 'text'} min={1} step={1} value={location} aria-invalid={invalidPage} onChange={(event) => setLocation(event.target.value)} /></label>
      {invalidPage && <p role="alert" className="notes-props-error">{t('learning.relations.invalid_page', { defaultValue: '请输入从 1 开始的有效页码。' })}</p>}
      <div className="notes-rel-form-actions">
        <DsButton variant="ghost" size="sm" className="notes-btn" onClick={resetDraft}>
          {editing ? t('learning.relations.cancel', { defaultValue: '取消编辑关系' }) : t('learning.relations.cancel_add', { defaultValue: '取消' })}</DsButton>
        <DsButton variant="ghost" size="sm" className="notes-btn" data-variant="primary" disabled={picking || invalidPage || Boolean(staleDraft) || !resourceId.trim() || !location.trim()} onClick={() => void run(async () => {
          await service.put({ id: editing?.id ?? `nrel_${nanoid()}`, note_id: noteId, block_id: editing?.block_id ?? null, type,
            resource_id: resourceId.trim(), locator: type === 'source' ? { type: 'page', value: Number(location) } : { type: type === 'card' ? 'card' : 'question', value: location.trim() }, expected_revision: editing?.revision ?? null });
          if (mounted.current) { resetDraft(); await load(); }
        })}>{t('learning.relations.save', { defaultValue: '保存关系' })}</DsButton>
      </div>
    </fieldset>}
    {!loadError && (staleDraft || error) && <p role="alert" className="notes-props-error">{staleDraft ? changedMessage : error}</p>}
    {preview && <NoteRelationPreview key={preview.id} relation={preview} onClose={() => setPreview(undefined)} />}
  </section>;
}
