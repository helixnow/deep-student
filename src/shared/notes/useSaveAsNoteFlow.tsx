/**
 * 「保存为笔记」目录选择流程（共享）。
 *
 * 用法：
 * ```tsx
 * const saveAsNote = useSaveAsNoteFlow({ openSource: 'pdf-selection' });
 * // 触发：saveAsNote.start({ content, title });
 * // 渲染：<SaveAsNoteFolderPicker {...saveAsNote.pickerProps} />
 * ```
 *
 * 移动端契约：
 * - 窄屏走 FolderPickerDialog 的 inline 全屏子屏（不用桌面 Dialog，窄屏不会溢出），
 *   外层套 fixed inset-0 让它脱离宿主气泡/面板的裁剪
 * - Android 返回键先关 picker：inline 形态由 FolderPickerDialog 自己
 *   registerBackHandler(BACK_PRIORITY.overlay) 承接
 * - inline 分支用 MobileSubviewChromeProvider value={null} 隔离统一顶栏通道：
 *   fixed 全屏承载脱离了宿主页面布局，即使树上有宿主（learning-hub 移动分支）
 *   也不能把顶栏推给它——fixed 层会盖住统一顶栏，且 screen:'center' 与
 *   PDF 划词所在的右屏不匹配。隔离后 FolderPickerDialog 视为无宿主，
 *   恢复自绘「返回 + 标题」行（Wave2-C R6 08-chrome §A）
 *
 * 两种落点（同一对话框内显式选择，默认仍是新建）：
 * - 新建笔记（默认）：选目录 → saveTextAsNote
 * - 追加到已有笔记：目录选择器底部条左侧的入口切到 AppendToNotePicker，
 *   选笔记 → appendTextToNote（正文末尾 `---` 分隔追加，不改目标笔记 _origin）。
 *   窄屏同样走 fixed 承载 + 统一顶栏隔离；返回键/返回箭头回到目录选择步骤
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { NotePencil } from '@phosphor-icons/react';
import { MobileSubviewChromeProvider } from '@/components/layout';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { FolderPickerDialog } from '@/features/learning-hub/components/finder/FolderPickerDialog';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useImeCompositionGuard } from './imeGuard';
import { saveTextAsNoteAndNotify, stripLeadingDuplicateTitle, type SaveTextAsNoteResult } from './saveTextAsNote';
import { appendTextToNoteAndNotify, type AppendTextToNoteResult } from './appendTextToNote';
import { AppendToNotePicker, type AppendTargetNote } from './AppendToNotePicker';
import type { NoteOrigin } from '@/features/notes/noteOrigin';

export interface SaveAsNoteRequest {
  /** 笔记正文 */
  content: string;
  /** 标题；缺省时从正文首行推导 */
  title?: string;
  /** 传入时允许编辑新笔记标题。追加仍使用原始段标题 title。 */
  suggestedTitle?: string;
  /** 标签 */
  tags?: string[];
  /** 来源（见 saveTextAsNote） */
  origin?: NoteOrigin;
}

export interface SaveAsNoteFolderPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (folderId: string | null, editedTitle?: string) => void;
  suggestedTitle?: string;
  title: string;
  /** 窄屏用全屏子屏而非桌面 Dialog */
  inline: boolean;
  /** 「追加到已有笔记」确认；缺省时不提供追加入口 */
  onConfirmAppend?: (note: AppendTargetNote) => void | Promise<boolean | undefined>;
  /** 追加步骤的标题 */
  appendTitle?: string;
  /** 正在保存/追加时防止重复提交 */
  isSaving?: boolean;
}

export interface SaveAsNoteFlow {
  /** 打开目录选择器；确认后写入并弹出带「打开笔记」的 toast */
  start: (request: SaveAsNoteRequest) => void;
  /** 是否有一次保存正在进行（目录已选、正在写入） */
  isSaving: boolean;
  /** 直接展开到 <SaveAsNoteFolderPicker /> 上 */
  pickerProps: SaveAsNoteFolderPickerProps;
}

