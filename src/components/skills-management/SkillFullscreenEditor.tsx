/**
 * Skills Management - 页面内全区技能编辑器
 *
 * 从卡片位置扩展到覆盖整个技能页面的内联编辑视图（absolute 于页面容器内，
 * 不逃出 OS 窗口），使用 CodeMirror 编辑指令内容
 */

import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { motion, AnimatePresence, LayoutGroup } from 'framer-motion';
import CodeMirror from '@uiw/react-codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import { vscodeDark, vscodeLight } from '@uiw/codemirror-theme-vscode';
import { Input } from '../ui/shad/Input';
import { DsButton } from '@/components/ui/DsButton';
import { Label } from '../ui/shad/Label';
import { Textarea } from '../ui/shad/Textarea';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../ui/shad/Tabs';
import TagInput from '../ui/shad/TagInput';
import { CustomScrollArea } from '../custom-scroll-area';
import { Trash, X } from '@phosphor-icons/react';
import { HorizontalResizable } from '../shared/Resizable';
import { cn } from '@/lib/utils';
import { showGlobalNotification } from '../UnifiedNotification';
import type { SkillDefinition, SkillLocation } from '@/features/chat/skills/types';
import {
  normalizeSkillIdList, SkillDiscardDialog, useSkillEditorDraft, useSkillEditorPosition, type SkillEditorDraftProps, type SkillFormData,
} from './skillEditorDraft';
export type { SkillFormData } from './skillEditorDraft';
import { EmbeddedToolsEditor } from './EmbeddedToolsEditor';
import { CodeMirrorScrollOverlay } from './CodeMirrorScrollOverlay';
import { SkillPackageSummary } from './SkillPackageSummary';
import './SkillFullscreenEditor.css';

// ============================================================================
// 类型定义
// ============================================================================

export interface SkillFullscreenEditorProps extends SkillEditorDraftProps {
  /** 是否打开 */
  open: boolean;
  /** 关闭回调 */
  onClose: () => void;
  /** 编辑模式时传入已有技能 */
  skill?: SkillDefinition;
  /** 技能来源位置 */
  location: SkillLocation;
  /** 保存回调 */
  onSave: (data: SkillFormData) => Promise<void>;
  /** 删除技能回调（仅非内置已有技能） */
  onDelete?: (skill: SkillDefinition) => void;
  /** 卡片原始位置（用于动画） */
  originRect?: DOMRect | null;
  /** 主题模式 */
  theme?: 'light' | 'dark';
  /** 外部顶栏面包屑返回时触发内部未保存修改确认 */
  requestCloseRef?: React.MutableRefObject<(() => void) | null>;
}

interface ValidationErrors {
  id?: string;
  name?: string;
  description?: string;
  content?: string;
}

// ============================================================================
// 验证函数
// ============================================================================

function validateForm(
  data: SkillFormData,
  isEdit: boolean,
  isBuiltinSkill: boolean,
  t: (key: string, ...args: unknown[]) => string
): ValidationErrors {
  const errors: ValidationErrors = {};

  const trimmedId = data.id.trim();
  const trimmedName = data.name.trim();
  const trimmedDesc = data.description.trim();
  const trimmedContent = data.content.trim();

  if (!isEdit) {
    if (!trimmedId) {
      errors.id = t('skills:validation.id_required');
    } else if (!/^[a-z0-9-]+$/.test(trimmedId)) {
      errors.id = t('skills:validation.id_invalid');
    } else if (trimmedId.length > 64) {
      errors.id = t('skills:validation.id_invalid');
    }
  }

  if (!trimmedName) {
    errors.name = t('skills:validation.name_required');
  } else if (trimmedName.length > 64) {
    errors.name = t('skills:validation.name_too_long');
  } else if (!isBuiltinSkill) {
    if (/(deep-student|deepstudent)/i.test(trimmedName)) {
      errors.name = t('skills:validation.name_reserved');
    }
  }

  if (!trimmedDesc) {
    errors.description = t('skills:validation.description_required');
  } else if (trimmedDesc.length > 1024) {
    errors.description = t('skills:validation.description_too_long');
  }

  if (!trimmedContent) {
    errors.content = t('skills:validation.content_required');
  }

  return errors;
}

