import { useId, useLayoutEffect, type SyntheticEvent, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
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

function serializeFormData(data: SkillFormData): string {
  return JSON.stringify({
    ...data,
    relatedSkills: normalizeSkillIdList(data.relatedSkills),
    dependencies: normalizeSkillIdList(data.dependencies),
    allowedTools: normalizeSkillIdList(data.allowedTools),
  });
}

export type SkillEditorPosition = {
  field: string;
  start: number | null;
  end: number | null;
  direction: 'forward' | 'backward' | 'none' | null;
};

// The page owns the lock across layout changes. Standalone editors use a local lock.
export function useSkillEditorSaveState() {
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  return { isSaving, setIsSaving, savingRef };
}

export interface SkillEditorDraftProps {
  positionRef?: MutableRefObject<SkillEditorPosition | null>;
  draftRef?: MutableRefObject<SkillFormData | null>;
  onDirtyChange?: (dirty: boolean) => void;
  saveState?: ReturnType<typeof useSkillEditorSaveState>;
  deleteConfirmation?: { content: ReactNode; onCancel: () => void };
}

// Keep only the field and its selection in the page. The two layouts use
// different DOM nodes, so restoring a reference to the old node cannot work.
export function useSkillEditorPosition(
  open: boolean,
  positionRef: SkillEditorDraftProps['positionRef'],
  initialField?: string,
) {
  const fieldId = useId();
  const remember = (event: SyntheticEvent) => {
    if (!positionRef) return;
    const input = event.target;
    if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) return;
    if (!input.id.startsWith(`${fieldId}-`)) return;
    positionRef.current = {
      field: input.id.slice(fieldId.length + 1),
      start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection,
    };
  };
  useLayoutEffect(() => {
    if (!open || !positionRef) return;
    const last = positionRef.current;
    const field = last?.field ?? initialField;
    if (!field) return;
    const input = document.getElementById(`${fieldId}-${field}`);
    if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) return;
    const owner = input.closest('[data-wb-window]');
    if ((owner && !owner.hasAttribute('data-focused')) || input.closest('[inert]')) return;
    input.focus();
    if (last && last.start !== null && last.end !== null) {
      input.setSelectionRange(last.start, last.end, last.direction ?? 'none');
    }
  }, [open, fieldId, positionRef, initialField]);
  return { fieldId, fieldEvents: { onFocusCapture: remember, onSelectCapture: remember, onInputCapture: remember } };
}

function initialFields(skill?: SkillDefinition): SkillFormData {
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
    embeddedTools: skill?.embeddedTools ?? [],
  };
}

// The list page outlives both editor layouts. Only user edits belong to the
// draft. Always compare against the original skill when the other layout mounts.
export function useSkillEditorDraft(
  open: boolean,
  skill: SkillDefinition | undefined,
  { draftRef, onDirtyChange, saveState }: SkillEditorDraftProps,
) {
  const localSaveState = useSkillEditorSaveState();
  const original = useMemo(() => initialFields(open ? skill : undefined), [open, skill]);
  const [formData, setFormData] = useState(() => draftRef?.current ?? original);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useLayoutEffect(() => {
    setFormData((open && draftRef?.current) || original);
    setConfirmDiscard(false);
  }, [open, original, draftRef]);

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
    formData, setFormData, isDirty, confirmDiscard, setConfirmDiscard,
    ...(saveState ?? localSaveState),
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
