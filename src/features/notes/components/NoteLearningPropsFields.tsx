import React, { useEffect, useState } from 'react';
import { create } from 'zustand';
import { AppSelect } from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import { getErrorMessage } from '@/utils/errorUtils';
import { mergeNotePropEdits } from '../notePropEdits';
import { useTranslation } from 'react-i18next';
import {
  LEARNING_PROP_KEYS, MASTERY_STATES, readNoteLearningProps, updateNoteLearningProps,
  type LearningField,
} from '../noteLearningProps';
import { LearningTemplatePresetPicker } from './LearningTemplatePresetPicker';
import '../styles/notes-form-controls.css';

type LearningChanges = Partial<Record<LearningField, string>>;

interface LearningDraft {
  baseline: Record<string, unknown>;
  changes: LearningChanges;
  saving?: boolean;
  failedSave?: boolean;
  error?: string;
}

// The properties panel can unmount on a note switch or when the panel closes.
const useLearningDrafts = create<ReadonlyMap<string, LearningDraft>>(() => new Map());
const EMPTY_CHANGES: LearningChanges = {};

function setLearningDraft(noteId: string, draft?: LearningDraft) {
  useLearningDrafts.setState((current) => {
    const next = new Map(current);
    if (draft) next.set(noteId, draft);
    else next.delete(noteId);
    return next;
  }, true);
}

function matchesStoredField(value: Record<string, unknown>, field: LearningField, text: string) {
  const key = LEARNING_PROP_KEYS[field];
  return text === '' ? !Object.hasOwn(value, key) : value[key] === text;
}