// ============================================================================
// 组件
// ============================================================================

export const SkillFullscreenEditor: React.FC<SkillFullscreenEditorProps> = ({
  open,
  onClose,
  skill,
  location,
  onSave,
  onDelete,
  originRect,
  theme = 'dark',
  requestCloseRef,
  draftRef,
  positionRef,
  onDirtyChange,
  saveState,
  deleteConfirmation,
}) => {
  const { t } = useTranslation(['skills', 'common']);
  const isEdit = Boolean(skill);
  const containerRef = useRef<HTMLDivElement>(null);
  const cmContainerRef = useRef<HTMLDivElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const contentTextareaRef = useRef<HTMLTextAreaElement>(null);

  // 表单状态
  const {
    formData, setFormData, isDirty, confirmDiscard, setConfirmDiscard, isSaving, setIsSaving, savingRef,
  } = useSkillEditorDraft(open, skill, { draftRef, onDirtyChange, saveState });
  const { fieldId, fieldEvents } = useSkillEditorPosition(open, positionRef, isEdit ? 'name' : 'id');
  const [errors, setErrors] = useState<ValidationErrors>({});
  const [activeTab, setActiveTab] = useState<string>('basic');
  // 桌面全屏编辑器默认直接提供可编辑 <Textarea> 承载 SKILL.md 正文，保留语法高亮按需切换
  const [useHighlightEditor, setUseHighlightEditor] = useState(false);
  // 动画完成状态 - 用于延迟渲染重量级组件
  const [isAnimationComplete, setIsAnimationComplete] = useState(false);

  // fallback: 如果 onLayoutAnimationComplete 未触发（无 layoutId 或 spring 未收敛），300ms 后强制渲染
  useEffect(() => {
    if (open && !isAnimationComplete) {
      const timer = setTimeout(() => setIsAnimationComplete(true), 300);
      return () => clearTimeout(timer);
    }
  }, [open, isAnimationComplete]);

  // 自动调整描述 Textarea 高度
  useEffect(() => {
    const textarea = descriptionRef.current;
    if (textarea) {
      textarea.style.height = 'auto';
      textarea.style.height = `${textarea.scrollHeight}px`;
    }
  }, [formData.description, open]);

  useEffect(() => {
    setErrors({});
    setActiveTab('basic');
    setUseHighlightEditor(false);
    setIsAnimationComplete(false);
  }, [skill, open]);

  // 更新字段
  const updateField = useCallback(<K extends keyof SkillFormData>(
    field: K,
    value: SkillFormData[K]
  ) => {
    if (savingRef.current || deleteConfirmation) return;
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (errors[field as keyof ValidationErrors]) {
      setErrors((prev) => ({ ...prev, [field]: undefined }));
    }
  }, [errors, savingRef, deleteConfirmation, setFormData]);

  const isBuiltinSkill = skill?.isBuiltin === true;

  // 处理保存
  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingRef.current || isSaving || deleteConfirmation) return;

    const validationErrors = validateForm(formData, isEdit, isBuiltinSkill, t as any);
    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      if (validationErrors.id || validationErrors.name || validationErrors.description) {
        setActiveTab('basic');
      } else if (validationErrors.content) {
        setActiveTab('content');
        contentTextareaRef.current?.focus();
      }
      return;
    }

    const trimmedPayload = {
      ...formData,
      id: formData.id.trim(),
      name: formData.name.trim(),
      description: formData.description.trim(),
      version: formData.version?.trim(),
      author: formData.author?.trim(),
      skillType: formData.skillType,
      relatedSkills: normalizeSkillIdList(formData.relatedSkills),
      dependencies: normalizeSkillIdList(formData.dependencies),
      allowedTools: normalizeSkillIdList(formData.allowedTools),
      content: formData.content.trim(),
      embeddedTools: formData.embeddedTools,
    };

    savingRef.current = true;
    setIsSaving(true);
    try {
      await onSave(trimmedPayload);
      onClose();
    } catch (error) {
      console.error('[SkillFullscreenEditor] 保存失败:', error);
      // 操作闭环：保存失败必须有可见反馈（成功通知由 onSave 内部发出）
      showGlobalNotification(
        'error',
        t('skills:management.save_failed'),
        String(error),
      );
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }, [formData, isEdit, isBuiltinSkill, isSaving, savingRef, setIsSaving, deleteConfirmation, onSave, onClose, t]);

  const handleCloseRequest = useCallback(() => {
    if (savingRef.current || isSaving) return;
    if (deleteConfirmation) {
      deleteConfirmation.onCancel();
      return;
    }
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [isDirty, isSaving, savingRef, deleteConfirmation, onClose, setConfirmDiscard]);

  useEffect(() => {
    if (!requestCloseRef) return;
    requestCloseRef.current = open ? handleCloseRequest : null;
    return () => {
      requestCloseRef.current = null;
    };
  }, [open, handleCloseRequest, requestCloseRef]);

  // 根据名称生成建议 ID
  const suggestId = useCallback(() => {
    if (isEdit) return;
    const suggested = formData.name
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 32);
    if (suggested && !formData.id) {
      updateField('id', suggested);
    }
  }, [formData.name, formData.id, isEdit, updateField]);

  // 当前编辑的技能 ID（用于 layoutId）
  const layoutId = skill?.id ? `skill-card-${skill.id}` : undefined

  // CodeMirror 扩展
  const extensions = useMemo(() => [
    markdown(), EditorView.lineWrapping, EditorView.contentAttributes.of({ 'aria-label': t('skills:editor.content') }),
  ], [t]);
  const editorTheme = theme === 'dark' ? vscodeDark : vscodeLight;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key={skill?.id ? `edit-${skill.id}` : 'create-new'}
          ref={containerRef}
          {...fieldEvents}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.nativeEvent.isComposing) return;
            // Ignore keys from other windows and nested portal dialogs.
            if (confirmDiscard || !event.currentTarget.contains(event.target as Node)) return;
            const owner = event.currentTarget.closest('[data-wb-window]');
            if (owner && !owner.hasAttribute('data-focused')) return;
            event.preventDefault();
            event.stopPropagation();
            handleCloseRequest();
          }}
          layoutId={layoutId}
          className="absolute inset-0 z-30 bg-background overflow-hidden"
          style={{ willChange: 'transform' }}
          initial={{ opacity: layoutId ? 1 : 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: layoutId ? 1 : 0 }}
          transition={{
            layout: { type: 'spring', stiffness: 350, damping: 28 },
            opacity: { duration: 0.1 },
          }}
          onLayoutAnimationComplete={() => setIsAnimationComplete(true)}
        >
          {confirmDiscard && (
            <SkillDiscardDialog
              name={formData.name}
              onClose={() => setConfirmDiscard(false)}
              onDiscard={onClose}
            />
          )}
          {deleteConfirmation?.content}
          <form
            ref={(node) => { node?.toggleAttribute('inert', isSaving); }}
            aria-busy={isSaving}
            onSubmit={handleSubmit}
            className={cn('h-full flex flex-col', deleteConfirmation && '!hidden')}
          >
            {/* 顶部工具栏 */}
            <div className="flex-none flex items-center justify-between px-5 py-2 border-b border-border/20 bg-background sm:px-6 lg:px-7">
              <h2 className="text-sm font-medium text-foreground/80 truncate">
                {isEdit ? formData.name || skill?.id : t('skills:editor.new_skill')}
              </h2>
              <DsButton
                type="button"
                variant="ghost"
                size="icon"
                onClick={handleCloseRequest}
                disabled={isSaving}
                aria-label={t('common:actions.close')}
                className="[@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11"
              >
                <X size={18} />
              </DsButton>
            </div>
            <div className="flex-1 min-h-0">
            <HorizontalResizable
              keyboardResize
              initial={0.4}
              minLeft={0.3}
              minRight={0.4}
              className="h-full"
              left={
              <motion.div
                className="h-full w-full flex flex-col"
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: 0.1 }}
              >
                <CustomScrollArea className="flex-1">
                  <div className="space-y-4 px-5 py-5 sm:px-6 sm:py-6 lg:px-7 lg:py-7">
                    {/* ID 字段（仅创建模式） */}
                    {!isEdit && (
                      <div className="space-y-2">
                        <Label htmlFor={`${fieldId}-id`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                          {t('skills:editor.id')} *
                        </Label>
                        <Input
                          id={`${fieldId}-id`} aria-describedby={`${fieldId}-id-hint`}
                          value={formData.id}
                          onChange={(e) => updateField('id', (e.target as HTMLInputElement).value)}
                          placeholder={t('skills:editor.id_placeholder')}
                          className={cn(
                            'bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors h-10',
                            errors.id && 'border-destructive'
                          )}
/>
                        {errors.id && (
                          <p className="text-xs text-destructive">{errors.id}</p>
                        )}
                        <p id={`${fieldId}-id-hint`} className="text-2xs text-muted-foreground/60">
                          {t('skills:editor.id_hint')}
                        </p>
                      </div>
                    )}

                    {/* 名称 */}
                    <div className="space-y-2">
                      <Label htmlFor={`${fieldId}-name`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                        {t('skills:editor.name')} *
                      </Label>
                      {skill && (
                        <SkillPackageSummary skill={skill} variant="editor" />
                      )}
                      <Input
                        id={`${fieldId}-name`}
                        value={formData.name}
                        onChange={(e) => updateField('name', (e.target as HTMLInputElement).value)}
                        onBlur={suggestId}
                        placeholder={t('skills:editor.name_placeholder')}
                        className={cn(
                          'bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors h-10',
                          errors.name && 'border-destructive'
                        )}
/>
                      {errors.name && (
                        <p className="text-xs text-destructive">{errors.name}</p>
                      )}
                    </div>

                    {/* 描述 */}
                    <div className="space-y-2">
                      <Label htmlFor={`${fieldId}-description`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                        {t('skills:editor.description')} *
                      </Label>
                      <Textarea
                        id={`${fieldId}-description`}
                        ref={descriptionRef}
                        value={formData.description}
                        onChange={(e) => updateField('description', (e.target as HTMLTextAreaElement).value)}
                        placeholder={t('skills:editor.description_placeholder')}
                        className={cn(
                          'bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors resize-none min-h-[80px] overflow-hidden',
                          errors.description && 'border-destructive'
                        )}
/>
                      {errors.description && (
                        <p className="text-xs text-destructive">{errors.description}</p>
                      )}
                      <p className="text-2xs text-muted-foreground/60 text-right">
                        {formData.description.length}/1024
                      </p>
                    </div>

                    {/* 版本和作者 */}
                    <div className="grid gap-4 grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor={`${fieldId}-version`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                          {t('skills:editor.version')}
                        </Label>
                        <Input
                          id={`${fieldId}-version`}
                          value={formData.version}
                          onChange={(e) => updateField('version', (e.target as HTMLInputElement).value)}
                          placeholder="1.0.0"
                          className="bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors h-10"
/>
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor={`${fieldId}-author`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                          {t('skills:editor.author')}
                        </Label>
                        <Input
                          id={`${fieldId}-author`}
                          value={formData.author}
                          onChange={(e) => updateField('author', (e.target as HTMLInputElement).value)}
                          placeholder={t('skills:editor.author_placeholder')}
                          className="bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors h-10"
/>
                      </div>
                    </div>

                    {/* 优先级 + 技能类型 */}
                    <div className="grid gap-4 grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor={`${fieldId}-priority`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                          {t('skills:editor.priority')}
                        </Label>
                        <Input
                          id={`${fieldId}-priority`} aria-describedby={`${fieldId}-priority-hint`}
                          type="number"
                          min={1}
                          max={10}
                          value={formData.priority}
                          onChange={(e) => {
                            const value = parseInt((e.target as HTMLInputElement).value, 10);
                            if (!isNaN(value)) {
                              updateField('priority', Math.max(1, Math.min(10, value)));
                            }
                          }}
                          className="bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors h-10 w-24"
/>
                        <p id={`${fieldId}-priority-hint`} className="text-2xs text-muted-foreground/60">
                          {t('skills:editor.priority_hint')}
                        </p>
                      </div>
                      <div className="space-y-2">
                        <span id={`${fieldId}-skill_type`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                          {t('skills:editor.skill_type')}
                        </span>
                        <div role="group" aria-labelledby={`${fieldId}-skill_type`} className="grid grid-cols-2 gap-2">
                          <DsButton
                            type="button"
                            aria-pressed={formData.skillType === 'standalone'} variant={formData.skillType === 'standalone' ? 'default' : 'ghost'}
                            onClick={() => updateField('skillType', 'standalone')}
                            className="w-full [@media(pointer:coarse)]:!min-h-11"
                          >
                            {t('skills:editor.skill_type_standalone')}
                          </DsButton>
                          <DsButton
                            type="button"
                            aria-pressed={formData.skillType === 'composite'} variant={formData.skillType === 'composite' ? 'default' : 'ghost'}
                            onClick={() => updateField('skillType', 'composite')}
                            className="w-full [@media(pointer:coarse)]:!min-h-11"
                          >
                            {t('skills:editor.skill_type_composite')}
                          </DsButton>
                        </div>
                        <p className="hidden text-2xs text-muted-foreground/60 sm:block">
                          {t('skills:editor.skill_type_hint')}
                        </p>
                      </div>
                    </div>

                    {/* 依赖技能 */}
                    <div className="space-y-2">
                      <Label htmlFor={`${fieldId}-dependencies`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                        {t('skills:editor.dependencies')}
                      </Label>
                      <TagInput
                        id={`${fieldId}-dependencies`} aria-describedby={`${fieldId}-dependencies-hint`}
                        value={formData.dependencies ?? []}
                        onChange={(next) => updateField('dependencies', next)}
                        placeholder={t('skills:editor.skill_list_placeholder')}
/>
                      <p id={`${fieldId}-dependencies-hint`} className="text-2xs text-muted-foreground/60">
                        {t('skills:editor.dependencies_hint')}
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor={`${fieldId}-related_skills`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                        {t('skills:editor.related_skills')}
                      </Label>
                      <TagInput
                        id={`${fieldId}-related_skills`} aria-describedby={`${fieldId}-related_skills-hint`}
                        value={formData.relatedSkills ?? []}
                        onChange={(next) => updateField('relatedSkills', next)}
                        placeholder={t('skills:editor.skill_list_placeholder')}
/>
                      <p id={`${fieldId}-related_skills-hint`} className="text-2xs text-muted-foreground/60">
                        {t('skills:editor.related_skills_hint')}
                      </p>
                    </div>

                    {/* 绑定工具 */}
                    <div className="pt-4 border-t border-border/20">
                      <EmbeddedToolsEditor
                        tools={formData.embeddedTools || []}
                        onChange={(tools) => updateField('embeddedTools', tools)}
/>
                    </div>
                  </div>
                </CustomScrollArea>

                {/* 左侧底部：操作按钮 */}
                <div className="flex-none px-5 py-4 border-t border-border/20 flex items-center gap-2.5 bg-background relative z-10 sm:px-6 lg:px-7">
                  {isEdit && skill && !isBuiltinSkill && onDelete && (
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="skill-editor-delete"
                      onClick={() => onDelete(skill)}
                      disabled={isSaving}
                      className="gap-1.5 rounded-xl px-3 text-destructive hover:bg-destructive/10 hover:text-destructive [@media(pointer:coarse)]:!min-h-11"
                    >
                      <Trash size={15} />
                      <span>{t('skills:management.delete')}</span>
                    </DsButton>
                  )}
                  <DsButton
                    type="button"
                    variant="outline"
                    onClick={handleCloseRequest}
                    disabled={isSaving}
                    className="flex-1 rounded-xl border-border/70 bg-background/60 text-foreground hover:bg-muted/50 [@media(pointer:coarse)]:!min-h-11"
                  >
                    {t('common:actions.cancel')}
                  </DsButton>
                  <DsButton
                    type="submit"
                    variant="primary"
                    disabled={isSaving}
                    className="flex-1 rounded-xl border-primary/40 bg-primary/15 font-medium text-primary hover:bg-primary/25 transition-colors [@media(pointer:coarse)]:!min-h-11"
                  >
                    {isSaving
                      ? t('common:actions.saving')
                      : t('common:actions.save')}
                  </DsButton>
                </div>
              </motion.div>
              }
              right={
              <motion.div
                className="h-full w-full flex flex-col min-w-0"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: 0.15 }}
              >
                <div className="flex flex-none items-center justify-between gap-2 border-b border-border/20 bg-muted/15 px-4 py-2">
                  <Label
                    htmlFor={`${fieldId}-content`}
                    className="text-xs font-medium text-muted-foreground uppercase tracking-wider"
                  >
                    {t('skills:editor.content')} *
                  </Label>
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="skill-content-mode-toggle"
                    onClick={() => setUseHighlightEditor((prev) => !prev)}
                    className="h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {useHighlightEditor ? t('skills:editor.source_mode') : t('skills:editor.highlight_mode')}
                  </DsButton>
                </div>
                {errors.content && (
                  <p
                    role="alert"
                    data-testid="skill-content-error"
                    className="flex-none border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
                  >
                    {errors.content}
                  </p>
                )}
                <div ref={cmContainerRef} className="flex-1 min-h-0 overflow-hidden relative flex flex-col">
                  {useHighlightEditor ? (
                    isAnimationComplete ? (
                      <>
                        <CodeMirror
                          value={formData.content}
                          onChange={(value) => updateField('content', value)}
                          extensions={extensions}
                          theme={editorTheme}
                          height="100%"
                          className="h-full skill-codemirror-editor"
                          basicSetup={{
                            lineNumbers: true,
                            highlightActiveLineGutter: true,
                            highlightActiveLine: true,
                            foldGutter: true,
                            dropCursor: true,
                            allowMultipleSelections: true,
                            indentOnInput: true,
                            bracketMatching: true,
                            closeBrackets: true,
                            autocompletion: true,
                            rectangularSelection: true,
                            crosshairCursor: false,
                            highlightSelectionMatches: true,
                          }}
                        />
                        <CodeMirrorScrollOverlay containerRef={cmContainerRef} />
                      </>
                    ) : (
                      // 动画期间显示轻量占位符
                      <div className="h-full flex items-center justify-center bg-muted/20">
                        <div className="text-muted-foreground/50 text-sm">
                          {t('common:loading')}
                        </div>
                      </div>
                    )
                  ) : (
                    <Textarea
                      ref={contentTextareaRef}
                      id={`${fieldId}-content`}
                      data-testid="skill-content-textarea"
                      value={formData.content}
                      onChange={(e) => updateField('content', (e.target as HTMLTextAreaElement).value)}
                      placeholder={t('skills:editor.content_placeholder')}
                      aria-label={t('skills:editor.content')}
                      aria-invalid={Boolean(errors.content)}
                      className={cn(
                        'h-full flex-1 resize-none rounded-none border-0 bg-transparent px-5 py-4 font-mono text-sm leading-relaxed focus-visible:ring-0',
                        errors.content && 'ring-1 ring-inset ring-destructive/60',
                      )}
                    />
                  )}
                </div>
              </motion.div>
              }
/>
            </div>
          </form>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default SkillFullscreenEditor;
