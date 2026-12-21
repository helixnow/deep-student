import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent, type KeyboardEvent, type MutableRefObject, type ReactNode, type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { showGlobalNotification } from '../UnifiedNotification';
import { appendSkillIds } from './SkillIdListInput';
import { commitToolNames, parameterNames, sourceToolIndex, validateTools, type SkillToolDraft } from './skillToolDraft';
import { Label } from '../ui/shad/Label';
import { Input } from '../ui/shad/Input';
import { Switch } from '../ui/shad/Switch';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { SKILL_DEFAULT_PRIORITY, type SkillDefinition, type SkillType, type ToolSchema } from '@/features/chat/skills/types';

export interface SkillFormData {
  /** 技能 ID（仅创建时需要） */
  id: string;
  /** 名称 */
  name: string;
  /** 描述 */
  description: string;
  /** 版本 */
  version?: string;
  /** 作者 */
  author?: string;
  /** 优先级 */
  priority: number;
  /** 禁用自动激活 */
  disableAutoInvoke: boolean;
  /** 技能类型 */
  skillType: SkillType;
  /** 关联技能（结构化） */
  relatedSkills?: string[];
  /** 依赖技能（结构化） */
  dependencies?: string[];
  /** Legacy allowed-tools metadata; preserved for package compatibility only. */
  allowedTools?: string[];
  /** Markdown 内容 */
  content: string;
  /** 内嵌工具定义（渐进披露架构） */
  embeddedTools?: ToolSchema[];
}

interface SkillDraft extends SkillFormData {
  dependenciesDraft?: string;
  relatedSkillsDraft?: string;
  embeddedTools?: SkillToolDraft[];
}

export function normalizeSkillIdList(ids?: string[]): string[] {
  const next: string[] = [];
  for (const id of ids ?? []) {
    const normalized = id.trim();
    if (!normalized) continue;
    if (!next.includes(normalized)) {
      next.push(normalized);
    }
  }
  return next;
}

export function serializeFormData(data: SkillDraft): string {
  return JSON.stringify({
    ...data,
    dependenciesDraft: data.dependenciesDraft || undefined,
    relatedSkillsDraft: data.relatedSkillsDraft || undefined,
    parameterDrafts: data.embeddedTools?.map((tool) => tool[parameterNames]),
    relatedSkills: normalizeSkillIdList(data.relatedSkills),
    dependencies: normalizeSkillIdList(data.dependencies),
    allowedTools: normalizeSkillIdList(data.allowedTools),
  });
}

export type SkillEditorPosition = {
  field: string;
  highlight?: boolean;
  start: number | null;
  end: number | null;
  direction: 'forward' | 'backward' | 'none' | null;
};

// The page owns the lock across layout changes. Standalone editors use a local lock.
export function useSkillEditorSaveState() {
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  return { isSaving, setIsSaving, savingRef, confirmDiscard, setConfirmDiscard };
}

export interface SkillEditorDraftProps {
  positionRef?: MutableRefObject<SkillEditorPosition | null>;
  draftRef?: MutableRefObject<SkillFormData | null>;
  onDirtyChange?: (dirty: boolean) => void;
  onComposingChange?: (composing: boolean) => void;
  saveState?: ReturnType<typeof useSkillEditorSaveState>;
  deleteConfirmation?: { content: ReactNode; onCancel: () => void };
}

