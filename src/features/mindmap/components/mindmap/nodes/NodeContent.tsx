import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { X } from '@phosphor-icons/react';
import { isAndroid } from '@/utils/platform';
import { MobileTitleToolbar } from '../MobileTitleToolbar';
import { canOutdentOutlineNode } from '../../../views/outline/outlineStructureActions';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { BlankedText } from '../../shared/BlankedText';
import { InlineLatex } from '../../shared/InlineLatex';
import { containsLatex } from '../../../utils/renderLatex';
import type { BlankRange, MindMapImage, MindMapNodeRef } from '../../../types';
import { getMindMapPreferences } from '../../../utils/mindmapPreferences';
import { NodeRefList } from '../../shared/NodeRefCard';
import {
  claimActiveSelectionBubble,
  dismissActiveSelectionBubble,
  releaseActiveSelectionBubble,
  useTextSelectionBubble,
} from '../../../hooks/useTextSelectionBubble';
import { useImeCompositionGuard } from '../../../hooks/useImeCompositionGuard';
import { consumePendingTypeToEditChar } from '../../../hooks/useMindMapKeyboard';
import {
  CompletedCheckbox,
  NodeLinkButton,
  PriorityBadge,
  ProgressRing,
} from '../../shared/NodeDecorationBadges';
import type { NodeDecorations } from '../../../utils/nodeDecorations';
import type { NodeExcerptMeta } from '../../../utils/nodeAnchors';
import { NodeSourcePills } from '../../shared/NodeSourcePills';
import { useMindMapStoreApi, type MindMapStoreApi } from '../../../store';
import { useMindMapFarZoom, useMindMapTranslate } from '../../../hooks/useMindMapTheme';
import { findNodeById, findParentNode } from '../../../utils/node/find';
import { openNodeRef } from '../../../utils/openNodeRef';
import '../../../styles/node-edge-enhancements.css';

export interface NodeContentProps {
  nodeId?: string;
  text: string;
  note?: string;
  refs?: MindMapNodeRef[];
  /** 内嵌图片（导入内联小图）：正文上方渲染缩略图条 */
  images?: MindMapImage[];
  icon?: string;
  bgColor?: string;
  isRoot?: boolean;
  isCompleted?: boolean;
  isEditing?: boolean;
  isEditingNote?: boolean;
  blankedRanges?: BlankRange[];
  revealedIndices?: Record<number, boolean>;
  reciteMode?: boolean;
  isBold?: boolean;
  /** 只读预览模式（如 MindMapEmbed）：禁用 Store 写操作与选区挖空入口 */
  readonly?: boolean;
  /** 远景缩放（zoom < 0.45）语义降级门控 */
  isFarZoom?: boolean;
  /** 装饰角标（priority / progress / href），由节点壳层从 store 读取后传入 */
  decorations?: NodeDecorations | null;
  /** 摘录出处与原文（anchors / excerptQuote），由节点壳层从 store 索引读取后传入 */
  excerpt?: NodeExcerptMeta | null;
  /** 节点是否被选中（选中时出处胶囊显示移除按钮） */
  isSelected?: boolean;
  onRemoveAnchor?: (anchorUri: string) => void;
  onRemoveExcerptSlot?: (slotId: string) => void;
  onCardNoteChange?: (cardNote: string | undefined) => void;
  onToggleExpandedCard?: () => void;
  onToggleFlashcard?: () => void;
  /** 完成态以 checkbox 视觉呈现（style.showCheckbox） */
  showCheckbox?: boolean;
  /** checkbox 点击切换 completed */
  onToggleCompleted?: () => void;
  /**
   * 新建后未输入任何内容的空节点失焦/Escape 时回调（代替静默回滚）。
   * 壳层实现需自带连续建点守卫：editingNodeId 已移至新节点时不得删除。
   */
  onEmptyCommit?: () => void;
  onTextChange?: (text: string) => void;
  /** 挖空前对齐 store 文本且保留 blankedRanges */
  onCommitLiveText?: (text: string) => void;
  onNoteChange?: (note: string | undefined) => void;
  onStartEdit?: () => void;
  onEndEdit?: () => void;
  onEndEditNote?: () => void;
  /** 编辑中 Enter：提交正文后新建同级（根则子级）并进入新节点编辑 */
  onCommitAndCreateSibling?: () => void;
  /** 编辑中 Tab：提交正文后新建子节点并进入编辑 */
  onCommitAndCreateChild?: () => void;
  /** 编辑中 Shift+Enter：提交正文后进入备注编辑（画布键位，避免把备注写进正文） */
  onCommitAndEditNote?: () => void;
  onRevealBlank?: (rangeIndex: number) => void;
  /** 背诵会话统计：遮盖态挖空实际渲染进视口时上报（透传 BlankedText） */
  onBlanksPresented?: (rangeIndices: number[]) => void;
  onAddBlank?: (range: BlankRange) => void;
  onRemoveBlank?: (rangeIndex: number) => void;
  onToggleBold?: () => void;
  onRemoveRef?: (sourceId: string) => void;
  onClickRef?: (sourceId: string) => void;
  className?: string;
}

const TITLE_TEXT_STATIC_STYLE: React.CSSProperties = Object.freeze({
  userSelect: 'none',
  WebkitUserSelect: 'none',
});

// 软键盘改变视口或平移到屏外时，React Flow 会裁剪整个节点，React onBlur 不一定触发。
// 仅在输入框离屏期间保留当前编辑会话，不让一次视口变化提前提交或中断 Escape 取消。
type EditorField = 'text' | 'note';
const offscreenDrafts = new WeakMap<MindMapStoreApi, {
  nodeId: string;
  field: EditorField;
  value: string;
  start: number;
  end: number;
  release: () => boolean;
}>();

