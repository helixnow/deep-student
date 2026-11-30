import React, { useEffect, useState } from 'react';
import { AppSelect } from '@/components/ui/app-menu';
import { useTranslation } from 'react-i18next';
import '../styles/notes-form-controls.css';
import { getCourseDefaultTemplate, loadPersonalNoteTemplates, PERSONAL_NOTE_TEMPLATES_CHANGED, type PersonalNoteTemplate } from '../personalNoteTemplates';
import type { NoteLearningProps } from '../noteLearningProps';

/** Explicitly fills a draft; the ordinary property Save button remains the only persistence action. */
export function LearningTemplatePresetPicker({ course, disabled, onChoose }: {
  course: string;
  disabled?: boolean;
  onChoose: (preset: NoteLearningProps) => void;
}) {
  const { t } = useTranslation('notes');
  const [open, setOpen] = useState(false);
  const [templates, setTemplates] = useState<PersonalNoteTemplate[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const load = async () => {
      setLoading(true);
      try {
        const library = await loadPersonalNoteTemplates();
        if (active) { setTemplates(library); setError(''); }
      } catch (cause) { if (active) setError(cause instanceof Error ? cause.message : String(cause)); }
      finally { if (active) setLoading(false); }
    };
    void load();
    window.addEventListener(PERSONAL_NOTE_TEMPLATES_CHANGED, load);
    return () => { active = false; window.removeEventListener(PERSONAL_NOTE_TEMPLATES_CHANGED, load); };
  }, [open, reload]);
  useEffect(() => setSelectedId(''), [course]);
  const courseDefault = getCourseDefaultTemplate(templates, course);
  const selected = templates.find((template) => template.id === selectedId) ?? courseDefault;
  return <details className="notes-disclosure notes-learn-presets" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{t('learning.presets.title')}</summary>
    {open && <div className="notes-disclosure-body">
      {loading && <p role="status" className="notes-props-empty">{t('learning.presets.loading')}</p>}
      {courseDefault && <p className="notes-learn-props-hint">{t('learning.presets.course_default', { title: courseDefault.title })}</p>}
      <div className="notes-field"><span>{t('learning.presets.select_label')}</span>
        <AppSelect
          variant="outline"
          size="sm"
          ariaLabel={t('learning.presets.select_label')}
          placeholder={t('learning.presets.select_placeholder')}
          rootClassName="w-full min-w-0"
          className="w-full justify-between !px-2 text-xs font-normal"
          disabled={Boolean(disabled || loading || templates.length === 0)}
          value={selected?.id ?? ''}
          onValueChange={(val) => setSelectedId(val)}
          options={templates.map((template) => ({ value: template.id, label: template.title }))}
        />
      </div>
      {selected && <dl className="notes-learn-preset-preview" aria-label={t('learning.presets.preview_label')}>
        {Object.entries(selected.learningPreset ?? {}).map(([field, value]) => <div key={field}>
          <dt>{t('learning.presets.field_label', { field: t(`learning.fields.${field}`) })}</dt>
          <dd>{field === 'mastery' ? t(`learning.mastery.${value}`, { defaultValue: value }) : value}</dd>
        </div>)}
        {!Object.keys(selected.learningPreset ?? {}).length && <div>{t('learning.presets.empty')}</div>}
      </dl>}
      <p className="notes-learn-props-hint">{t('learning.presets.hint')}</p>
      <button type="button" className="notes-btn notes-learn-preset-fill"
        disabled={disabled || loading || !selected || !Object.keys(selected.learningPreset ?? {}).length}
        onClick={() => selected && onChoose(selected.learningPreset ?? {})}>{t('learning.presets.fill')}</button>
      {error && <p role="alert" className="notes-props-error">{error}<button type="button" className="notes-btn" data-variant="ghost" onClick={() => setReload((v) => v + 1)}>{t('personalTemplates.reload')}</button></p>}
    </div>}
  </details>;
}