// Keep only the field and its selection in the page. The two layouts use
// different DOM nodes, so restoring a reference to the old node cannot work.
function useSkillEditorPosition(
  open: boolean,
  positionRef: SkillEditorDraftProps['positionRef'],
  initialField?: string,
) {
  const fieldId = useId();
  const remember = (event: SyntheticEvent) => {
    if (!positionRef) return;
    const input = event.target;
    if (!(input instanceof HTMLElement) || !input.id.startsWith(`${fieldId}-`)) return;
    if (input instanceof HTMLButtonElement) {
      positionRef.current = {
        field: input.id.slice(fieldId.length + 1), highlight: positionRef.current?.highlight,
        start: null, end: null, direction: null,
      };
      return;
    }
    if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) return;
    positionRef.current = {
      highlight: positionRef.current?.highlight,
      field: input.id.slice(fieldId.length + 1),
      start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection,
    };
  };
  const restore = useCallback((field?: string) => {
    if (!open || !positionRef) return;
    const last = positionRef.current;
    field ??= last?.field ?? initialField;
    if (!field) return;
    const input = document.getElementById(`${fieldId}-${field}`);
    if (!input) return;
    const owner = input.closest('[data-wb-window]');
    if ((owner && !owner.hasAttribute('data-focused')) || input.closest('[inert]')) return;
    input.focus();
    if (last && last.field === field && last.start !== null && last.end !== null
      && (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
      input.setSelectionRange(last.start, last.end, last.direction ?? 'none');
    }
  }, [open, fieldId, positionRef, initialField]);
  useLayoutEffect(() => {
    restore();
    return () => {
      // The browser can update a selection without a React select event, e.g.
      // when a touch selection handle moves just before a layout switch.
      const last = positionRef?.current;
      const input = document.activeElement;
      if (!last || !(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)
        || input.id !== `${fieldId}-${last.field}`) return;
      last.start = input.selectionStart;
      last.end = input.selectionEnd;
      last.direction = input.selectionDirection;
    };
  }, [fieldId, positionRef, restore]);
  return { fieldId, restore, fieldEvents: { onFocusCapture: remember, onSelectCapture: remember, onInputCapture: remember } };
}

export function initialFields(skill?: SkillDefinition): SkillFormData {
  return {
    id: skill?.id ?? '',
    name: skill?.name ?? '',
    description: skill?.description ?? '',
    version: skill?.version ?? '',
    author: skill?.author ?? '',
    priority: skill?.priority ?? SKILL_DEFAULT_PRIORITY,
    disableAutoInvoke: skill?.disableAutoInvoke ?? false,
    skillType: skill?.skillType ?? 'standalone',
    relatedSkills: normalizeSkillIdList(skill?.relatedSkills),
    dependencies: normalizeSkillIdList(skill?.dependencies),
    allowedTools: normalizeSkillIdList(skill?.allowedTools),
    content: skill?.content ?? '',
    embeddedTools: skill?.embeddedTools?.map((tool, index) => ({ ...tool, [sourceToolIndex]: index })) ?? [],
  };
}