function useCanvasInlineEditor(
  nodeId: string | undefined,
  field: EditorField,
  inputRef: React.RefObject<HTMLTextAreaElement | null>,
  canceled: React.RefObject<boolean>,
  commit: () => void,
  restore: (value: string) => void,
) {
  const store = useMindMapStoreApi();
  const latest = useRef({ commit, restore });
  latest.current = { commit, restore };
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || !nodeId) return;
    const editingKey = field === 'text' ? 'editingNodeId' : 'editingNoteNodeId';
    const isCurrent = () => !canceled.current && store.getState()[editingKey] === nodeId;
    const draft = offscreenDrafts.get(store);
    if (draft?.release() && draft.nodeId === nodeId && draft.field === field) {
      latest.current.restore(draft.value);
      input.value = draft.value;
      input.setSelectionRange(draft.start, draft.end);
    }
    const unregister = store.getState().registerInlineEditor(() => {
      if (isCurrent()) latest.current.commit();
    });
    return () => {
      if (!unregister() || !isCurrent()) return;
      const { value, selectionStart: start, selectionEnd: end } = input;
      const trimmed = value.trim();
      const save = () => {
        const state = store.getState();
        const node = findNodeById(state.document.root, nodeId);
        if (!node || (node[field] ?? '') === trimmed) return;
        if (field === 'note') state.updateNode(nodeId, { note: trimmed || undefined });
        else if (trimmed) state.updateNode(nodeId, { text: trimmed });
      };
      // 保留原有的显式保存和撤销入口。文档被替换或丢弃时，旧注册失效，不能复活。
      const unregisterDraft = store.getState().registerInlineEditor((finish) => {
        if (finish) release();
        save();
      });
      const unsubscribe = store.subscribe((state) => {
        if (state[editingKey] !== nodeId && release()) save();
      });
      function release() {
        offscreenDrafts.delete(store);
        unsubscribe();
        return unregisterDraft();
      }
      offscreenDrafts.set(store, { nodeId, field, value, start, end, release });
    };
  }, [store, nodeId, field, inputRef, canceled]);
}

interface NodeTitleEditorProps {
  isRoot: boolean;
  onOutdent?: () => void;
  nodeId?: string;
  text: string;
  unnamedLabel: string;
  reciteMode: boolean;
  isBold: boolean;
  blankedRanges?: BlankRange[];
  onEmptyCommit?: () => void;
  onTextChange?: (text: string) => void;
  onCommitLiveText?: (text: string) => void;
  onEndEdit?: () => void;
  onCommitAndCreateSibling?: () => void;
  onCommitAndCreateChild?: () => void;
  onCommitAndEditNote?: () => void;
  onAddBlank?: (range: BlankRange) => void;
  onRemoveBlank?: (rangeIndex: number) => void;
  onToggleBold?: () => void;
}

