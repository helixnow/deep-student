/**
 * Skills Management - 技能编辑器
 *
 * 支持创建和编辑技能，包含基本信息和内容两个标签页
 * 支持 embeddedMode 用于移动端三屏布局
 */

import React, { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { DsDialog } from '../ui/DsDialog';
import { Input } from '../ui/shad/Input';
import { DsButton } from '@/components/ui/DsButton';
import { Label } from '../ui/shad/Label';
import { Textarea } from '../ui/shad/Textarea';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../ui/shad/Tabs';
import { SkillIdListInput } from './SkillIdListInput';
import { CustomScrollArea } from '../custom-scroll-area';
import { FileText, Gear, Trash, X, Wrench } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import type { SkillDefinition, SkillLocation } from '@/features/chat/skills/types';
import {
  SkillActivationField, SkillPriorityField, SkillDiscardDialog, useSkillEditorForm, useSkillTextarea, type SkillEditorDraftProps, type SkillFormData, type SkillEditorPosition,
} from './skillEditorDraft';
export type { SkillFormData } from './skillEditorDraft';
import { EmbeddedToolsEditor } from './EmbeddedToolsEditor';
import { SkillPackageSummary } from './SkillPackageSummary';

// ============================================================================
// 类型定义
// ============================================================================

export interface SkillEditorModalProps extends SkillEditorDraftProps {
  /** 是否打开 */
  open: boolean;
  /** 关闭回调 */
  onOpenChange: (open: boolean) => void;
  /** 编辑模式时传入已有技能 */
  skill?: SkillDefinition;
  /** 技能来源位置 */
  location: SkillLocation;
  /** 保存回调 */
  onSave: (data: SkillFormData) => Promise<void>;
  /** 删除技能回调（仅非内置已有技能） */
  onDelete?: (skill: SkillDefinition) => void;
  /** 嵌入模式：不使用 Dialog 包裹（用于移动端） */
  embeddedMode?: boolean;
  /**
   * 嵌入模式下暴露「带脏检查的关闭」入口（供页面顶栏返回箭头调用）。
   * 挂载时填充、卸载时清空。
   */
  requestCloseRef?: React.MutableRefObject<(() => void) | null>;
}

// 组件
// ============================================================================

export const SkillEditorModal: React.FC<SkillEditorModalProps> = ({
  open,
  onOpenChange,
  skill,
  onSave,
  onDelete,
  embeddedMode = false,
  requestCloseRef,
  draftRef,
  positionRef,
  onDirtyChange,
  onComposingChange,
  saveState,
  deleteConfirmation,
}) => {
  const { t } = useTranslation(['skills', 'common']);
  const isEdit = Boolean(skill);

  const isBuiltinSkill = skill?.isBuiltin === true;
  const [activeTab, setActiveTab] = useState<string>(() => {
    const field = positionRef?.current?.field;
    return field === 'content' ? 'content' : field?.startsWith('tool-') ? 'tools' : 'basic';
  });
  const tabs = useRef<Record<string, SkillEditorPosition | null>>({});
  const onClose = useCallback(() => onOpenChange(false), [onOpenChange]);

  const {
    fieldId, formProps, listProps, formData, errors, updateField, suggestId,
    isSaving, confirmDiscard, setConfirmDiscard, handleCloseRequest,
  } = useSkillEditorForm({
    open, skill, draftRef, positionRef, onDirtyChange, onComposingChange, saveState, deleteConfirmation,
    onSave, onClose, setActiveTab,
  });

  const descriptionRef = useSkillTextarea(formData.description, embeddedMode && activeTab === 'basic');
  const contentRef = useSkillTextarea(formData.content, embeddedMode && activeTab === 'content');

  useLayoutEffect(() => {
    const last = tabs.current[activeTab];
    if (!last || last.start === null || last.end === null) return;
    const input = document.getElementById(`${fieldId}-${last.field}`);
    if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
      input.setSelectionRange(last.start, last.end, last.direction ?? 'none');
    }
  }, [activeTab, fieldId]);

  // 保持最新的取消逻辑，供返回键 / 页面顶栏返回箭头调用（注册保持稳定）
  const handleCloseRequestRef = useRef(handleCloseRequest);
  handleCloseRequestRef.current = handleCloseRequest;

  // 保活可见性守卫锚点：skills-management 保活隐藏后编辑器可能带着 open=true
  // 滞留在隐藏层里，返回键 handler 须先确认嵌入根节点可见才消费事件
  const embeddedRootRef = useRef<HTMLDivElement>(null);

  // 嵌入模式（移动端子屏）：
  // 1. Android 返回键 = 带脏检查的取消。注册在 MobileSlidingLayout 的
  //    overlay handler 之后（同优先级后注册者先执行），否则滑动布局会先
  //    收回右屏、绕过未保存更改确认。
  // 2. 向页面暴露 requestCloseRef，顶栏返回箭头复用同一取消逻辑。
  useEffect(() => {
    if (!embeddedMode || !open) return;
    const unregister = registerBackHandler(() => {
      // 保活守卫：隐藏保活层中滞留的编辑器不吞返回键，也不为不可见编辑器
      // 弹未保存更改确认（对照 EnhancedPdfViewer 的同款守卫）
      const el = embeddedRootRef.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      handleCloseRequestRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
    if (requestCloseRef) {
      requestCloseRef.current = () => handleCloseRequestRef.current();
    }
    return () => {
      unregister();
      if (requestCloseRef) {
        requestCloseRef.current = null;
      }
    };
  }, [embeddedMode, open, requestCloseRef]);

  const handleModalOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) onOpenChange(true);
    else handleCloseRequest();
  }, [handleCloseRequest, onOpenChange]);

  // 表单内容
  const formContent = (
    <form
      {...formProps}
      className={cn(
        deleteConfirmation && '!hidden',
        'flex h-full flex-col min-h-0 overflow-hidden bg-gradient-to-b from-background via-background to-background/98',
        embeddedMode && 'h-full'
      )}
    >
      {/* 头部：标题 + 关闭按钮 */}
      {!embeddedMode && (
        <div className="flex-none flex items-center justify-between px-4 pt-4 pb-2">
          <h2 className="text-lg font-semibold text-foreground">
            {isEdit
              ? t('skills:management.edit')
              : t('skills:management.create')}
          </h2>
          <DsButton
            type="button"
            variant="ghost"
            size="icon"
            onClick={handleCloseRequest}
            aria-label={t('common:actions.close')}
            disabled={isSaving}
            className="rounded-full text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]"
          >
            <X size={18} />
          </DsButton>
        </div>
      )}

      {/* 标签页 */}
      <Tabs
        value={activeTab}
        onValueChange={(tab) => {
          if (positionRef && tab !== activeTab) {
            tabs.current[activeTab] = positionRef.current;
            positionRef.current = tabs.current[tab] ?? {
              highlight: positionRef.current?.highlight,
              field: tab === 'content' ? 'content' : tab === 'tools' ? 'tool-add' : isEdit ? 'name' : 'id',
              start: null, end: null, direction: null,
            };
          }
          setActiveTab(tab);
        }}
        className="flex-1 flex flex-col min-h-0"
      >
        <div className="flex-none px-4 pt-3 border-b border-border/20 bg-gradient-to-b from-background/80 to-background">
          <TabsList className="@container bg-muted/20 border border-border/30 rounded-xl px-1.5 py-1 h-auto gap-1 shadow-sm">
            <TabsTrigger
              value="basic"
              className="max-lg:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] data-[state=active]:bg-background data-[state=active]:shadow-sm data-[state=active]:border-border/50 data-[state=active]:text-foreground border border-transparent rounded-lg px-2 @xs:px-3 py-2 transition-colors font-medium text-muted-foreground text-sm hover:text-foreground/80"
            >
              <Gear size={14} className="mr-1.5 hidden @xs:inline" />
              {t('skills:editor.tab_basic')}
            </TabsTrigger>
            <TabsTrigger
              value="content"
              className="max-lg:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] data-[state=active]:bg-background data-[state=active]:shadow-sm data-[state=active]:border-border/50 data-[state=active]:text-foreground border border-transparent rounded-lg px-2 @xs:px-3 py-2 transition-colors font-medium text-muted-foreground text-sm hover:text-foreground/80"
            >
              <FileText size={14} className="mr-1.5 hidden @xs:inline" />
              {t('skills:editor.tab_content')}
            </TabsTrigger>
            <TabsTrigger
              value="tools"
              className="max-lg:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] data-[state=active]:bg-background data-[state=active]:shadow-sm data-[state=active]:border-border/50 data-[state=active]:text-foreground border border-transparent rounded-lg px-2 @xs:px-3 py-2 transition-colors font-medium text-muted-foreground text-sm hover:text-foreground/80"
            >
              <Wrench size={14} className="mr-1.5 hidden @xs:inline" />
              {t('skills:editor.tab_tools')}
              {formData.embeddedTools && formData.embeddedTools.length > 0 && (
                <span className="ml-1.5 text-2xs bg-primary/20 text-primary px-1.5 py-0.5 rounded-full">
                  {formData.embeddedTools.length}
                </span>
              )}
            </TabsTrigger>
          </TabsList>
        </div>

        <CustomScrollArea
          className="flex-1 min-h-0"
          viewportClassName="pr-2 pb-10"
        >
          <div className="@container/skill p-4 [overflow-wrap:anywhere]">
            {/* 基本信息标签 */}
            <TabsContent value="basic" className="mt-0 space-y-4 focus-visible:outline-none">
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
                  onChange={(e) => updateField('description', e.currentTarget.value)}
                  placeholder={t('skills:editor.description_placeholder')}
                  rows={embeddedMode ? undefined : 2}
                  className={cn(
                    'bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors',
                    embeddedMode ? 'overflow-hidden resize-none min-h-[80px]' : 'resize-none',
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
              <div className="grid grid-cols-1 gap-4 @lg/skill:grid-cols-2">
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

              {/* 优先级 */}
              <SkillPriorityField
                id={`${fieldId}-priority`}
                value={formData.priority}
                initialValue={skill?.priority}
                error={errors.priority}
                onChange={(priority) => updateField('priority', priority)}
              />

              {/* 组合关系 */}
              <div className="grid grid-cols-1 gap-4 @lg/skill:grid-cols-2">
                <div className="space-y-2">
                  <span id={`${fieldId}-skill_type`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                    {t('skills:editor.skill_type')}
                  </span>
                  <div role="group" aria-labelledby={`${fieldId}-skill_type`} className="grid grid-cols-1 gap-2 @[15rem]/skill:grid-cols-2">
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
                  <p className="text-2xs text-muted-foreground/60">
                    {t('skills:editor.skill_type_hint')}
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor={`${fieldId}-dependencies`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider">
                    {t('skills:editor.dependencies')}
                  </Label>
                  <SkillIdListInput id={`${fieldId}-dependencies`} {...listProps('dependencies')} />
                  <p id={`${fieldId}-dependencies-hint`} className="text-2xs text-muted-foreground/60">
                    {t('skills:editor.dependencies_hint')}
                  </p>
                </div>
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
            </TabsContent>

            {/* 内容标签 */}
            <TabsContent value="content" className="mt-0 focus-visible:outline-none h-full flex flex-col">
              <div className="space-y-2 flex-1 flex flex-col min-h-0">
                <Label htmlFor={`${fieldId}-content`} className="text-xs font-medium text-muted-foreground/80 uppercase tracking-wider flex-none">
                  {t('skills:editor.content')} *
                </Label>
                <Textarea
                  id={`${fieldId}-content`}
                  ref={contentRef}
                  data-testid="skill-content-textarea"
                  value={formData.content}
                  onChange={(e) => updateField('content', e.currentTarget.value)}
                  placeholder={t('skills:editor.content_placeholder')}
                  aria-invalid={Boolean(errors.content)}
                  aria-describedby={errors.content ? `${fieldId}-content-error` : undefined}
                  className={cn(
                    'bg-muted/30 border-transparent hover:border-border/50 focus:border-primary/30 focus:bg-background transition-colors font-mono text-sm',
                    embeddedMode ? 'overflow-hidden resize-none min-h-[200px]' : 'resize-none flex-1 min-h-[300px]',
                    errors.content && 'border-destructive'
                  )}
/>
                {errors.content && (
                  <p role="alert" id={`${fieldId}-content-error`} data-testid="skill-content-error" className="text-xs text-destructive flex-none">
                    {errors.content}
                  </p>
                )}
                <p className="text-2xs text-muted-foreground/60 flex-none">
                  {t('skills:editor.content_hint')}
                </p>
              </div>
            </TabsContent>

            {/* 绑定工具标签 */}
            <TabsContent value="tools" className="mt-0 focus-visible:outline-none">
              <EmbeddedToolsEditor
                fieldId={fieldId}
                positionRef={positionRef}
                error={errors.embeddedTools}
                tools={formData.embeddedTools || []}
                onChange={(tools) => updateField('embeddedTools', tools)}
/>
            </TabsContent>
          </div>
        </CustomScrollArea>
      </Tabs>

      {/* 底部按钮 */}
      <div
        data-wb-blur-surface
        className="flex-none px-4 pt-3 border-t border-border/40 flex items-center justify-between gap-2 bg-gradient-to-t from-background via-background/95 to-background/80 backdrop-blur supports-[backdrop-filter]:backdrop-blur-md"
        style={{
          paddingBottom: embeddedMode
            ? 'calc(var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px)) + 16px)'
            : '14px',
        }}
      >
        <div>
          {isEdit && skill && !isBuiltinSkill && onDelete && (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid="skill-editor-delete"
              onClick={() => onDelete(skill)}
              disabled={isSaving}
              className="gap-1.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash size={15} />
              <span>{t('skills:management.delete')}</span>
            </DsButton>
          )}
        </div>
        <div className="flex items-center gap-2">
          <DsButton
            type="button"
            variant="ghost"
            onClick={handleCloseRequest}
            disabled={isSaving}
            className="hover:bg-[var(--interactive-hover)] text-muted-foreground hover:text-foreground"
          >
            {t('common:actions.cancel')}
          </DsButton>
          <DsButton
            type="submit"
            disabled={isSaving}
            className="min-w-[100px] shadow-md hover:shadow-lg transition-colors"
          >
            {isSaving
              ? t('common:actions.saving')
              : t('common:actions.save')}
          </DsButton>
        </div>
      </div>
    </form>
  );

  const discardDialog = confirmDiscard && (
    <SkillDiscardDialog
      name={formData.name}
      onClose={() => setConfirmDiscard(false)}
      onDiscard={() => onOpenChange(false)}
    />
  );

  // 嵌入模式：直接返回表单内容
  if (embeddedMode) {
    return (
      <div ref={embeddedRootRef} className="h-full flex flex-col bg-background">
        {deleteConfirmation?.content}
        {formContent}
        {discardDialog}
      </div>
    );
  }

  // 模态框模式：使用 Dialog 包裹
  return (
    <DsDialog
      open={open}
      onOpenChange={handleModalOpenChange}
      closeOnOverlay={false}
      showClose={false}
      aria-label={t(isEdit ? 'skills:management.edit' : 'skills:management.create')}
      maxWidth="max-w-[640px]"
      className="p-0 overflow-hidden"
    >
      {deleteConfirmation?.content}
      {formContent}
      {discardDialog}
    </DsDialog>
  );
};

export default SkillEditorModal;
