/**
 * 笔记自定义属性（任意键值对）编辑器 —— 统一右侧栏「属性」页的一节。
 *
 * 数据契约：属性存放在 DstuNode.metadata.props（对象），写回走
 * dstu.setMetadata(path, { props })，整对象替换（与 tags 数组替换同语义）。
 * 搜索 overlay 的 `key:value` 操作符直接对该对象做交集过滤。
 */

import React, { useCallback, useEffect, useId, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { create } from 'zustand';
import { Check, CircleNotch, PencilSimple, Plus, SlidersHorizontal, Trash, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor28 } from '@/components/ui/coarseHit';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { NoteLearningPropsFields } from '@/features/notes/components/NoteLearningPropsFields';
import { LegacyLearningPropsMapper } from '@/features/notes/components/LegacyLearningPropsMapper';
import { LEARNING_PROP_KEYS, isLearningPropValue, type LearningField } from '@/features/notes/noteLearningProps';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

const LEARNING_PROP_KEY_SET = new Set<string>(Object.values(LEARNING_PROP_KEYS));

/** 与 tags 数量限额同一个量级；键值均有长度限制（后端亦校验兜底） */
export const NOTE_PROPS_MAX_COUNT = 32;
export const NOTE_PROP_KEY_MAX_CHARS = 64;
export const NOTE_PROP_VALUE_MAX_CHARS = 512;

/** 与内建元数据/搜索操作符冲突的保留键 */
export const NOTE_PROPS_RESERVED_KEYS: readonly string[] = [
  'tags', 'tag', 'path', 'title', 'isfavorite', 'snippet', 'props',
];

// eslint-disable-next-line no-control-regex -- 有意拦截控制字符（与后端 validate_note_props 一致）
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export type NotePropViolation =
  | 'empty_key'
  | 'reserved_key'
  | 'duplicate_key'
  | 'key_too_long'
  | 'value_too_long'
  | 'invalid_chars'
  | 'too_many'
  | 'invalid_learning_value'
  | null;

/** 新增/重命名属性键值的前置校验（纯函数，测试直接断言） */
export function validateNoteProp(
  key: string,
  value: string,
  existingKeys: readonly string[],
  options: { excludeKey?: string } = {},
): NotePropViolation {
  const trimmedKey = key.trim();
  if (!trimmedKey) return 'empty_key';
  if (CONTROL_CHARS.test(trimmedKey) || CONTROL_CHARS.test(value)) return 'invalid_chars';
  if (trimmedKey.length > NOTE_PROP_KEY_MAX_CHARS) return 'key_too_long';
  if (value.length > NOTE_PROP_VALUE_MAX_CHARS) return 'value_too_long';
  if (NOTE_PROPS_RESERVED_KEYS.includes(trimmedKey.toLocaleLowerCase())) return 'reserved_key';
  const learningField = (Object.keys(LEARNING_PROP_KEYS) as LearningField[])
    .find((field) => LEARNING_PROP_KEYS[field].toLowerCase() === trimmedKey.toLowerCase());
  if (learningField && (trimmedKey !== LEARNING_PROP_KEYS[learningField] || !isLearningPropValue(learningField, value))) return 'invalid_learning_value';
  const excluded = options.excludeKey?.toLocaleLowerCase();
  const clash = existingKeys.some((existing) => (
    existing.toLocaleLowerCase() === trimmedKey.toLocaleLowerCase()
    && existing.toLocaleLowerCase() !== excluded
  ));
  if (clash) return 'duplicate_key';
  if (
    options.excludeKey === undefined
    && existingKeys.length >= NOTE_PROPS_MAX_COUNT
  ) return 'too_many';
  return null;
}

export interface NoteCustomPropsEditorProps {
  // The owning note view should key this component (or its parent) by note ID.
  noteId: string;
  /** 当前属性对象（来自 metadata.props） */
  value: Record<string, unknown>;
  readOnly?: boolean;
  /** 整对象替换写回；抛错时编辑器展示错误并保留输入 */
  onChange?: (next: Record<string, unknown>) => Promise<void>;
}

interface CustomPropDraft {
  adding: boolean;
  addingBaseExisted: boolean;
  newKey: string;
  newValue: string;
  editingKey: string | null;
  editingValue: string;
  editingBaseValue: unknown;
  conflictKind: 'edit' | 'add' | null;
  notifiedConflictSignature: string | null;
  saving: boolean;
  error: string | null;
}

const EMPTY_CUSTOM_PROP_DRAFT: CustomPropDraft = {
  adding: false,
  addingBaseExisted: false,
  newKey: '',
  newValue: '',
  editingKey: null,
  editingValue: '',
  editingBaseValue: undefined,
  conflictKind: null,
  notifiedConflictSignature: null,
  saving: false,
  error: null,
};

function isEmptyCustomPropDraft(draft: CustomPropDraft): boolean {
  return (
    !draft.adding &&
    !draft.addingBaseExisted &&
    draft.newKey === '' &&
    draft.newValue === '' &&
    draft.editingKey === null &&
    draft.editingValue === '' &&
    draft.editingBaseValue === undefined &&
    draft.conflictKind === null &&
    draft.notifiedConflictSignature === null &&
    !draft.saving &&
    draft.error === null
  );
}

function stringifyPropValue(raw: unknown): string {
  return raw == null ? '' : String(raw);
}

function findMatchingKeyCaseInsensitive(
  obj: Record<string, unknown>,
  candidateKey: string,
): string | undefined {
  const target = candidateKey.trim().toLocaleLowerCase();
  if (!target) return undefined;
  return Object.keys(obj).find((existing) => existing.toLocaleLowerCase() === target);
}

// 与 NoteLearningPropsFields 一致：右侧属性面板在切换笔记或折叠重挂载时会卸载，按 noteId 隔离暂存草稿
const useCustomPropDrafts = create<ReadonlyMap<string, CustomPropDraft>>(() => new Map());

function updateCustomPropDraft(
  targetNoteId: string,
  updater: (current: CustomPropDraft) => CustomPropDraft,
) {
  if (!targetNoteId) return;
  useCustomPropDrafts.setState((current) => {
    const prev = current.get(targetNoteId) ?? EMPTY_CUSTOM_PROP_DRAFT;
    const next = updater(prev);
    const shouldKeep = !isEmptyCustomPropDraft(next);
    if (!shouldKeep && !current.has(targetNoteId)) return current;
    const map = new Map(current);
    if (shouldKeep) map.set(targetNoteId, next);
    else map.delete(targetNoteId);
    return map;
  }, true);
}

export function resetNoteCustomPropDraftsForTests() {
  useCustomPropDrafts.setState(new Map(), true);
}

export const NoteCustomPropsEditor: React.FC<NoteCustomPropsEditorProps> = ({
  noteId,
  value,
  readOnly = false,
  onChange,
}) => {
  const { t } = useTranslation(['workbench', 'notes']);
  // 学习属性已由上方友好字段呈现，`_` 前缀为系统内部键：都不在自由属性列表里重复露出原始键名
  const entries = useMemo(
    () => Object.entries(value)
      .filter(([key]) => !key.startsWith('_') && !LEARNING_PROP_KEY_SET.has(key.trim().toLowerCase()))
      .map(([key, raw]) => [key, stringifyPropValue(raw)] as const),
    [value],
  );
  // 重名校验要覆盖被隐藏的键，避免新建同名属性静默覆盖学习/系统属性
  const keys = useMemo(() => Object.keys(value), [value]);

  const draft = useCustomPropDrafts((drafts) => drafts.get(noteId)) ?? EMPTY_CUSTOM_PROP_DRAFT;
  const {
    adding,
    addingBaseExisted,
    newKey,
    newValue,
    editingKey,
    editingValue,
    editingBaseValue,
    conflictKind,
    notifiedConflictSignature,
    saving,
    error,
  } = draft;
  const keyInputRef = useRef<HTMLInputElement>(null);
  const errorId = useId();

  const canEdit = !readOnly && typeof onChange === 'function';

  const formatEditConflictMessage = useCallback(
    (key: string): string => {
      if (!Object.hasOwn(value, key)) {
        return t('notes:learning.errors.custom_prop_deleted_externally', {
          defaultValue: '属性「{{key}}」已在其他位置被移除，未自动覆盖。',
          key,
        });
      }
      return t('notes:learning.errors.custom_prop_concurrent_edit', {
        defaultValue: '属性「{{key}}」已在其他位置更新为「{{latest}}」，未自动覆盖。',
        key,
        latest: stringifyPropValue(value[key]),
      });
    },
    [t, value],
  );

  const formatAddConflictMessage = useCallback(
    (matchedKey: string): string =>
      t('notes:learning.errors.custom_prop_concurrent_edit', {
        defaultValue: '属性「{{key}}」已在其他位置更新为「{{latest}}」，未自动覆盖。',
        key: matchedKey,
        latest: stringifyPropValue(value[matchedKey]),
      }),
    [t, value],
  );

  useEffect(() => {
    if (adding) keyInputRef.current?.focus();
  }, [adding, noteId]);

  // 外部 props 并发更新检测：编辑基线或新增基线与最新 value 不一致时主动提示，绝不静默丢弃或静默覆盖
  useEffect(() => {
    if (saving) return;

    if (editingKey !== null) {
      if (!Object.hasOwn(value, editingKey)) {
        const baseText = stringifyPropValue(editingBaseValue);
        if (editingValue === baseText) {
          updateCustomPropDraft(noteId, (prev) => ({
            ...prev,
            editingKey: null,
            editingValue: '',
            editingBaseValue: undefined,
            conflictKind: prev.conflictKind === 'edit' ? null : prev.conflictKind,
            notifiedConflictSignature: null,
            error: prev.conflictKind === 'edit' ? null : prev.error,
          }));
          return;
        }
        const sig = `edit-deleted:${editingKey}`;
        if (notifiedConflictSignature !== sig) {
          const msg = formatEditConflictMessage(editingKey);
          updateCustomPropDraft(noteId, (prev) => ({
            ...prev,
            conflictKind: 'edit',
            notifiedConflictSignature: sig,
            error: msg,
          }));
          showGlobalNotification('warning', msg);
        }
        return;
      }

      if (!Object.is(value[editingKey], editingBaseValue)) {
        const latestText = stringifyPropValue(value[editingKey]);
        const sig = `edit:${editingKey}:${latestText}`;
        if (notifiedConflictSignature !== sig) {
          const msg = formatEditConflictMessage(editingKey);
          updateCustomPropDraft(noteId, (prev) => ({
            ...prev,
            conflictKind: 'edit',
            notifiedConflictSignature: sig,
            error: msg,
          }));
          showGlobalNotification('warning', msg);
        }
        return;
      }
    }

    if (adding && !addingBaseExisted && newKey.trim().length > 0) {
      const matchedExisting = findMatchingKeyCaseInsensitive(value, newKey);
      if (matchedExisting !== undefined) {
        const latestText = stringifyPropValue(value[matchedExisting]);
        if (latestText !== newValue) {
          const sig = `add:${matchedExisting}:${latestText}`;
          if (notifiedConflictSignature !== sig) {
            const msg = formatAddConflictMessage(matchedExisting);
            updateCustomPropDraft(noteId, (prev) => ({
              ...prev,
              conflictKind: 'add',
              notifiedConflictSignature: sig,
              error: msg,
            }));
            showGlobalNotification('warning', msg);
          }
        }
      }
    }
  }, [
    adding,
    addingBaseExisted,
    editingBaseValue,
    editingKey,
    editingValue,
    formatAddConflictMessage,
    formatEditConflictMessage,
    newKey,
    newValue,
    noteId,
    notifiedConflictSignature,
    saving,
    value,
  ]);

  const violationMessage = useCallback((violation: NotePropViolation): string | null => {
    switch (violation) {
      case 'empty_key':
        return t('notesWorkspace.props.emptyKey', { defaultValue: '请输入属性名。' });
      case 'invalid_learning_value':
        return t('notes:learning.errors.use_learning_fields');
      case 'reserved_key':
        return t('notesWorkspace.props.reservedKey', { defaultValue: '该属性名为保留字，请换一个。' });
      case 'duplicate_key':
        return t('notesWorkspace.props.duplicateKey', { defaultValue: '同名属性已存在。' });
      case 'key_too_long':
        return t('notesWorkspace.props.keyTooLong', {
          defaultValue: '属性名最多 {{max}} 个字符。',
          max: NOTE_PROP_KEY_MAX_CHARS,
        });
      case 'value_too_long':
        return t('notesWorkspace.props.valueTooLong', {
          defaultValue: '属性值最多 {{max}} 个字符。',
          max: NOTE_PROP_VALUE_MAX_CHARS,
        });
      case 'invalid_chars':
        return t('notesWorkspace.props.invalidChars', { defaultValue: '属性不能包含控制字符。' });
      case 'too_many':
        return t('notesWorkspace.props.tooMany', {
          defaultValue: '最多添加 {{max}} 个属性。',
          max: NOTE_PROPS_MAX_COUNT,
        });
      default:
        return null;
    }
  }, [t]);

  const commit = useCallback(async (next: Record<string, unknown>): Promise<boolean> => {
    if (!onChange) return false;
    const targetNoteId = noteId;
    updateCustomPropDraft(targetNoteId, (prev) => ({ ...prev, saving: true, error: null }));
    try {
      await onChange(next);
      updateCustomPropDraft(targetNoteId, (prev) => ({ ...prev, saving: false }));
      return true;
    } catch (commitError) {
      const errMsg = commitError instanceof Error && commitError.message.trim()
        ? commitError.message
        : t('notesWorkspace.props.saveFailed', { defaultValue: '无法保存属性。' });
      updateCustomPropDraft(targetNoteId, (prev) => ({ ...prev, saving: false, error: errMsg }));
      return false;
    }
  }, [noteId, onChange, t]);

  const addProp = useCallback(async (options?: { forceOverwrite?: boolean }) => {
    const targetNoteId = noteId;
    const matchedExisting = findMatchingKeyCaseInsensitive(value, newKey);

    if (!options?.forceOverwrite && !addingBaseExisted && matchedExisting !== undefined) {
      const latestText = stringifyPropValue(value[matchedExisting]);
      if (latestText !== newValue) {
        const msg = formatAddConflictMessage(matchedExisting);
        const sig = `add:${matchedExisting}:${latestText}`;
        updateCustomPropDraft(targetNoteId, (prev) => ({
          ...prev,
          conflictKind: 'add',
          notifiedConflictSignature: sig,
          error: msg,
        }));
        showGlobalNotification('warning', msg);
        return;
      }
    }

    const targetKey = options?.forceOverwrite && matchedExisting !== undefined
      ? matchedExisting
      : newKey.trim();
    const violation = validateNoteProp(
      targetKey,
      newValue,
      keys,
      options?.forceOverwrite && matchedExisting !== undefined ? { excludeKey: matchedExisting } : {},
    );
    const message = violationMessage(violation);
    if (message) {
      updateCustomPropDraft(targetNoteId, (prev) => ({ ...prev, conflictKind: null, error: message }));
      return;
    }
    const next = { ...value, [targetKey]: newValue };
    if (await commit(next)) {
      updateCustomPropDraft(targetNoteId, (prev) => ({
        ...prev,
        adding: false,
        addingBaseExisted: false,
        newKey: '',
        newValue: '',
        conflictKind: prev.conflictKind === 'add' ? null : prev.conflictKind,
        notifiedConflictSignature: prev.conflictKind === 'add' ? null : prev.notifiedConflictSignature,
        error: null,
      }));
    }
  }, [addingBaseExisted, commit, formatAddConflictMessage, keys, newKey, newValue, noteId, value, violationMessage]);

  const saveEditedValue = useCallback(async (options?: { forceOverwrite?: boolean }) => {
    if (editingKey === null) return;
    const targetNoteId = noteId;

    const baselineChanged =
      !Object.hasOwn(value, editingKey) || !Object.is(value[editingKey], editingBaseValue);
    if (!options?.forceOverwrite && baselineChanged) {
      const msg = formatEditConflictMessage(editingKey);
      const sig = Object.hasOwn(value, editingKey)
        ? `edit:${editingKey}:${stringifyPropValue(value[editingKey])}`
        : `edit-deleted:${editingKey}`;
      updateCustomPropDraft(targetNoteId, (prev) => ({
        ...prev,
        conflictKind: 'edit',
        notifiedConflictSignature: sig,
        error: msg,
      }));
      showGlobalNotification('warning', msg);
      return;
    }

    const violation = validateNoteProp(editingKey, editingValue, keys, { excludeKey: editingKey });
    const message = violationMessage(violation);
    if (message) {
      updateCustomPropDraft(targetNoteId, (prev) => ({ ...prev, conflictKind: null, error: message }));
      return;
    }
    const next = { ...value, [editingKey]: editingValue };
    if (await commit(next)) {
      updateCustomPropDraft(targetNoteId, (prev) => ({
        ...prev,
        editingKey: null,
        editingValue: '',
        editingBaseValue: undefined,
        conflictKind: prev.conflictKind === 'edit' ? null : prev.conflictKind,
        notifiedConflictSignature: prev.conflictKind === 'edit' ? null : prev.notifiedConflictSignature,
        error: null,
      }));
    }
  }, [commit, editingBaseValue, editingKey, editingValue, formatEditConflictMessage, keys, noteId, value, violationMessage]);

  const removeProp = useCallback(async (key: string) => {
    const next = { ...value };
    delete next[key];
    await commit(next);
  }, [commit, value]);

  const cancelAdd = useCallback(() => {
    updateCustomPropDraft(noteId, (prev) => ({
      ...prev,
      adding: false,
      addingBaseExisted: false,
      newKey: '',
      newValue: '',
      conflictKind: prev.conflictKind === 'add' ? null : prev.conflictKind,
      notifiedConflictSignature: prev.conflictKind === 'add' ? null : prev.notifiedConflictSignature,
      error: prev.conflictKind === 'add' ? null : prev.error,
    }));
  }, [noteId]);

  const cancelEdit = useCallback(() => {
    updateCustomPropDraft(noteId, (prev) => ({
      ...prev,
      editingKey: null,
      editingValue: '',
      editingBaseValue: undefined,
      conflictKind: prev.conflictKind === 'edit' ? null : prev.conflictKind,
      notifiedConflictSignature: prev.conflictKind === 'edit' ? null : prev.notifiedConflictSignature,
      error: prev.conflictKind === 'edit' ? null : prev.error,
    }));
  }, [noteId]);

  const handleUseLatestValue = useCallback(() => {
    if (conflictKind === 'edit') {
      updateCustomPropDraft(noteId, (prev) => ({
        ...prev,
        editingKey: null,
        editingValue: '',
        editingBaseValue: undefined,
        conflictKind: null,
        notifiedConflictSignature: null,
        error: null,
      }));
    } else if (conflictKind === 'add') {
      updateCustomPropDraft(noteId, (prev) => ({
        ...prev,
        adding: false,
        addingBaseExisted: false,
        newKey: '',
        newValue: '',
        conflictKind: null,
        notifiedConflictSignature: null,
        error: null,
      }));
    }
  }, [conflictKind, noteId]);

  const handleConfirmOverwrite = useCallback(() => {
    if (conflictKind === 'edit') {
      void saveEditedValue({ forceOverwrite: true });
    } else if (conflictKind === 'add') {
      void addProp({ forceOverwrite: true });
    }
  }, [addProp, conflictKind, saveEditedValue]);

  const orphanedEditingRow =
    editingKey !== null &&
    !Object.hasOwn(value, editingKey) &&
    !entries.some(([k]) => k === editingKey);

  return (
    <div className="notes-props-editor" data-notes-props-editor>
      <div className="notes-props-header">
        <SlidersHorizontal size={15} aria-hidden="true" />
        <h3>{t('notesWorkspace.props.title', { defaultValue: '属性' })}</h3>
        {entries.length > 0 && <span className="notes-props-count">{entries.length}</span>}
        {saving && <CircleNotch className="notes-props-spinner" size={13} aria-hidden="true" />}
        {canEdit && !adding && (
          <DsButton
            variant="ghost"
            size="sm"
            className="notes-props-add-button"
            disabled={saving}
            onClick={() => {
              updateCustomPropDraft(noteId, (prev) => ({
                ...prev,
                adding: true,
                addingBaseExisted: false,
                error: null,
              }));
            }}
          >
            <Plus size={13} aria-hidden="true" />
            {t('notesWorkspace.props.add', { defaultValue: '添加属性' })}
          </DsButton>
        )}
      </div>

      <NoteLearningPropsFields noteId={noteId} value={value} readOnly={!canEdit} disabled={saving || adding || editingKey !== null} onSave={commit} />
      {canEdit && <LegacyLearningPropsMapper value={value} disabled={saving || adding || editingKey !== null} onSave={commit} />}

      {entries.length === 0 && !orphanedEditingRow && !adding && !canEdit && (
        <p className="notes-props-empty">
          {t('notesWorkspace.props.emptyReadOnly', { defaultValue: '暂无属性。' })}
        </p>
      )}

      {(entries.length > 0 || orphanedEditingRow) && (
        <dl className="notes-props-list">
          {entries.map(([key, propValue]) => (
            <div key={key} className="notes-props-row" data-prop-key={key}>
              <dt title={key}>{key}</dt>
              {editingKey === key ? (
                <dd className="notes-props-editing">
                  <input
                    value={editingValue}
                    disabled={saving}
                    onChange={(event) => {
                      const val = event.target.value;
                      updateCustomPropDraft(noteId, (prev) => ({
                        ...prev,
                        editingValue: val,
                        error: prev.conflictKind === 'edit' ? prev.error : null,
                      }));
                    }}
                    onKeyDown={(event) => {
                      if (event.defaultPrevented || isComposingKeyEvent(event) || saving) return;
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void saveEditedValue();
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        cancelEdit();
                      }
                    }}
                    aria-label={t('notesWorkspace.props.editValueAria', {
                      defaultValue: '编辑属性 {{key}} 的值',
                      key,
                    })}
                    autoFocus
                  />
                  <DsButton
                    variant="ghost"
                    size="sm"
                    iconOnly
                    className={cn('notes-props-icon-btn', coarseHitClassFor28)}
                    disabled={saving}
                    onClick={() => void saveEditedValue()}
                    aria-label={t('notesWorkspace.props.confirmEdit', { defaultValue: '保存属性值' })}
                    title={t('notesWorkspace.props.confirmEdit', { defaultValue: '保存属性值' })}
                  >
                    <Check size={14} aria-hidden="true" />
                  </DsButton>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    iconOnly
                    className={cn('notes-props-icon-btn', coarseHitClassFor28)}
                    disabled={saving}
                    onClick={cancelEdit}
                    aria-label={t('notesWorkspace.props.cancelEdit', { defaultValue: '取消编辑' })}
                    title={t('notesWorkspace.props.cancelEdit', { defaultValue: '取消编辑' })}
                  >
                    <X size={14} aria-hidden="true" />
                  </DsButton>
                </dd>
              ) : (
                <dd className="notes-props-value-row">
                  <span className="notes-props-value" title={propValue}>{propValue}</span>
                  {canEdit && (
                    <span className="notes-props-row-actions">
                      <DsButton
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className={cn('notes-props-icon-btn', coarseHitClassFor28)}
                        disabled={saving}
                        onClick={() => {
                          updateCustomPropDraft(noteId, (prev) => ({
                            ...prev,
                            editingKey: key,
                            editingValue: propValue,
                            editingBaseValue: value[key],
                            conflictKind: null,
                            notifiedConflictSignature: null,
                            error: null,
                          }));
                        }}
                        aria-label={t('notesWorkspace.props.editAria', {
                          defaultValue: '编辑属性 {{key}}',
                          key,
                        })}
                        title={t('notesWorkspace.props.editAria', {
                          defaultValue: '编辑属性 {{key}}',
                          key,
                        })}
                      >
                        <PencilSimple size={14} aria-hidden="true" />
                      </DsButton>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className={cn('notes-props-icon-btn', coarseHitClassFor28)}
                        disabled={saving}
                        onClick={() => void removeProp(key)}
                        aria-label={t('notesWorkspace.props.removeAria', {
                          defaultValue: '删除属性 {{key}}',
                          key,
                        })}
                        title={t('notesWorkspace.props.removeAria', {
                          defaultValue: '删除属性 {{key}}',
                          key,
                        })}
                      >
                        <Trash size={14} aria-hidden="true" />
                      </DsButton>
                    </span>
                  )}
                </dd>
              )}
            </div>
          ))}
          {orphanedEditingRow && editingKey !== null && (
            <div key={editingKey} className="notes-props-row" data-prop-key={editingKey}>
              <dt title={editingKey}>{editingKey}</dt>
              <dd className="notes-props-editing">
                <input
                  value={editingValue}
                  disabled={saving}
                  onChange={(event) => {
                    const val = event.target.value;
                    updateCustomPropDraft(noteId, (prev) => ({
                      ...prev,
                      editingValue: val,
                    }));
                  }}
                  aria-label={t('notesWorkspace.props.editValueAria', {
                    defaultValue: '编辑属性 {{key}} 的值',
                    key: editingKey,
                  })}
                />
                <DsButton
                  variant="ghost"
                  size="sm"
                  iconOnly
                  className={cn('notes-props-icon-btn', coarseHitClassFor28)}
                  disabled={saving}
                  onClick={() => void saveEditedValue()}
                  aria-label={t('notesWorkspace.props.confirmEdit', { defaultValue: '保存属性值' })}
                  title={t('notesWorkspace.props.confirmEdit', { defaultValue: '保存属性值' })}
                >
                  <Check size={14} aria-hidden="true" />
                </DsButton>
                <DsButton
                  variant="ghost"
                  size="sm"
                  iconOnly
                  className={cn('notes-props-icon-btn', coarseHitClassFor28)}
                  disabled={saving}
                  onClick={cancelEdit}
                  aria-label={t('notesWorkspace.props.cancelEdit', { defaultValue: '取消编辑' })}
                  title={t('notesWorkspace.props.cancelEdit', { defaultValue: '取消编辑' })}
                >
                  <X size={14} aria-hidden="true" />
                </DsButton>
              </dd>
            </div>
          )}
        </dl>
      )}

      {canEdit && adding && (
        <div className="notes-props-add-form">
          <input
            ref={keyInputRef}
            value={newKey}
            disabled={saving}
            placeholder={t('notesWorkspace.props.keyPlaceholder', { defaultValue: '属性名' })}
            aria-label={t('notesWorkspace.props.keyPlaceholder', { defaultValue: '属性名' })}
            onChange={(event) => {
              const val = event.target.value;
              const existedAtInput = findMatchingKeyCaseInsensitive(value, val) !== undefined;
              updateCustomPropDraft(noteId, (prev) => ({
                ...prev,
                newKey: val,
                addingBaseExisted: existedAtInput,
                conflictKind: prev.conflictKind === 'add' ? null : prev.conflictKind,
                notifiedConflictSignature: prev.conflictKind === 'add' ? null : prev.notifiedConflictSignature,
                error: null,
              }));
            }}
            onKeyDown={(event) => {
              if (event.defaultPrevented || isComposingKeyEvent(event) || saving) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                cancelAdd();
              }
            }}
          />
          <input
            value={newValue}
            disabled={saving}
            placeholder={t('notesWorkspace.props.valuePlaceholder', { defaultValue: '值' })}
            aria-label={t('notesWorkspace.props.valuePlaceholder', { defaultValue: '值' })}
            onChange={(event) => {
              const val = event.target.value;
              updateCustomPropDraft(noteId, (prev) => ({
                ...prev,
                newValue: val,
                error: prev.conflictKind === 'add' ? prev.error : null,
              }));
            }}
            onKeyDown={(event) => {
              if (event.defaultPrevented || isComposingKeyEvent(event) || saving) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                void addProp();
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                cancelAdd();
              }
            }}
          />
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className={cn('notes-props-icon-btn', coarseHitClassFor28)}
            disabled={saving}
            onClick={() => void addProp()}
            aria-label={t('notesWorkspace.props.confirmAdd', { defaultValue: '添加属性' })}
            title={t('notesWorkspace.props.confirmAdd', { defaultValue: '添加属性' })}
          >
            <Check size={14} aria-hidden="true" />
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className={cn('notes-props-icon-btn', coarseHitClassFor28)}
            disabled={saving}
            onClick={cancelAdd}
            aria-label={t('notesWorkspace.props.cancelAdd', { defaultValue: '取消添加' })}
            title={t('notesWorkspace.props.cancelAdd', { defaultValue: '取消添加' })}
          >
            <X size={14} aria-hidden="true" />
          </DsButton>
        </div>
      )}

      {error && (
        <p id={errorId} className="notes-props-error" role="alert">{error}</p>
      )}

      {canEdit && conflictKind !== null && (
        <div className="notes-props-conflict-actions">
          <DsButton
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={handleUseLatestValue}
          >
            {t('notes:learning.use_latest_value', { defaultValue: '采用最新值' })}
          </DsButton>
          <DsButton
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={handleConfirmOverwrite}
          >
            {t('notes:learning.confirm_overwrite_prop', { defaultValue: '确认覆盖' })}
          </DsButton>
        </div>
      )}
    </div>
  );
};

export default NoteCustomPropsEditor;