// The list page outlives both editor layouts. Only user edits belong to the
// draft. Always compare against the original skill when the other layout mounts.
function useSkillEditorDraft(
  open: boolean,
  skill: SkillDefinition | undefined,
  { draftRef, onDirtyChange, saveState }: SkillEditorDraftProps,
) {
  const localSaveState = useSkillEditorSaveState();
  const original = useMemo(() => initialFields(open ? skill : undefined), [open, skill]);
  const [formData, setFormData] = useState<SkillDraft>(() => draftRef?.current ?? original);
  const state = saveState ?? localSaveState;
  const { setConfirmDiscard } = state;

  useLayoutEffect(() => {
    setFormData((open && draftRef?.current) || original);
    if (!open) setConfirmDiscard(false);
  }, [open, original, draftRef, setConfirmDiscard]);

  const isDirty = useMemo(
    () => open && serializeFormData(formData) !== serializeFormData(original),
    [open, formData, original],
  );
  useLayoutEffect(() => {
    if (open && draftRef) draftRef.current = isDirty ? formData : null;
  }, [open, formData, isDirty, draftRef]);

  useLayoutEffect(() => {
    if (!isDirty || !onDirtyChange) return;
    onDirtyChange(true);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  return {
    formData, setFormData, isDirty, ...state,
  };
}

export function SkillDiscardDialog({ name, onClose, onDiscard }: {
  name: string;
  onClose: () => void;
  onDiscard: () => void;
}) {
  const { t } = useTranslation(['skills', 'common']);
  return (
    <DsAlertDialog
      open
      title={t('skills:editor.discard_title', { name: name.trim() || t('skills:editor.new_skill') })}
      description={t('skills:editor.unsaved_changes_confirm')}
      confirmText={t('common:actions.discard')}
      cancelText={t('common:actions.cancel')}
      onOpenChange={(next) => { if (!next) onClose(); }}
      onConfirm={onDiscard}
    />
  );
}

type ValidationErrors = Partial<Record<'id' | 'name' | 'description' | 'priority' | 'content', string>> & {
  embeddedTools?: ReturnType<typeof validateTools>;
};

interface FormOptions extends SkillEditorDraftProps {
  open: boolean;
  skill?: SkillDefinition;
  onSave: (data: SkillFormData) => Promise<void>;
  onClose: () => void;
  setActiveTab?: (tab: string) => void;
}

export function useSkillEditorForm(options: FormOptions) {
  const { open, skill, onSave, onClose, setActiveTab, positionRef, deleteConfirmation, onComposingChange } = options;
  const { t } = useTranslation(['skills', 'common']);
  const {
    formData, setFormData, isDirty, confirmDiscard, setConfirmDiscard, isSaving, setIsSaving, savingRef,
  } = useSkillEditorDraft(open, skill, options);
  const { fieldId, fieldEvents, restore } = useSkillEditorPosition(open, positionRef, skill ? 'name' : 'id');
  const [errors, setErrors] = useState<ValidationErrors>({});
  const composing = useRef(false);
  const formRef = useRef<HTMLFormElement | null>(null);
  const focusInvalid = useRef(false);
  const blocked = useRef(isSaving || confirmDiscard || Boolean(deleteConfirmation));

  useLayoutEffect(() => {
    const wasBlocked = blocked.current;
    blocked.current = isSaving || confirmDiscard || Boolean(deleteConfirmation);
    if (!open || blocked.current || !wasBlocked) return;
    // A layout change during a save or confirmation can remove its opener.
    // Do not take focus from another workbench window or a nested dialog.
    if (document.activeElement === document.body) restore();
  }, [isSaving, confirmDiscard, deleteConfirmation, open, restore]);

  useLayoutEffect(() => { setErrors({}); }, [skill, open]);
  // CodeMirror applies its content attributes in a passive effect. Reading
  // aria-invalid during layout would leave focus on Save for an empty document.
  useEffect(() => {
    if (!focusInvalid.current) return;
    focusInvalid.current = false;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);

  const updateField = useCallback(<K extends keyof SkillDraft>(field: K, value: SkillDraft[K]) => {
    if (savingRef.current || deleteConfirmation) return;
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (errors[field as keyof ValidationErrors]) {
      setErrors((prev) => ({ ...prev, [field]: undefined }));
    }
  }, [errors, savingRef, deleteConfirmation, setFormData]);

  const listProps = (key: 'dependencies' | 'relatedSkills') => ({
    value: formData[key] ?? [],
    draft: formData[`${key}Draft`] ?? '',
    onChange: (value: string[], draft: string) => {
      if (savingRef.current || deleteConfirmation) return;
      setFormData((prev) => ({ ...prev, [key]: value, [`${key}Draft`]: draft }));
    },
  });

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (savingRef.current || isSaving || deleteConfirmation || confirmDiscard || composing.current) return;
    const { dependenciesDraft, relatedSkillsDraft, ...fields } = formData;
    const id = fields.id.trim();
    const name = fields.name.trim();
    const description = fields.description.trim();
    const content = fields.content.trim();
    const invalid: ValidationErrors = {};
    if (!skill) {
      if (!id) invalid.id = t('skills:validation.id_required');
      else if (!/^[a-z0-9-]{1,64}$/.test(id)) invalid.id = t('skills:validation.id_invalid');
    }
    if (!name) invalid.name = t('skills:validation.name_required');
    else if (name.length > 64) invalid.name = t('skills:validation.name_too_long');
    else if (!skill?.isBuiltin && /deep-?student/i.test(name)) invalid.name = t('skills:validation.name_reserved');
    if (!description) invalid.description = t('skills:validation.description_required');
    else if (description.length > 1024) invalid.description = t('skills:validation.description_too_long');
    // Imported skills may legitimately have a priority outside the editor's
    // suggested range. Don't block an unrelated change or clamp that value.
    if (!Number.isInteger(fields.priority)
      || (fields.priority !== skill?.priority && (fields.priority < 1 || fields.priority > 10))) {
      invalid.priority = t('skills:validation.priority_invalid');
    }
    if (!content) invalid.content = t('skills:validation.content_required');
    const toolError = validateTools(fields.embeddedTools ?? []);
    if (toolError) invalid.embeddedTools = toolError;
    if (Object.keys(invalid).length) {
      focusInvalid.current = true;
      setActiveTab?.(invalid.id || invalid.name || invalid.description || invalid.priority ? 'basic' : invalid.content ? 'content' : 'tools');
      setErrors(invalid);
      return;
    }

    savingRef.current = true;
    setIsSaving(true);
    try {
      await onSave({
        ...fields, id, name, description, content,
        version: fields.version?.trim(), author: fields.author?.trim(),
        relatedSkills: appendSkillIds(fields.relatedSkills ?? [], [relatedSkillsDraft ?? '']),
        dependencies: appendSkillIds(fields.dependencies ?? [], [dependenciesDraft ?? '']),
        allowedTools: normalizeSkillIdList(fields.allowedTools),
        embeddedTools: fields.embeddedTools?.map(commitToolNames),
      });
      onClose();
    } catch (error) {
      showGlobalNotification('error', t('skills:management.save_failed'), String(error));
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  const handleCloseRequest = useCallback(() => {
    if (savingRef.current || isSaving || composing.current || confirmDiscard) return;
    if (deleteConfirmation) deleteConfirmation.onCancel();
    else if (isDirty) setConfirmDiscard(true);
    else onClose();
  }, [isDirty, isSaving, savingRef, deleteConfirmation, onClose, setConfirmDiscard, confirmDiscard]);

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.defaultPrevented || confirmDiscard || composing.current || isComposingKeyEvent(event)
      || !event.currentTarget.contains(event.target as Node)) return;
    const owner = event.currentTarget.closest('[data-wb-window]');
    if (owner && !owner.hasAttribute('data-focused')) return;
    const save = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's';
    if (!save && event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (save) event.currentTarget.requestSubmit();
    else handleCloseRequest();
  };

  const suggestId = () => {
    if (skill || formData.id) return;
    const suggested = formData.name.toLowerCase().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '').slice(0, 32);
    if (suggested) updateField('id', suggested);
  };

  const endComposition = () => {
    if (!composing.current) return;
    composing.current = false;
    onComposingChange?.(false);
  };
  const formProps = {
    ...fieldEvents,
    noValidate: true,
    onKeyDown,
    onInputCapture: (event: SyntheticEvent<HTMLFormElement>) => {
      fieldEvents.onInputCapture(event);
      if ((event.nativeEvent as InputEvent).isComposing === false) endComposition();
    },
    onCompositionStartCapture: () => { composing.current = true; onComposingChange?.(true); },
    onCompositionEndCapture: endComposition,
    onBlurCapture: endComposition,
    ref: (node: HTMLFormElement | null) => {
      formRef.current = node;
      node?.toggleAttribute('inert', isSaving);
    },
    'aria-busy': isSaving,
    onSubmit: handleSubmit,
  };
  return {
    fieldId, formProps, restore, listProps, formData, errors, updateField, suggestId,
    isSaving, confirmDiscard, setConfirmDiscard, handleCloseRequest,
  };
}

// Tabs unmount their content. Measure on each mount and when the pane changes
// width, even if the text itself hasn't changed (rotation, resizing the divider).
export function useSkillTextarea(value: string, enabled: boolean) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const input = ref.current;
    if (!enabled || !input) return;
    let width = -1;
    const fit = () => {
      if (width === input.clientWidth) return;
      width = input.clientWidth;
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(input);
    return () => observer.disconnect();
  }, [enabled, value]);
  return ref;
}