const NodeTitleEditor: React.FC<NodeTitleEditorProps> = ({
  isRoot,
  onOutdent,
  nodeId,
  text,
  unnamedLabel,
  reciteMode,
  isBold,
  blankedRanges,
  onEmptyCommit,
  onTextChange,
  onCommitLiveText,
  onEndEdit,
  onCommitAndCreateSibling,
  onCommitAndCreateChild,
  onCommitAndEditNote,
  onAddBlank,
  onRemoveBlank,
  onToggleBold,
}) => {
  const t = useMindMapTranslate();
  const [editValue, setEditValue] = useState(text);
  const editValueRef = useRef(editValue);
  editValueRef.current = editValue;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const titleCanceledRef = useRef(false);
  const originalTextRef = useRef(text);
  const titleIme = useImeCompositionGuard();

  const {
    handleMouseUp: handleEditSelectionMouseUp,
    bubble: editSelectionBubble,
    close: closeEditSelectionBubble,
  } = useTextSelectionBubble({
    blankedRanges,
    isBold,
    onCommitLiveText: !reciteMode
      ? (live) => {
          editValueRef.current = live;
          setEditValue(live);
          onCommitLiveText?.(live);
        }
      : undefined,
    onAddBlank: !reciteMode ? onAddBlank : undefined,
    onRemoveBlank: !reciteMode ? onRemoveBlank : undefined,
    onToggleBold: !reciteMode ? onToggleBold : undefined,
  });

  useLayoutEffect(() => {
    titleCanceledRef.current = false;
    const pending = nodeId ? consumePendingTypeToEditChar(nodeId) : null;
    if (pending !== null) {
      editValueRef.current = pending;
      setEditValue(pending);
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.value = pending;
        inputRef.current.setSelectionRange(pending.length, pending.length);
      }
      return;
    }
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [nodeId]);

  const commitText = useCallback((live = inputRef.current?.value ?? editValueRef.current) => {
    const trimmed = live.trim();
    if (trimmed === '') {
      editValueRef.current = text || '';
      setEditValue(text || '');
    } else if (trimmed !== text) {
      onTextChange?.(trimmed);
    }
  }, [text, onTextChange]);

  useCanvasInlineEditor(nodeId, 'text', inputRef, titleCanceledRef,
    () => { if (inputRef.current?.value !== text) commitText(); },
    (value) => {
      editValueRef.current = value;
      setEditValue(value);
    });

  const handleSave = useCallback(() => {
    if (titleCanceledRef.current) return;
    const live = inputRef.current ? inputRef.current.value : editValueRef.current;
    if (live.trim() === '' && text.trim() === '' && onEmptyCommit) {
      onEmptyCommit();
      return;
    }
    commitText();
    onEndEdit?.();
  }, [commitText, text, onEmptyCommit, onEndEdit]);

  const canCreate = Boolean(editValue.trim() || text.trim());
  const createNext = useCallback((action?: () => void, live = inputRef.current?.value ?? editValueRef.current) => {
    if (!live.trim() && !text.trim()) return;
    commitText(live);
    (action ?? onEndEdit)?.();
  }, [commitText, onEndEdit, text]);

  const insertLineBreak = () => {
    const input = inputRef.current;
    if (!input) return;
    closeEditSelectionBubble();
    input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
    editValueRef.current = input.value;
    setEditValue(input.value);
    input.focus({ preventScroll: true });
  };

  // Android WebView 的软回车可能只派发 keyCode 229 + beforeinput。只处理原生换行意图，
  // 不解析粘贴内容中的换行。不可取消的事件在 input 阶段用换行前的草稿提交。
  const { isComposingKeyEvent } = titleIme;
  const handleNativeReturn = useCallback((event: InputEvent) => {
    if (event.inputType !== 'insertLineBreak' && event.inputType !== 'insertParagraph') return false;
    if (event.isComposing) return false;
    event.preventDefault();
    // Gboard 在英文预测上屏与换行之间也会触发 compositionend。原生非组合态的
    // insertLineBreak 是明确的换行动作，不能被 WebKit 的尾随 Enter 保护吞掉。
    if (isAndroid() || !isComposingKeyEvent({ key: 'Enter' })) {
      createNext(onCommitAndCreateSibling, editValueRef.current);
    }
    return true;
  }, [createNext, isComposingKeyEvent, onCommitAndCreateSibling]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const beforeInput = (event: InputEvent) => {
      if (event.cancelable) handleNativeReturn(event);
    };
    input.addEventListener('beforeinput', beforeInput);
    return () => input.removeEventListener('beforeinput', beforeInput);
  }, [handleNativeReturn]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (isComposingKeyEvent(e)) return;

    if (e.key === 'Enter') {
      if (e.shiftKey) {
        if (onCommitAndEditNote) {
          e.preventDefault();
          e.stopPropagation();
          commitText();
          onCommitAndEditNote();
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      createNext(onCommitAndCreateSibling);
      return;
    }
    if (e.key === 'Tab' && (e.shiftKey ? onOutdent : onCommitAndCreateChild)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        commitText();
        onOutdent?.();
      } else {
        createNext(onCommitAndCreateChild);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      titleCanceledRef.current = true;
      if (text.trim() === '' && onEmptyCommit) {
        onEmptyCommit();
        requestAnimationFrame(() => { titleCanceledRef.current = false; });
        return;
      }
      setEditValue(originalTextRef.current);
      onEndEdit?.();
      requestAnimationFrame(() => { titleCanceledRef.current = false; });
    }
  }, [isComposingKeyEvent, commitText, createNext, text, onEmptyCommit, onEndEdit, onCommitAndCreateSibling, onCommitAndCreateChild, onCommitAndEditNote, onOutdent]);

  const mirrorText = editValue
    ? (editValue.endsWith('\n') ? `${editValue}\u200b` : editValue)
    : (text || unnamedLabel || '\u200b');

  return (
    <>
      <div className="mm-title-editor-wrap relative grid w-full min-w-0 max-w-full">
        <span
          aria-hidden="true"
          data-testid="mm-title-editor-mirror"
          className="mm-node-text mm-title-editor-mirror col-start-1 row-start-1 invisible whitespace-pre-wrap break-words px-1 min-h-[1.2em] pointer-events-none select-none text-center"
        >
          {mirrorText}
        </span>
        <textarea
          ref={inputRef}
          rows={1}
          enterKeyHint="next"
          aria-label={t('contextMenu.edit')}
          value={editValue}
          onChange={(e) => {
            if (handleNativeReturn(e.nativeEvent as InputEvent)) return;
            titleCanceledRef.current = false;
            closeEditSelectionBubble();
            editValueRef.current = e.target.value;
            setEditValue(e.target.value);
          }}
          onBlur={handleSave}
          onCompositionStart={titleIme.onCompositionStart}
          onCompositionEnd={titleIme.onCompositionEnd}
          onKeyDown={handleKeyDown}
          onClick={(e) => e.stopPropagation()}
          onMouseUp={handleEditSelectionMouseUp}
          onTouchEnd={handleEditSelectionMouseUp}
          placeholder={text || unnamedLabel}
          className={cn(
            'mm-title-editor-input nopan nodrag absolute inset-0 block w-full h-full resize-none overflow-hidden bg-transparent px-1',
            'rounded-sm border-none outline-none ring-0 focus:ring-0',
            'whitespace-pre-wrap break-words text-inherit placeholder:[color:color-mix(in_srgb,currentColor_68%,transparent)]',
            'text-center',
          )}
          style={{ font: 'inherit', letterSpacing: 'inherit', lineHeight: 'inherit' }}
        />
      </div>
      {editSelectionBubble}
      {!reciteMode && onCommitAndCreateChild && (
        <MobileTitleToolbar
          inputRef={inputRef}
          onSibling={!isRoot && canCreate && onCommitAndCreateSibling
            ? () => createNext(onCommitAndCreateSibling)
            : undefined}
          onChild={canCreate ? () => createNext(onCommitAndCreateChild) : undefined}
          onBreak={insertLineBreak}
          onDone={handleSave}
        />
      )}
    </>
  );
};

