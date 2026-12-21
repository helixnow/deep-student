/**
 * Skills Management - 页面内全区技能编辑器
 *
 * 从卡片位置扩展到覆盖整个技能页面的内联编辑视图（absolute 于页面容器内，
 * 不逃出 OS 窗口），使用 CodeMirror 编辑指令内容
 */

import React, { useState, useMemo, useLayoutEffect, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { motion, AnimatePresence } from 'framer-motion';
import CodeMirror from '@uiw/react-codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import { vscodeDark, vscodeLight } from '@uiw/codemirror-theme-vscode';
import { Input } from '../ui/shad/Input';
import { DsButton } from '@/components/ui/DsButton';
import { Label } from '../ui/shad/Label';
import { Textarea } from '../ui/shad/Textarea';
import { SkillIdListInput } from './SkillIdListInput';
import { CustomScrollArea } from '../custom-scroll-area';
import { Trash, X } from '@phosphor-icons/react';
import { HorizontalResizable } from '../shared/Resizable';
import { cn } from '@/lib/utils';
import type { SkillDefinition, SkillLocation } from '@/features/chat/skills/types';
import {
  SkillActivationField, SkillPriorityField, SkillDiscardDialog, useSkillEditorForm, useSkillTextarea, type SkillEditorPosition, type SkillEditorDraftProps, type SkillFormData,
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

// 组件
// ============================================================================

export const SkillFullscreenEditor: React.FC<SkillFullscreenEditorProps> = ({
  open,
  onClose,
  skill,
  onSave,
  onDelete,
  theme = 'dark',
  requestCloseRef,
  draftRef,
  positionRef: sharedPosition,
  onDirtyChange,
  onComposingChange,
  saveState,
  deleteConfirmation,
}) => {
  const { t } = useTranslation(['skills', 'common']);
  const isEdit = Boolean(skill);
  const containerRef = useRef<HTMLDivElement>(null);
  const cmContainerRef = useRef<HTMLDivElement>(null);
  const localPosition = useRef<SkillEditorPosition | null>(null);
  const positionRef = sharedPosition ?? localPosition;
  const contentTextareaRef = useRef<HTMLTextAreaElement>(null);

  const isBuiltinSkill = skill?.isBuiltin === true;

  const {
    fieldId, formProps, restore, listProps, formData, errors, updateField, suggestId,
    isSaving, confirmDiscard, setConfirmDiscard, handleCloseRequest,
  } = useSkillEditorForm({
    open, skill, draftRef, positionRef, onDirtyChange, onComposingChange, saveState, deleteConfirmation,
    onSave, onClose,
  });

  // 桌面全屏编辑器默认直接提供可编辑 <Textarea> 承载 SKILL.md 正文，保留语法高亮按需切换
  const descriptionRef = useSkillTextarea(formData.description, open);
  const [useHighlightEditor, setUseHighlightEditor] = useState(() => Boolean(positionRef.current?.highlight));
  const viewRef = useRef<EditorView | null>(null);
  const focusPlain = useRef(false);
  // 动画完成状态 - 用于延迟渲染重量级组件
  const [isAnimationComplete, setIsAnimationComplete] = useState(false);

  // fallback: 如果 onLayoutAnimationComplete 未触发（无 layoutId 或 spring 未收敛），300ms 后强制渲染
  useEffect(() => {
    if (open && !isAnimationComplete) {
      const timer = setTimeout(() => setIsAnimationComplete(true), 300);
      return () => clearTimeout(timer);
    }
  }, [open, isAnimationComplete]);

  useLayoutEffect(() => {
    if (!useHighlightEditor && focusPlain.current) {
      focusPlain.current = false;
      restore('content');
    }
  }, [restore, useHighlightEditor]);

  const rememberCodeSelection = (view: EditorView, highlight: boolean) => {
    const { anchor, head, from, to } = view.state.selection.main;
    positionRef.current = {
      field: 'content', start: from, end: to, direction: anchor > head ? 'backward' : 'forward', highlight,
    };
  };

  const toggleHighlight = () => {
    const input = contentTextareaRef.current;
    if (input) {
      positionRef.current = {
        field: 'content', start: input.selectionStart, end: input.selectionEnd,
        direction: input.selectionDirection, highlight: true,
      };
    } else {
      if (viewRef.current) rememberCodeSelection(viewRef.current, false);
      else if (positionRef.current) positionRef.current.highlight = false;
      viewRef.current = null;
      focusPlain.current = true;
    }
    setUseHighlightEditor((prev) => !prev);
  };

  const initializeCodeEditor = (view: EditorView) => {
    viewRef.current = view;
    const last = positionRef.current;
    if (last?.field !== 'content') return;
    const start = Math.min(last.start ?? 0, view.state.doc.length);
    const end = Math.min(last.end ?? start, view.state.doc.length);
    const selection = last.direction === 'backward' ? { anchor: end, head: start } : { anchor: start, head: end };
    view.dispatch({ selection, scrollIntoView: true });
    const owner = view.dom.closest('[data-wb-window]');
    if ((!owner || owner.hasAttribute('data-focused')) && !view.dom.closest('[inert]')
      && (document.activeElement === document.body || containerRef.current?.contains(document.activeElement))) {
      view.focus();
    }
  };

  useEffect(() => {
    if (!open) {
      setIsAnimationComplete(false);
      setUseHighlightEditor(false);
      if (!sharedPosition) localPosition.current = null;
    }
  }, [open, sharedPosition]);

  useLayoutEffect(() => {
    if (!requestCloseRef) return;
    requestCloseRef.current = open ? handleCloseRequest : null;
    return () => {
      requestCloseRef.current = null;
    };
  }, [open, handleCloseRequest, requestCloseRef]);

  // 当前编辑的技能 ID（用于 layoutId）
  const layoutId = skill?.id ? `skill-card-${skill.id}` : undefined

  // CodeMirror 扩展
  const extensions = useMemo(() => [
    markdown(), EditorView.lineWrapping, EditorView.contentAttributes.of({
      id: `${fieldId}-content`, 'aria-label': t('skills:editor.content'),
      'aria-invalid': String(Boolean(errors.content)),
      ...(errors.content ? { 'aria-describedby': `${fieldId}-content-error` } : {}),
    }),
  ], [t, fieldId, errors.content]);
  const editorTheme = theme === 'dark' ? vscodeDark : vscodeLight;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key={skill?.id ? `edit-${skill.id}` : 'create-new'}
          ref={containerRef}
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
            {...formProps}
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
                className="@container/skill h-full w-full flex flex-col min-w-0 [overflow-wrap:anywhere]"
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: 0.1 }}
              >
                <CustomScrollArea className="flex-1">
                  <div className="space-y-4 px-3 py-5 @xs/skill:px-5 @lg/skill:px-7">
                    {/* ID 字段（仅创建模式） */}
                    {!isEdit && (
                      <div className="space-y-2">
                        <Label htmlFor={`${fieldId}-id`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                          {t('skills:editor.id')} *
                        </Label>
                        <Input
                          id={`${fieldId}-id`}
                          aria-invalid={Boolean(errors.id)}
                          aria-describedby={`${fieldId}-id-hint${errors.id ? ` ${fieldId}-id-error` : ''}`}
                          value={formData.id}
                          onChange={(e) => updateField('id', (e.target as HTMLInputElement).value)}
                          placeholder={t('skills:editor.id_placeholder')}
                          className={cn(
                            'bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors h-10',
                            errors.id && 'border-destructive'
                          )}
/>
                        {errors.id && (
                          <p id={`${fieldId}-id-error`} role="alert" className="text-xs text-destructive">{errors.id}</p>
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
                        aria-invalid={Boolean(errors.name)}
                        aria-describedby={errors.name ? `${fieldId}-name-error` : undefined}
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
                        <p id={`${fieldId}-name-error`} role="alert" className="text-xs text-destructive">{errors.name}</p>
                      )}
                    </div>

                    {/* 描述 */}
                    <div className="space-y-2">
                      <Label htmlFor={`${fieldId}-description`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                        {t('skills:editor.description')} *
                      </Label>
                      <Textarea
                        id={`${fieldId}-description`}
                        aria-invalid={Boolean(errors.description)}
                        aria-describedby={errors.description ? `${fieldId}-description-error` : undefined}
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
                        <p id={`${fieldId}-description-error`} role="alert" className="text-xs text-destructive">{errors.description}</p>
                      )}
                      <p className="text-2xs text-muted-foreground/60 text-right">
                        {formData.description.length}/1024
                      </p>
                    </div>

                    {/* 版本和作者 */}
                    <div className="grid grid-cols-1 gap-4 @xs/skill:grid-cols-2">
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
                    <div className="grid grid-cols-1 gap-4 @lg/skill:grid-cols-[1fr_2fr]">
                      <SkillPriorityField
                        id={`${fieldId}-priority`}
                        value={formData.priority}
                        initialValue={skill?.priority}
                        error={errors.priority}
                        onChange={(priority) => updateField('priority', priority)}
                      />
                      <div className="space-y-2">
                        <span id={`${fieldId}-skill_type`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                          {t('skills:editor.skill_type')}
                        </span>
                        <div role="group" aria-labelledby={`${fieldId}-skill_type`} className="grid grid-cols-1 gap-2 @[16rem]/skill:grid-cols-2">
                          <DsButton
                            type="button"
                            aria-pressed={formData.skillType === 'standalone'} variant={formData.skillType === 'standalone' ? 'default' : 'ghost'}
                            onClick={() => updateField('skillType', 'standalone')}
                            className="w-full px-2 aria-pressed:bg-primary/15 aria-pressed:text-primary"
                          >
                            {t('skills:editor.skill_type_standalone')}
                          </DsButton>
                          <DsButton
                            type="button"
                            aria-pressed={formData.skillType === 'composite'} variant={formData.skillType === 'composite' ? 'default' : 'ghost'}
                            onClick={() => updateField('skillType', 'composite')}
                            className="w-full px-2 aria-pressed:bg-primary/15 aria-pressed:text-primary"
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
                      <SkillIdListInput id={`${fieldId}-dependencies`} {...listProps('dependencies')} />
                      <p id={`${fieldId}-dependencies-hint`} className="text-2xs text-muted-foreground/60">
                        {t('skills:editor.dependencies_hint')}
                      </p>
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor={`${fieldId}-related_skills`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                        {t('skills:editor.related_skills')}
                      </Label>
                      <SkillIdListInput id={`${fieldId}-related_skills`} {...listProps('relatedSkills')} />
                      <p id={`${fieldId}-related_skills-hint`} className="text-2xs text-muted-foreground/60">
                        {t('skills:editor.related_skills_hint')}
                      </p>
                    </div>

                    <SkillActivationField
                      id={`${fieldId}-disable-auto`}
                      checked={formData.disableAutoInvoke}
                      onChange={(value) => updateField('disableAutoInvoke', value)}
                    />

                    {/* 绑定工具 */}
                    <div className="pt-4 border-t border-border/20">
                      <EmbeddedToolsEditor
                        fieldId={fieldId}
                        positionRef={positionRef}
                        error={errors.embeddedTools}
                        tools={formData.embeddedTools || []}
                        onChange={(tools) => updateField('embeddedTools', tools)}
/>
                    </div>
                  </div>
                </CustomScrollArea>

                {/* 左侧底部：操作按钮 */}
                <div className="flex-none px-2 py-3 border-t border-border/20 flex flex-wrap items-center gap-1 bg-background relative z-10 @xs/skill:px-5 @xs/skill:gap-2">
                  {isEdit && skill && !isBuiltinSkill && onDelete && (
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="skill-editor-delete"
                      onClick={() => onDelete(skill)}
                      disabled={isSaving}
                      aria-label={t('skills:management.delete')}
                      className="min-w-11 gap-1.5 rounded-xl px-2 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    >
                      <Trash size={15} />
                      <span className="hidden @xs/skill:inline">{t('skills:management.delete')}</span>
                    </DsButton>
                  )}
                  <DsButton
                    type="button"
                    variant="outline"
                    onClick={handleCloseRequest}
                    disabled={isSaving}
                    className="flex-1 px-2 rounded-xl border-border/70 bg-background/60 text-foreground hover:bg-muted/50"
                  >
                    {t('common:actions.cancel')}
                  </DsButton>
                  <DsButton
                    type="submit"
                    variant="primary"
                    disabled={isSaving}
                    className="flex-1 px-2 rounded-xl border-primary/40 bg-primary/15 font-medium text-primary hover:bg-primary/25 transition-colors"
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
                    onClick={() => { if (useHighlightEditor) viewRef.current?.focus(); }}
                    className="text-xs font-medium text-muted-foreground uppercase tracking-wider"
                  >
                    {t('skills:editor.content')} *
                  </Label>
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="skill-content-mode-toggle"
                    onClick={toggleHighlight}
                    className="px-2.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {useHighlightEditor ? t('skills:editor.source_mode') : t('skills:editor.highlight_mode')}
                  </DsButton>
                </div>
                {errors.content && (
                  <p
                    role="alert"
                    id={`${fieldId}-content-error`} data-testid="skill-content-error"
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
                          onCreateEditor={initializeCodeEditor}
                          onUpdate={(update) => {
                            if (update.view.hasFocus && (update.selectionSet || update.focusChanged || update.docChanged)) {
                              rememberCodeSelection(update.view, true);
                            }
                          }}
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
                      aria-describedby={errors.content ? `${fieldId}-content-error` : undefined}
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