export function NoteLearningPropsFields({ noteId, value, disabled, readOnly, onSave }: {
  noteId: string;
  value: Record<string, unknown>;
  disabled?: boolean;
  readOnly?: boolean;
  onSave: (next: Record<string, unknown>) => Promise<boolean>;
}) {
  const { t } = useTranslation('notes');
  const draft = useLearningDrafts((drafts) => drafts.get(noteId));
  const changes = draft?.changes ?? EMPTY_CHANGES;
  const saving = Boolean(draft?.saving);
  const isLocked = Boolean(disabled || readOnly || saving);
  const [savedNoteId, setSavedNoteId] = useState<string>();
  const current = readNoteLearningProps(value);

  useEffect(() => {
    if (!draft || draft.saving || useLearningDrafts.getState().get(noteId) !== draft) return;
    const fields = Object.keys(draft.changes) as LearningField[];
    if (fields.every((field) => matchesStoredField(value, field, draft.changes[field]!))) {
      setLearningDraft(noteId);
    }
  }, [draft, noteId, value]);

  const edit = (edits: LearningChanges) => {
    const pending = useLearningDrafts.getState().get(noteId);
    if (disabled || readOnly || pending?.saving) return;
    const next = { ...pending?.changes, ...edits };
    for (const field of Object.keys(next) as LearningField[]) {
      if (matchesStoredField(value, field, next[field]!)) delete next[field];
    }
    setSavedNoteId(undefined);
    setLearningDraft(noteId, Object.keys(next).length > 0
      ? { ...pending, baseline: pending?.baseline ?? value, changes: next, error: undefined }
      : undefined);
  };

  const save = async () => {
    const pending = useLearningDrafts.getState().get(noteId);
    if (disabled || readOnly || !pending || pending.saving) return;
    setLearningDraft(noteId, { ...pending, saving: true, error: undefined });
    setSavedNoteId(undefined);
    try {
      const { baseline } = pending;
      const next = mergeNotePropEdits(baseline, updateNoteLearningProps(baseline, pending.changes), value);
      if (await onSave(next)) {
        setLearningDraft(noteId);
        setSavedNoteId(noteId);
      } else {
        setLearningDraft(noteId, { ...pending, error: undefined, failedSave: true });
      }
    } catch (cause) {
      setLearningDraft(noteId, { ...pending, error: getErrorMessage(cause) });
    }
  };
  return (
    <fieldset className="notes-learn-props" disabled={isLocked}>
      <legend className="notes-learn-props-title">{t('learning.title')}</legend>
      {(Object.keys(LEARNING_PROP_KEYS) as LearningField[]).map((field) => {
        const raw = value[LEARNING_PROP_KEYS[field]];
        const invalid = raw !== undefined && current[field] === undefined;
        const inputValue = changes[field] ?? current[field] ?? '';
        if (field === 'mastery') {
          return (
            <div key={field} className="notes-learn-prop">
              <span className="notes-learn-prop-label">{t(`learning.fields.${field}`)}</span>
              <AppSelect
                variant="ghost"
                size="sm"
                ariaLabel={t(`learning.fields.${field}`)}
                placeholder={t('learning.unset')}
                rootClassName="w-full min-w-0"
                className="notes-learn-select-trigger w-full justify-between px-2 font-normal"
                disabled={isLocked}
                value={inputValue}
                onValueChange={(val) => edit({ [field]: val })}
                options={[
                  { value: '', label: t('learning.unset') },
                  ...MASTERY_STATES.map((state) => ({
                    value: state,
                    label: t(`learning.mastery.${state}`),
                  })),
                ]}
              />
              {invalid && <span className="notes-learn-prop-note">{t('learning.legacy_value', { value: String(raw) })}</span>}
            </div>
          );
        }
        return (
          <label key={field} className="notes-learn-prop">
            <span className="notes-learn-prop-label">{t(`learning.fields.${field}`)}</span>
            <input
              className="notes-input"
              data-ghost
              data-empty={inputValue === '' ? 'true' : undefined}
              placeholder={t('learning.unset')}
              type={field === 'reviewDate' ? 'date' : 'text'}
              maxLength={512}
              value={inputValue}
              onChange={(event) => edit({ [field]: event.target.value })}
            />
            {invalid && <span className="notes-learn-prop-note">{t('learning.legacy_value', { value: String(raw) })}</span>}
          </label>
        );
      })}
      <p className="notes-learn-props-hint">{t('learning.legacy_hint')}</p>
      {!readOnly && <LearningTemplatePresetPicker course={changes.course ?? current.course ?? ''} disabled={isLocked}
        onChoose={(preset) => {
          const edits: LearningChanges = {};
          const pending = useLearningDrafts.getState().get(noteId)?.changes ?? EMPTY_CHANGES;
          for (const field of Object.keys(preset) as LearningField[]) {
            const key = LEARNING_PROP_KEYS[field];
            const alreadyStored = Object.keys(value).some((existing) => existing.trim().toLowerCase() === key);
            if (!alreadyStored && !Object.hasOwn(pending, field)) edits[field] = preset[field];
          }
          if (Object.keys(edits).length > 0) edit(edits);
        }} />}
      {!readOnly && <div className="notes-learn-props-footer">
        <p role="status" className="notes-learn-props-status">
          {saving ? t('learning.saving') : draft ? t('learning.unsaved') : savedNoteId === noteId ? t('learning.saved') : ''}
        </p>
        <DsButton size="sm" variant="ghost" disabled={isLocked || !draft} onClick={() => void save()}>
          {t(saving ? 'learning.saving' : 'learning.save')}
        </DsButton>
      </div>}
      {draft?.error && <p role="alert" className="notes-props-error">{draft.error}</p>}
      {!readOnly && draft && (draft.error || draft.failedSave) && (
        <DsButton size="sm" variant="ghost" disabled={isLocked} onClick={() => {
          const pending = useLearningDrafts.getState().get(noteId);
          if (pending && !pending.saving) {
            setLearningDraft(noteId, { baseline: value, changes: pending.changes });
          }
        }}>
          {t('learning.confirm_latest')}
        </DsButton>
      )}
    </fieldset>
  );
}