interface NodeNoteEditorProps {
  nodeId?: string;
  note?: string;
  isRoot: boolean;
  onNoteChange?: (note: string | undefined) => void;
  onEndEditNote?: () => void;
}

// 旧版 WebView 不支持 field-sizing，才需要手动读 scrollHeight 强制布局。
function resizeNoteFallback(input: HTMLTextAreaElement) {
  if (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content')) return;
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
}

// 触屏备注不能受节点的宽度和画布缩放限制。先确定宿主，再挂载唯一的输入框，
// 避免移动 portal 时触发失焦提交或丢失软键盘。
const NodeNoteEditor: React.FC<NodeNoteEditorProps> = (props) => {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>();
  useLayoutEffect(() => {
    setHost(anchor.current?.closest<HTMLElement>('.mm-canvas-edit-host.mm-touch-editing') ?? null);
  }, []);
  if (host === undefined) return <span ref={anchor} hidden />;
  if (!host) return <NoteInput {...props} />;
  return createPortal(<NoteInput {...props} touch />, host);
};

const NoteInput: React.FC<NodeNoteEditorProps & { touch?: boolean }> = ({
  nodeId,
  note,
  isRoot,
  onNoteChange,
  onEndEditNote,
  touch,
}) => {
  const t = useMindMapTranslate();
  const [editNoteValue, setEditNoteValue] = useState(note || '');
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const noteCanceledRef = useRef(false);
  const noteIme = useImeCompositionGuard();
  const noteSavingRef = useRef(false);

  useLayoutEffect(() => {
    const input = noteRef.current;
    if (!input) return;
    noteCanceledRef.current = false;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
    if (!touch) resizeNoteFallback(input);
    input.scrollTop = input.scrollHeight;
  }, [touch]);

  const commitNote = useCallback(() => {
    if (noteCanceledRef.current || !noteRef.current) return;
    const trimmed = noteRef.current.value.trim();
    if (trimmed !== (note || '')) onNoteChange?.(trimmed || undefined);
  }, [note, onNoteChange]);

  useCanvasInlineEditor(nodeId, 'note', noteRef, noteCanceledRef,
    () => { if (!noteSavingRef.current) commitNote(); }, setEditNoteValue);

  const handleNoteSave = useCallback(() => {
    if (noteCanceledRef.current || noteSavingRef.current) return;
    noteSavingRef.current = true;
    commitNote();
    onEndEditNote?.();
    requestAnimationFrame(() => { noteSavingRef.current = false; });
  }, [commitNote, onEndEditNote]);

  const handleNoteKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (noteIme.isComposingKeyEvent(e)) return;

    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      handleNoteSave();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      noteCanceledRef.current = true;
      setEditNoteValue(note || '');
      onEndEditNote?.();
      requestAnimationFrame(() => { noteCanceledRef.current = false; });
      return;
    }
    if (e.key === 'Backspace' && editNoteValue === '') {
      e.preventDefault();
      onNoteChange?.(undefined);
      onEndEditNote?.();
      return;
    }
  }, [noteIme, editNoteValue, handleNoteSave, note, onNoteChange, onEndEditNote]);

  const label = t(note ? 'contextMenu.editNote' : 'contextMenu.addNote');
  const input = (
    <textarea
      ref={noteRef}
      value={editNoteValue}
      aria-label={label}
      style={touch ? undefined : { fieldSizing: 'content' }}
      onChange={(e) => {
        noteCanceledRef.current = false;
        setEditNoteValue(e.target.value);
        if (!touch) resizeNoteFallback(e.currentTarget);
      }}
      onBlur={handleNoteSave}
      onCompositionStart={noteIme.onCompositionStart}
      onCompositionEnd={noteIme.onCompositionEnd}
      onKeyDown={handleNoteKeyDown}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      placeholder={t('contextMenu.addNote')}
      className={touch ? 'mm-note-input nopan nodrag nowheel' : cn(
        'text-xs px-1 mt-0.5 leading-tight resize-none',
        'nopan nodrag',
        'bg-[var(--mm-bg-elevated)] shadow-[var(--mm-shadow-sm)] rounded-sm',
        'border-none outline-none ring-0 focus:ring-0',
        'text-[var(--mm-text)] placeholder:text-[var(--mm-text-muted)]',
        'min-w-[80px] min-h-[1.5em] w-full',
        isRoot ? 'text-center' : 'text-left',
      )}
      rows={touch ? 4 : 1}
    />
  );
  if (!touch) return input;

  return (
    <div
      className="mm-mobile-node-toolbar mm-title-toolbar mm-note-editor nopan nodrag nowheel"
      role="group"
      aria-label={label}
      onPointerDown={(event) => {
        if (event.target !== noteRef.current) event.preventDefault();
        event.stopPropagation();
      }}
      onMouseDown={(event) => {
        if (event.target !== noteRef.current) event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div className="mm-note-heading">
        <span>{label}</span>
        <DsButton variant="ghost" onClick={handleNoteSave}>
          {t('touchEdit.done', { defaultValue: '完成' })}
        </DsButton>
      </div>
      {containsLatex(editNoteValue) && <InlineLatex className="mm-note-preview" text={editNoteValue} />}
      {input}
    </div>
  );
};

const NodeImageLightbox: React.FC<{ image: MindMapImage; onClose: () => void }> = ({
  image,
  onClose,
}) => {
  const t = useMindMapTranslate();
  useEffect(() => {
    const handleLightboxKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleLightboxKeyDown, true);
    return () => window.removeEventListener('keydown', handleLightboxKeyDown, true);
  }, [onClose]);

  if (typeof document === 'undefined') return null;

  const fallbackAlt = image.name || t('node.imageAlt', { defaultValue: '节点图片' });

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={fallbackAlt}
      data-testid="mm-image-lightbox"
      className="mindmap-container fixed inset-0 z-modal flex flex-col items-center justify-center bg-[hsl(var(--shadow-base)/0.72)] p-6"
      style={{ background: 'hsl(var(--shadow-base) / 0.72)' }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={onClose}
    >
      <DsButton
        type="button"
        variant="ghost"
        size="icon"
        iconOnly
        data-testid="mm-image-lightbox-close"
        aria-label={t('actions.close', { defaultValue: '关闭' })}
        className="fixed top-4 right-4 rounded-full bg-[var(--mm-bg-elevated)] text-[var(--mm-text)] border border-[var(--mm-border)] shadow-[0_4px_16px_hsl(var(--shadow-base)/0.28)] hover:bg-[var(--mm-bg-hover)] transition-colors motion-reduce:transition-none"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X size={18} weight="bold" aria-hidden="true" />
      </DsButton>
      <div
        className="relative flex flex-col items-center max-w-[92vw] max-h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <img
          src={image.src}
          alt={fallbackAlt}
          draggable={false}
          className="max-w-[90vw] max-h-[82vh] object-contain rounded-lg shadow-[0_12px_36px_hsl(var(--shadow-base)/0.38)]"
        />
        {image.name && (
          <div className="mt-2 px-3 py-1 rounded-full bg-[var(--mm-bg-elevated)] text-xs text-[var(--mm-text)] border border-[var(--mm-border)] max-w-[80vw] truncate">
            {image.name}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};

const NodeContentComponent: React.FC<NodeContentProps> = ({
  nodeId,
  text,
  note,
  refs,
  images,
  icon,
  isRoot = false,
  isCompleted = false,
  isEditing = false,
  isEditingNote = false,
  blankedRanges,
  revealedIndices,
  reciteMode = false,
  isBold = false,
  readonly = false,
  isFarZoom: isFarZoomProp,
  decorations,
  excerpt,
  isSelected = false,
  onRemoveAnchor,
  onRemoveExcerptSlot,
  onCardNoteChange,
  onToggleExpandedCard,
  onToggleFlashcard,
  showCheckbox = false,
  onToggleCompleted,
  onEmptyCommit,
  onTextChange,
  onCommitLiveText,
  onNoteChange,
  onStartEdit,
  onEndEdit,
  onEndEditNote,
  onCommitAndCreateSibling,
  onCommitAndCreateChild,
  onCommitAndEditNote,
  onRevealBlank,
  onBlanksPresented,
  onAddBlank,
  onRemoveBlank,
  onToggleBold,
  onRemoveRef,
  onClickRef,
  className,
}) => {
  const t = useMindMapTranslate();
  const storeApi = useMindMapStoreApi();
  const isFarZoom = useMindMapFarZoom(isFarZoomProp);
  const effectiveFarLod = isFarZoom && !isEditing && !isEditingNote;

  const refsRef = useRef(refs);
  refsRef.current = refs;
  const isCompletedRef = useRef(isCompleted);
  isCompletedRef.current = isCompleted;

  const canStoreMutate = Boolean(nodeId && !readonly);

  const defaultStartEdit = useCallback(() => {
    if (!nodeId || readonly) return;
    const state = storeApi.getState();
    if (state.editingNodeId === nodeId) return;
    state.setSelection([nodeId]);
    state.setFocusedNodeId(nodeId);
    state.setEditingNodeId(nodeId);
  }, [nodeId, readonly, storeApi]);

  const defaultEndEdit = useCallback(() => {
    if (!nodeId) return;
    const state = storeApi.getState();
    if (state.editingNodeId === nodeId) {
      state.setEditingNodeId(null);
    }
  }, [nodeId, storeApi]);

  const defaultEmptyCommit = useCallback(() => {
    if (!nodeId || readonly || isRoot) return;
    const state = storeApi.getState();
    if (state.editingNodeId !== nodeId) return;
    state.setEditingNodeId(null);
    state.cancelNewNode(nodeId);
  }, [isRoot, nodeId, readonly, storeApi]);

  const defaultTextChange = useCallback(
    (nextText: string) => {
      if (!nodeId || readonly) return;
      storeApi.getState().updateNode(nodeId, { text: nextText });
    },
    [nodeId, readonly, storeApi],
  );

  const defaultCommitLiveText = useCallback(
    (nextText: string) => {
      if (!nodeId || readonly) return;
      storeApi
        .getState()
        .updateNode(nodeId, { text: nextText }, { preserveBlankedRanges: true, skipHistory: true });
    },
    [nodeId, readonly, storeApi],
  );

  const defaultOutdent = useCallback(() => {
    if (!nodeId || readonly || isRoot) return;
    const state = storeApi.getState();
    if (!canOutdentOutlineNode(state.document.root, nodeId, state.viewRootId)) return;
    state.outdentNode(nodeId);
    state.setSelection([nodeId]);
    state.setFocusedNodeId(nodeId);
  }, [isRoot, nodeId, readonly, storeApi]);

  const defaultCommitAndCreateChild = useCallback(() => {
    if (!nodeId || readonly) return;
    const state = storeApi.getState();
    const newId = state.addNode(nodeId);
    if (!newId) return;
    state.setSelection([newId]);
    state.setFocusedNodeId(newId);
    state.setEditingNodeId(newId);
  }, [nodeId, readonly, storeApi]);

  const defaultCommitAndCreateSibling = useCallback(() => {
    if (!nodeId || readonly) return;
    const state = storeApi.getState();
    const root = state.document.root;
    if (isRoot || root.id === nodeId || state.viewRootId === nodeId) {
      defaultCommitAndCreateChild();
      return;
    }
    const parent = findParentNode(root, nodeId);
    if (!parent) return;
    const idx = parent.children.findIndex((c) => c.id === nodeId);
    const newId = state.addNode(parent.id, idx + 1);
    if (!newId) return;
    state.setSelection([newId]);
    state.setFocusedNodeId(newId);
    state.setEditingNodeId(newId);
  }, [defaultCommitAndCreateChild, isRoot, nodeId, readonly, storeApi]);

  const defaultCommitAndEditNote = useCallback(() => {
    if (!nodeId || readonly) return;
    const state = storeApi.getState();
    state.setEditingNodeId(null);
    state.setEditingNoteNodeId(nodeId);
  }, [nodeId, readonly, storeApi]);

  const defaultNoteChange = useCallback(
    (nextNote: string | undefined) => {
      if (!nodeId || readonly) return;
      storeApi.getState().updateNode(nodeId, { note: nextNote });
    },
    [nodeId, readonly, storeApi],
  );

  const defaultEndEditNote = useCallback(() => {
    if (readonly) return;
    storeApi.getState().setEditingNoteNodeId(null);
  }, [readonly, storeApi]);

  const defaultToggleCompleted = useCallback(() => {
    if (!nodeId || readonly) return;
    const state = storeApi.getState();
    const current = findNodeById(state.document.root, nodeId)?.completed ?? isCompletedRef.current;
    state.updateNode(nodeId, { completed: !current });
  }, [nodeId, readonly, storeApi]);

  const defaultRevealBlank = useCallback(
    (rangeIndex: number) => {
      if (!nodeId) return;
      storeApi.getState().revealBlank(nodeId, rangeIndex);
    },
    [nodeId, storeApi],
  );

  const defaultBlanksPresented = useCallback(
    (rangeIndices: number[]) => {
      if (!nodeId || readonly) return;
      storeApi.getState().markBlanksPresented(nodeId, rangeIndices);
    },
    [nodeId, readonly, storeApi],
  );

  const defaultAddBlank = useCallback(
    (range: BlankRange) => {
      if (!nodeId || readonly) return;
      storeApi.getState().addBlankRange(nodeId, range);
    },
    [nodeId, readonly, storeApi],
  );

  const defaultRemoveBlank = useCallback(
    (rangeIndex: number) => {
      if (!nodeId || readonly) return;
      storeApi.getState().removeBlankRange(nodeId, rangeIndex);
    },
    [nodeId, readonly, storeApi],
  );

  const defaultToggleBold = useCallback(() => {
    if (!nodeId || readonly) return;
    const state = storeApi.getState();
    const curStyle = findNodeById(state.document.root, nodeId)?.style;
    state.updateNode(nodeId, {
      style: {
        ...curStyle,
        fontWeight: curStyle?.fontWeight === 'bold' ? undefined : 'bold',
      },
    });
  }, [nodeId, readonly, storeApi]);

  const defaultRemoveAnchor = useCallback(
    (anchorUri: string) => {
      if (!nodeId || readonly) return;
      storeApi.getState().removeNodeAnchor(nodeId, anchorUri);
    },
    [nodeId, readonly, storeApi],
  );

  const defaultRemoveExcerptSlot = useCallback(
    (slotId: string) => {
      if (!nodeId || readonly) return;
      storeApi.getState().removeNodeExcerptSlot(nodeId, slotId);
    },
    [nodeId, readonly, storeApi],
  );

  const defaultCardNoteChange = useCallback(
    (cardNote: string | undefined) => {
      if (!nodeId || readonly) return;
      storeApi.getState().setNodeCardNote(nodeId, cardNote);
    },
    [nodeId, readonly, storeApi],
  );

  const defaultToggleExpandedCard = useCallback(() => {
    if (!nodeId || readonly) return;
    storeApi.getState().toggleNodeExpandedCard(nodeId);
  }, [nodeId, readonly, storeApi]);

  const defaultToggleFlashcard = useCallback(() => {
    if (!nodeId || readonly) return;
    storeApi.getState().toggleNodeFlashcard(nodeId);
  }, [nodeId, readonly, storeApi]);

  const defaultRemoveRef = useCallback(
    (sourceId: string) => {
      if (!nodeId || readonly) return;
      storeApi.getState().removeNodeRef(nodeId, sourceId);
    },
    [nodeId, readonly, storeApi],
  );

  const defaultClickRef = useCallback(
    (sourceId: string) => {
      if (readonly) return;
      const ref = refsRef.current?.find((r) => r.sourceId === sourceId);
      void openNodeRef(sourceId, { type: ref?.type, name: ref?.name });
    },
    [readonly],
  );

  const resolvedStartEdit = onStartEdit ?? (!reciteMode && canStoreMutate ? defaultStartEdit : undefined);
  const resolvedEndEdit = onEndEdit ?? (nodeId ? defaultEndEdit : undefined);
  const resolvedEmptyCommit =
    onEmptyCommit ?? (!isRoot && canStoreMutate ? defaultEmptyCommit : undefined);
  const resolvedTextChange = onTextChange ?? (canStoreMutate ? defaultTextChange : undefined);
  const resolvedCommitLiveText =
    onCommitLiveText ?? (canStoreMutate ? defaultCommitLiveText : undefined);
  const resolvedCommitSibling =
    onCommitAndCreateSibling ?? (!reciteMode && canStoreMutate ? defaultCommitAndCreateSibling : undefined);
  const resolvedCommitChild =
    onCommitAndCreateChild ?? (!reciteMode && canStoreMutate ? defaultCommitAndCreateChild : undefined);
  const resolvedCommitEditNote =
    onCommitAndEditNote ?? (!reciteMode && canStoreMutate ? defaultCommitAndEditNote : undefined);
  const resolvedNoteChange = onNoteChange ?? (canStoreMutate ? defaultNoteChange : undefined);
  const resolvedEndEditNote = onEndEditNote ?? (canStoreMutate ? defaultEndEditNote : undefined);
  const resolvedToggleCompleted =
    onToggleCompleted ?? (canStoreMutate ? defaultToggleCompleted : undefined);
  const resolvedRevealBlank = onRevealBlank ?? (nodeId ? defaultRevealBlank : undefined);
  const resolvedBlanksPresented =
    onBlanksPresented ?? (canStoreMutate ? defaultBlanksPresented : undefined);
  const resolvedAddBlank = onAddBlank ?? (canStoreMutate ? defaultAddBlank : undefined);
  const resolvedRemoveBlank = onRemoveBlank ?? (canStoreMutate ? defaultRemoveBlank : undefined);
  const resolvedToggleBold = onToggleBold ?? (canStoreMutate ? defaultToggleBold : undefined);
  const resolvedRemoveAnchor = onRemoveAnchor ?? (canStoreMutate ? defaultRemoveAnchor : undefined);
  const resolvedRemoveExcerptSlot =
    onRemoveExcerptSlot ?? (canStoreMutate ? defaultRemoveExcerptSlot : undefined);
  const resolvedCardNoteChange =
    onCardNoteChange ?? (canStoreMutate ? defaultCardNoteChange : undefined);
  const resolvedToggleExpandedCard =
    onToggleExpandedCard ?? (canStoreMutate ? defaultToggleExpandedCard : undefined);
  const resolvedToggleFlashcard =
    onToggleFlashcard ?? (canStoreMutate ? defaultToggleFlashcard : undefined);
  const resolvedRemoveRef = onRemoveRef ?? (canStoreMutate ? defaultRemoveRef : undefined);
  const resolvedClickRef = onClickRef ?? (!readonly && nodeId ? defaultClickRef : undefined);

  const [previewImage, setPreviewImage] = useState<MindMapImage | null>(null);
  const [blankResetNonce, setBlankResetNonce] = useState(0);
  const dismissBlankPopupRef = useRef<() => void>(() => {});
  dismissBlankPopupRef.current = () => {
    if (
      typeof document !== 'undefined' &&
      document.querySelector('[role="toolbar"].mindmap-container')
    ) {
      setBlankResetNonce((nonce) => nonce + 1);
    }
  };

  useEffect(() => {
    if (!reciteMode) return;
    return () => {
      releaseActiveSelectionBubble(dismissBlankPopupRef.current);
    };
  }, [reciteMode]);

  const handleBlankedHostMouseDownCapture = useCallback(() => {
    if (!reciteMode) return;
    claimActiveSelectionBubble(dismissBlankPopupRef.current);
  }, [reciteMode]);

  const handleRevealBlank = useCallback(
    (rangeIndex: number) => {
      if (typeof window !== 'undefined') {
        window.getSelection?.()?.removeAllRanges();
      }
      dismissActiveSelectionBubble();
      resolvedRevealBlank?.(rangeIndex);
    },
    [resolvedRevealBlank],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if (isEditing || reciteMode) return;
      e.stopPropagation();
      resolvedStartEdit?.();
    },
    [isEditing, resolvedStartEdit, reciteMode],
  );

  const handleClosePreview = useCallback(() => setPreviewImage(null), []);

  const unnamedLabel = !text || isEditing ? t('node.unnamed') : '';
  const displayText = text || unnamedLabel;
  const hasLatex = useMemo(() => containsLatex(text), [text]);
  const noteHasLatex = useMemo(() => (note ? containsLatex(note) : false), [note]);
  const hasBlanks = (blankedRanges?.length ?? 0) > 0;
  const usePlainText = !reciteMode && !hasBlanks && !hasLatex;
  const displayWithBlanks = reciteMode || !!resolvedAddBlank;
  const useBlankedDisplay = !usePlainText && displayWithBlanks && (hasBlanks || !hasLatex);
  const titleTextClassName = cn(
    'mm-node-text inline-block whitespace-pre-wrap break-words px-1 min-h-[1.2em] rounded-sm',
    !text && '[color:color-mix(in_srgb,currentColor_68%,transparent)]',
    isCompleted && 'line-through [color:color-mix(in_srgb,currentColor_68%,transparent)]',
  );

  const noteClassName = !isEditingNote && note
    ? cn(
        'text-xs [color:color-mix(in_srgb,currentColor_68%,transparent)] px-1 mt-0.5 whitespace-pre-wrap leading-tight',
        getMindMapPreferences().descriptionPreview === 'first-line' ? 'mm-note-first-line' : 'text-balance',
        isRoot ? 'text-center' : 'text-left',
        isCompleted && 'line-through opacity-70',
      )
    : undefined;

  return (
    <div
      className={cn(
        'relative flex w-full min-w-0 max-w-[600px] flex-col',
        className,
      )}
      onDoubleClick={handleDoubleClick}
    >
      {images && images.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-1 justify-start" data-testid="mm-node-images">
          {images.map((image, index) => {
            const fallbackAlt =
              image.name || t('node.imageAlt', { defaultValue: '节点图片' });
            return (
              <DsButton
                key={image.src ? `${image.src}-${index}` : index}
                type="button"
                variant="ghost"
                className="nodrag nopan !p-0 inline-flex rounded overflow-hidden cursor-zoom-in border border-[var(--mm-border)]"
                aria-label={t('node.previewImage', {
                  name: fallbackAlt,
                  defaultValue: '预览图片',
                })}
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setPreviewImage(image);
                }}
              >
                <img
                  src={image.src}
                  alt={fallbackAlt}
                  title={image.name}
                  loading="lazy"
                  draggable={false}
                  className="block object-contain select-none"
                  style={{
                    maxWidth: 160,
                    maxHeight: 90,
                    ...(image.width && image.height
                      ? { aspectRatio: `${image.width} / ${image.height}` }
                      : {}),
                  }}
                />
              </DsButton>
            );
          })}
        </div>
      )}
      <div className="relative flex items-center gap-1">
        {showCheckbox && !isEditing && (
          <CompletedCheckbox
            completed={isCompleted}
            disabled={reciteMode || !resolvedToggleCompleted}
            onToggle={resolvedToggleCompleted}
          />
        )}
        {decorations?.priority != null && !isEditing && (
          <PriorityBadge priority={decorations.priority} />
        )}
        {decorations?.progress != null && !isEditing && (
          <ProgressRing progress={decorations.progress} />
        )}
        {icon && <span className="flex-shrink-0 text-base leading-none select-none">{icon}</span>}
        <div
          className="relative min-w-0 flex-1 text-center"
          onMouseDownCapture={useBlankedDisplay && reciteMode ? handleBlankedHostMouseDownCapture : undefined}
        >
          {isEditing ? (
            <NodeTitleEditor
              nodeId={nodeId}
              isRoot={isRoot}
              onOutdent={!reciteMode && canStoreMutate ? defaultOutdent : undefined}
              text={text}
              unnamedLabel={unnamedLabel}
              reciteMode={reciteMode}
              isBold={isBold}
              blankedRanges={blankedRanges}
              onEmptyCommit={resolvedEmptyCommit}
              onTextChange={resolvedTextChange}
              onCommitLiveText={resolvedCommitLiveText}
              onEndEdit={resolvedEndEdit}
              onCommitAndCreateSibling={resolvedCommitSibling}
              onCommitAndCreateChild={resolvedCommitChild}
              onCommitAndEditNote={resolvedCommitEditNote}
              onAddBlank={resolvedAddBlank}
              onRemoveBlank={resolvedRemoveBlank}
              onToggleBold={resolvedToggleBold}
            />
          ) : usePlainText ? (
            <span
              className={titleTextClassName}
              style={TITLE_TEXT_STATIC_STYLE}
            >
              {displayText}
            </span>
          ) : useBlankedDisplay ? (
            <BlankedText
              key={blankResetNonce}
              text={displayText}
              blankedRanges={blankedRanges}
              revealedIndices={revealedIndices}
              reciteMode={reciteMode}
              allowSelectionActions={false}
              isBold={isBold}
              isFarZoom={isFarZoom}
              onRevealBlank={resolvedRevealBlank ? handleRevealBlank : undefined}
              onBlanksPresented={resolvedBlanksPresented}
              onAddBlank={text.length > 0 ? resolvedAddBlank : undefined}
              onRemoveBlank={resolvedRemoveBlank}
              onToggleBold={resolvedToggleBold}
              className={titleTextClassName}
            />
          ) : (
            <InlineLatex
              text={displayText}
              className={cn(titleTextClassName, 'select-none')}
            />
          )}
        </div>
        {decorations?.href && !isEditing && <NodeLinkButton href={decorations.href} />}
      </div>

      {isEditingNote ? (
        <NodeNoteEditor
          nodeId={nodeId}
          note={note}
          isRoot={isRoot}
          onNoteChange={resolvedNoteChange}
          onEndEditNote={resolvedEndEditNote}
        />
      ) : note ? (
        noteHasLatex ? (
          <InlineLatex text={note} className={noteClassName} />
        ) : (
          <span className={noteClassName}>{note}</span>
        )
      ) : null}

      {!effectiveFarLod && excerpt && !isEditing && (
        <NodeSourcePills
          anchors={excerpt.anchors}
          excerptQuote={excerpt.excerptQuote}
          excerpts={excerpt.excerpts}
          cardNote={excerpt.cardNote}
          isExpandedCard={excerpt.isExpandedCard}
          isFlashcard={excerpt.isFlashcard}
          readonly={reciteMode || readonly || !resolvedRemoveAnchor}
          selected={isSelected}
          onRemoveAnchor={resolvedRemoveAnchor}
          onRemoveExcerptSlot={resolvedRemoveExcerptSlot}
          onCardNoteChange={resolvedCardNoteChange}
          onToggleExpandedCard={resolvedToggleExpandedCard}
          onToggleFlashcard={resolvedToggleFlashcard}
          className={isRoot ? 'items-center' : 'items-start'}
        />
      )}

      {!effectiveFarLod && refs && refs.length > 0 && (
        <NodeRefList
          refs={refs}
          onRemove={resolvedRemoveRef}
          onClick={resolvedClickRef}
          readonly={reciteMode || readonly}
        />
      )}

      {previewImage && (
        <NodeImageLightbox image={previewImage} onClose={handleClosePreview} />
      )}
    </div>
  );
};

export const NodeContent = React.memo(NodeContentComponent);
NodeContent.displayName = 'NodeContent';