export function SkillActivationField({ id, checked, onChange }: {
  id: string;
  checked: boolean;
  onChange: (disabled: boolean) => void;
}) {
  const { t } = useTranslation('skills');
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-border/40 p-3">
      <div className="min-w-0 space-y-1">
        <Label
          htmlFor={id}
          className="flex cursor-pointer items-center [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
        >
          {t('skills:editor.disable_auto_invoke')}
        </Label>
        <p id={`${id}-hint`} className="text-xs text-muted-foreground/70">
          {t('skills:editor.disable_auto_invoke_hint')}
        </p>
      </div>
      <Switch id={id} aria-describedby={`${id}-hint`} checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

export function SkillPriorityField({ id, value, initialValue, error, onChange }: {
  id: string;
  value: number;
  initialValue?: number;
  error?: string;
  onChange: (value: number) => void;
}) {
  const { t } = useTranslation('skills');
  return (
    <div className="space-y-2">
      <Label htmlFor={id} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
        {t('skills:editor.priority')}
      </Label>
      <Input
        id={id}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
        type="number"
        min={Math.min(1, initialValue ?? 1)}
        max={Math.max(10, initialValue ?? 10)}
        value={Number.isNaN(value) ? '' : value}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
        className="h-10 w-24 bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors"
      />
      {error && <p id={`${id}-error`} role="alert" className="text-xs text-destructive">{error}</p>}
      <p id={`${id}-hint`} className="text-2xs text-muted-foreground/60">{t('skills:editor.priority_hint')}</p>
    </div>
  );
}