export interface UseSaveAsNoteFlowOptions {
  /** DSTU_OPEN_NOTE 的 source（决定 Chat / Workbench 谁来打开，见 openNoteEvent.ts） */
  openSource?: string;
  /** 保存完成回调（成功或失败都会调用） */
  onSaved?: (result: SaveTextAsNoteResult) => void;
  /** 追加完成回调（成功或失败都会调用） */
  onAppended?: (result: AppendTextToNoteResult) => void;
}

export function useSaveAsNoteFlow(options?: UseSaveAsNoteFlowOptions): SaveAsNoteFlow {
  const { t } = useTranslation(['chatV2', 'learningHub']);
  const { isSmallScreen } = useBreakpoint();
  const [pending, setPending] = useState<SaveAsNoteRequest | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(false);

  const openSource = options?.openSource;
  const onSaved = options?.onSaved;
  const onAppended = options?.onAppended;

  const start = useCallback((request: SaveAsNoteRequest) => {
    if (!request.content?.trim() || isSavingRef.current) return;
    // 异步准备完成的另一条消息不能替换已打开的正文、标题或目录。
    setPending((current) => current ?? request);
  }, []);

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !isSavingRef.current) {
      setPending(null);
    }
  }, []);

  const handleConfirm = useCallback(async (folderId: string | null, editedTitle?: string) => {
    if (isSavingRef.current) return;
    const request = pending;
    if (!request) return;
    isSavingRef.current = true;
    setIsSaving(true);
    try {
      const title = editedTitle?.trim() || request.suggestedTitle?.trim() || request.title;
      const result = await saveTextAsNoteAndNotify(
        { content: request.content, title, tags: request.tags, folderId, origin: request.origin },
        { openSource },
      );
      if (result.ok) {
        setPending(null);
      }
      onSaved?.(result);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [pending, openSource, onSaved]);

  // 追加：只写正文（来源行随正文），origin 仅用于补聊天来源行，不改目标笔记 _origin
  const handleConfirmAppend = useCallback(async (note: AppendTargetNote) => {
    if (isSavingRef.current) return;
    const request = pending;
    if (!request) return;
    isSavingRef.current = true;
    setIsSaving(true);
    try {
      // 聊天整条消息沿用原段标题去重。新建路径由 saveTextAsNote 按最终标题去重。
      const content = request.origin?.kind === 'chat' && request.title
        ? stripLeadingDuplicateTitle(request.content, request.title)
        : request.content;
      const result = await appendTextToNoteAndNotify(
        { noteId: note.id, content, origin: request.origin, title: request.title },
        { openSource },
      );
      if (result.ok) {
        setPending(null);
      }
      onAppended?.(result);
      return result.ok;
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [pending, openSource, onAppended]);

  const pickerProps = useMemo<SaveAsNoteFolderPickerProps>(() => ({
    open: pending !== null,
    onOpenChange: handleOpenChange,
    onConfirm: handleConfirm,
    suggestedTitle: pending?.suggestedTitle,
    onConfirmAppend: handleConfirmAppend,
    title: t('chatV2:selectionToolbar.saveAsNotePickFolder', '选择保存目录'),
    appendTitle: t('chatV2:selectionToolbar.appendToNote', '追加到已有笔记'),
    inline: isSmallScreen,
    isSaving,
  }), [pending, handleOpenChange, handleConfirm, handleConfirmAppend, t, isSmallScreen, isSaving]);

  return { start, isSaving, pickerProps };
}

function NoteTitleField({ value, suggestion, onChange, inline, disabled }: {
  value: string;
  suggestion: string;
  onChange: (title: string) => void;
  inline: boolean;
  disabled: boolean;
}) {
  const { t } = useTranslation('chatV2');
  const ime = useImeCompositionGuard();
  return (
    <label className={inline ? 'shrink-0 px-3 py-2' : 'shrink-0 px-5 py-3'}>
      <span className="mb-1 block text-sm font-medium">{t('selectionToolbar.saveAsNoteTitle', '笔记标题')}</span>
      <Input
        value={value}
        placeholder={suggestion}
        disabled={disabled}
        enterKeyHint="done"
        onChange={(event) => onChange(event.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={() => {
          if (ime.isComposingRef.current) ime.onCompositionEnd();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.stopPropagation();
          if (ime.shouldIgnoreKeyEvent(event)) return;
          event.preventDefault();
          event.currentTarget.blur();
        }}
      />
    </label>
  );
}

/**
 * 目录选择器渲染壳。
 *
 * 窄屏：外层 fixed inset-0 让 FolderPickerDialog 的 inline 子屏铺满视口，
 * 不受宿主（消息气泡 / PDF 面板）的 overflow 裁剪影响。
 * 同时用 MobileSubviewChromeProvider value={null} 切断统一顶栏通道：
 * fixed 承载自成一屏，标题/返回必须由 FolderPickerDialog 自绘
 * （hosted=false），不得推给会被本层盖住的宿主顶栏。
 * 桌面 Dialog 分支不隔离——中屏「移动到…」等真接管场景不走本壳。
 */
export const SaveAsNoteFolderPicker: React.FC<SaveAsNoteFolderPickerProps> = ({
  open,
  onOpenChange,
  onConfirm,
  suggestedTitle,
  title,
  inline,
  onConfirmAppend,
  appendTitle,
  isSaving = false,
}) => {
  const { t } = useTranslation('chatV2');
  // 每次打开都从「新建笔记」开始：默认行为不变，追加是显式选择
  const [mode, setMode] = useState<'create' | 'append'>('create');
  const [editedTitle, setEditedTitle] = useState<string>();
  useEffect(() => {
    if (!open) {
      setMode('create');
      setEditedTitle(undefined);
    }
  }, [open]);
  const backToCreate = useCallback(() => {
    if (!isSaving) setMode('create');
  }, [isSaving]);
  const cancelAll = useCallback(() => onOpenChange(false), [onOpenChange]);

  if (!open) return null;

  const titleField = suggestedTitle !== undefined && (
    <NoteTitleField
      value={editedTitle ?? suggestedTitle}
      suggestion={suggestedTitle}
      onChange={setEditedTitle}
      inline={inline}
      disabled={isSaving}
    />
  );

  const appendEntry = onConfirmAppend ? (
    <DsButton
      variant="ghost"
      size="sm"
      disabled={isSaving}
      onClick={() => setMode('append')}
      className="gap-1.5 px-2 max-w-full"
    >
      <NotePencil size={14} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{t('selectionToolbar.appendToNote', '追加到已有笔记')}</span>
    </DsButton>
  ) : undefined;

  const appendPicker = mode === 'append' && onConfirmAppend ? (
    <AppendToNotePicker
      open={open}
      inline={inline}
      title={appendTitle || t('selectionToolbar.appendToNote', '追加到已有笔记')}
      onBack={backToCreate}
      onCancel={cancelAll}
      onConfirm={onConfirmAppend}
      isSaving={isSaving}
    />
  ) : null;
  const folderPicker = (
    <FolderPickerDialog
      open={open}
      onOpenChange={onOpenChange}
      onConfirm={titleField ? (folderId) => onConfirm(folderId, editedTitle) : onConfirm}
      title={title}
      inline={inline || undefined}
      beforeTree={appendPicker ? null : titleField}
      footerStart={appendEntry}
      confirmLabel={t('chatV2:selectionToolbar.saveAsNoteConfirm', '保存到此处')}
    />
  );

  if (inline) {
    const overlay = (
      <MobileSubviewChromeProvider value={null}>
        <div
          className="fixed inset-0 z-[var(--z-modal,1200)] bg-background"
          style={{
            bottom: titleField && mode === 'create' ? 'var(--keyboard-inset, 0px)' : undefined,
            paddingTop: 'var(--mobile-safe-area-top, var(--android-safe-area-top, env(safe-area-inset-top, 0px)))',
          }}
        >
          {/* 保留移动端目录树的选中项和展开状态，追加子屏返回时继续使用。 */}
          <div
            hidden={Boolean(appendPicker)}
            ref={(element) => { if (element) element.inert = isSaving; }}
          >
            {folderPicker}
          </div>
          {appendPicker}
        </div>
      </MobileSubviewChromeProvider>
    );
    return typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay;
  }

  return appendPicker ?? folderPicker;
};
