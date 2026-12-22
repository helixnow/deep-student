/**
 * 移动端工具条 → CrepeEditorApi 命令桥。
 * 写操作复用共享命令注册表；菜单展示仍通过编辑器 view 打开。
 */

import i18next from 'i18next';
import { touchBlockAction, touchBlockState } from '@/components/crepe/plugins/blockSelection';
import { BlockRangeSelection } from '@/components/crepe/plugins/blockSelection/range';
import { CREPE_BLOCK_GESTURE } from '@/components/crepe/plugins/blockSelection/events';
import { editorViewCtx } from '@milkdown/kit/core';
import { closeHistory, undo } from '@milkdown/prose/history';
import { Fragment } from '@milkdown/prose/model';
import { NodeSelection, TextSelection } from '@milkdown/prose/state';
import {
  addColumnAfter,
  addRowAfter,
  isInTable,
} from '@milkdown/prose/tables';
import { deleteGfmColumns, deleteGfmRows } from '@/components/crepe/plugins/tableEnhancements/commands';
import type { EditorView } from '@milkdown/prose/view';

import type { CrepeEditorApi } from '@/components/crepe';
import { openCrepeBlockCommandMenu } from '@/components/crepe/blockCommandMenu';
import type { CrepeBlockTurnInto } from '@/components/crepe/blockMenuCommands';
import { resolveMenuBlockSelection } from '@/components/crepe/blockTarget';
import {
  executeCrepeCommand,
  canExecuteCrepeCommand,
  canEditCrepeView,
  type CrepeCommandId,
  type CrepeCommandRequest,
} from '@/components/crepe/commandRegistry';
import {
  createImageUploader,
  validateImageFile,
  pickImageWithTauriDialog,
} from '@/components/crepe/features/imageUpload';
import {
  isSelectionClozed,
  isSelectionHighlighted,
  toggleClozeSelection,
  toggleHighlightSelection,
} from '@/components/crepe/plugins/highlight';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { generateCardsFromNote } from './generateCardsFromNote';
import type {
  MobileEditorToolbarCommands,
  MobileEditorToolbarSelectionActions,
  TableUndo,
} from './components/MobileEditorToolbar';

type ViewAction = (view: EditorView) => void;

function withEditorView(editor: CrepeEditorApi | null | undefined, action: ViewAction): void {
  const crepe = editor?.getCrepe?.();
  if (!crepe?.editor) return;
  try {
    crepe.editor.action((ctx) => {
      let view: EditorView | null = null;
      try {
        view = ctx.get('editorView' as never) as EditorView;
      } catch {
        try {
          view = ctx.get(editorViewCtx) as EditorView;
        } catch {
          view = null;
        }
      }
      // isDestroyed：销毁中的 view 上 dispatch 会抛错（快速切换笔记时可复现）
      if (view && !view.isDestroyed) action(view);
    });
  } catch {
    // 编辑器未就绪 / 已销毁
  }
}

export function runEditorCommand(
  editor: CrepeEditorApi | null | undefined,
  id: CrepeCommandId,
  request?: CrepeCommandRequest,
): void {
  if (editor?.executeCommand) {
    void editor.executeCommand(id, request).catch((error) =>
      showGlobalNotification('error', getErrorMessage(error)),
    );
    return;
  }
  withEditorView(editor, (view) => {
    void executeCrepeCommand(view, id, request).catch((error) =>
      showGlobalNotification('error', getErrorMessage(error)),
    );
  });
}

/** 列表缩进经统一 canExecute/schema 门禁。 */
export function indentEditor(editor: CrepeEditorApi | null | undefined): void {
  runEditorCommand(editor, 'indent');
}

/** 列表反缩进经统一 canExecute/schema 门禁。 */
export function outdentEditor(editor: CrepeEditorApi | null | undefined): void {
  runEditorCommand(editor, 'outdent');
}

export function undoEditor(editor: CrepeEditorApi | null | undefined): void {
  runEditorCommand(editor, 'undo');
}

export function redoEditor(editor: CrepeEditorApi | null | undefined): void {
  runEditorCommand(editor, 'redo');
}

/** Opening/cancelling is UI-only: no document transaction or undo entry. */
export function openSlashMenu(editor: CrepeEditorApi | null | undefined): void {
  withEditorView(editor, (view) => {
    openCrepeBlockCommandMenu(view);
  });
}

function turnCurrentBlockInto(editor: CrepeEditorApi | null | undefined, kind: CrepeBlockTurnInto): void {
  runEditorCommand(editor, kind, { toggle: true });
}

function canInsertWikilink(view: EditorView): boolean {
  if (!canEditCrepeView(view) || view.composing) return false;
  const { selection, doc } = view.state;
  if (!(selection instanceof TextSelection) || !selection.$from.sameParent(selection.$to)
      || selection.$from.parent.type.spec.code) return false;
  // 换行和图片等行内节点不能表示为双链标题，保留原选区。
  return !/[\r\n]/.test(doc.textBetween(selection.from, selection.to, '\n', '\n'));
}

/** 在原文两侧插入括号，保留选区中的行内格式并将光标放到闭合括号之前。 */
export function insertWikilinkBracketPair(editor: CrepeEditorApi | null | undefined): boolean {
  let applied = false;
  withEditorView(editor, (view) => {
    if (!canInsertWikilink(view)) return;
    const { state } = view;
    const { from, to } = state.selection;
    const tr = state.tr.insertText(']]', to, to).insertText('[[', from, from);
    tr.setSelection(TextSelection.create(tr.doc, to + 2));
    view.dispatch(tr.scrollIntoView());
    view.focus();
    applied = true;
  });
  return applied;
}

/** 收起软键盘：主动释放编辑器与当前焦点元素。 */
export function dismissEditorKeyboard(editor: CrepeEditorApi | null | undefined): void {
  withEditorView(editor, (view) => {
    if (view.dom instanceof HTMLElement) {
      view.dom.blur();
    }
  });
  if (typeof document !== 'undefined') {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      active.blur();
    }
  }
}

function resolveBlockMove(view: EditorView, direction: -1 | 1) {
  if (!canEditCrepeView(view) || view.composing) return null;
  const target = resolveMenuBlockSelection(view);
  if (!target) return null;
  const { doc } = view.state;
  const parent = target.parentPos < 0 ? doc : doc.nodeAt(target.parentPos);
  if (!parent) return null;

  let replaceFrom = target.pos;
  let replaceTo = target.to;
  let newBlockStart = target.pos;
  let replacement: Fragment;

  if (direction === -1) {
    if (target.fromIndex <= 0) return null;
    const prevNode = parent.child(target.fromIndex - 1);
    replaceFrom = target.pos - prevNode.nodeSize;
    replaceTo = target.to;
    newBlockStart = replaceFrom;
    replacement = Fragment.from([...target.nodes, prevNode]);
  } else {
    if (target.toIndex >= parent.childCount) return null;
    const nextNode = parent.child(target.toIndex);
    replaceFrom = target.pos;
    replaceTo = target.to + nextNode.nodeSize;
    newBlockStart = target.pos + nextNode.nodeSize;
    replacement = Fragment.from([nextNode, ...target.nodes]);
  }

  // 判断按钮可用性只需检查同级替换，避免每次移动光标都构造两次事务并遍历整篇笔记。
  if (!parent.canReplace(target.fromIndex + Math.min(direction, 0),
    target.toIndex + Math.max(direction, 0), replacement)) return null;
  return { target, replaceFrom, replaceTo, replacement, newBlockStart };
}

function prepareMoveBlockTransaction(view: EditorView, direction: -1 | 1) {
  const move = resolveBlockMove(view, direction);
  if (!move) return null;
  const { target, replaceFrom, replaceTo, replacement, newBlockStart } = move;
  const { selection } = view.state;
  try {
    const tr = closeHistory(view.state.tr).replaceWith(replaceFrom, replaceTo, replacement)
      .setMeta(CREPE_BLOCK_GESTURE, true);
    const blockSpan = Math.max(1, target.to - target.pos);
    if (selection instanceof BlockRangeSelection) {
      tr.setSelection(BlockRangeSelection.create(tr.doc, newBlockStart, newBlockStart + blockSpan,
        newBlockStart + selection.caret - target.pos, selection.backward));
    } else if (selection instanceof NodeSelection) {
      tr.setSelection(NodeSelection.create(tr.doc, newBlockStart));
    } else {
      const relAnchor = Math.max(1, Math.min(blockSpan - 1, selection.anchor - target.pos));
      const relHead = Math.max(1, Math.min(blockSpan - 1, selection.head - target.pos));
      const maxPos = tr.doc.content.size;
      tr.setSelection(
        TextSelection.create(
          tr.doc,
          Math.min(maxPos, newBlockStart + relAnchor),
          Math.min(maxPos, newBlockStart + relHead),
        ),
      );
    }
    tr.doc.check();
    return tr;
  } catch {
    return null;
  }
}

export function canMoveBlockInView(view: EditorView, direction: -1 | 1): boolean {
  return Boolean(resolveBlockMove(view, direction));
}

export function moveEditorBlock(
  editor: CrepeEditorApi | null | undefined,
  direction: -1 | 1,
): boolean {
  let moved = false;
  withEditorView(editor, (view) => {
    const tr = prepareMoveBlockTransaction(view, direction);
    if (!tr) return;
    view.dispatch(tr.scrollIntoView());
    view.focus();
    moved = true;
  });
  return moved;
}

async function uploadAndInsertPickedFile(
  editor: CrepeEditorApi,
  file: File | null,
  noteId: string | undefined,
  selection: ReturnType<NonNullable<CrepeEditorApi['captureSelection']>> | null,
  instance: ReturnType<CrepeEditorApi['getCrepe']>,
): Promise<void> {
  if (!file) return;
  try {
    await validateImageFile(file);
  } catch {
    showGlobalNotification(
      'error',
      i18next.t('notes:editor.image_upload.invalid_image', {
        defaultValue: '无法读取该图片，文件可能已损坏或格式不受支持',
      }),
    );
    return;
  }
  const url = await createImageUploader(noteId)(file);
  if (!url) return;
  if (editor.getCrepe() !== instance || !instance || editor.isReadonly()) return;
  editor.restoreSelection?.(selection);
  editor.insertImage(url, file.name);
  editor.focus();
}

/**
 * 通过隐藏的 `<input type="file" accept="image/*" capture="environment">` 直调后置相机拍照。
 */
export function pickCameraImageFromInput(): Promise<File | null> {
  if (typeof document === 'undefined') return Promise.resolve(null);
  return new Promise<File | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.setAttribute('capture', 'environment');
    input.style.display = 'none';
    document.body.appendChild(input);

    let settled = false;
    const finish = (file: File | null) => {
      if (settled) return;
      settled = true;
      input.removeEventListener('change', handleChange);
      input.removeEventListener('cancel', handleCancel);
      input.remove();
      resolve(file);
    };
    const handleChange = () => finish(input.files?.[0] ?? null);
    const handleCancel = () => finish(null);

    input.addEventListener('change', handleChange, { once: true });
    input.addEventListener('cancel', handleCancel, { once: true });
    input.click();
  });
}

export async function insertCameraImageFromDevice(
  editor: CrepeEditorApi | null | undefined,
  noteId: string | undefined,
): Promise<void> {
  if (!editor || editor.isReadonly?.()) return;
  const instance = editor.getCrepe();
  const selection = editor.captureSelection?.() ?? null;
  try {
    const file = await pickCameraImageFromInput();
    await uploadAndInsertPickedFile(editor, file, noteId, selection, instance);
  } catch (error) {
    console.error('[mobileEditorCommands] insertCameraImageFromDevice failed:', error);
    showGlobalNotification(
      'error',
      i18next.t('notes:editor.image_upload.save_failed', {
        error: getErrorMessage(error),
        defaultValue: '图片保存失败',
      }),
    );
  }
}

/**
 * P0-4 图片插入闭环：桌面 Tauri 选图 / WebUI 与浏览器 `<input type="file" accept="image/*">` →
 * notes_save_asset 上传 → 插入带 URL 的 image 节点。
 * - 用户取消选择：静默返回，不插入空节点；
 * - 上传失败：createImageUploader 内部已 toast，这里同样不插入。
 */
export async function insertImageFromDevice(
  editor: CrepeEditorApi | null | undefined,
  noteId: string | undefined,
): Promise<void> {
  if (!editor) return;
  if (editor.insertImageFromDevice) {
    editor.insertImageFromDevice();
    return;
  }
  if (editor.isReadonly()) return;
  const instance = editor.getCrepe();
  const selection = editor.captureSelection?.() ?? null;
  try {
    const file = await pickImageWithTauriDialog();
    await uploadAndInsertPickedFile(editor, file, noteId, selection, instance);
  } catch (error) {
    console.error('[mobileEditorCommands] insertImageFromDevice failed:', error);
    showGlobalNotification(
      'error',
      i18next.t('notes:editor.image_upload.save_failed', {
        error: getErrorMessage(error),
        defaultValue: '图片保存失败',
      }),
    );
  }
}

/**
 * 移动端制卡的 in-flight 守卫。
 *
 * 命令对象在宿主每次渲染时重建，闭包变量守不住双击；按编辑器实例记在模块级，
 * 防重入：触屏双击只发一个制卡任务。
 */
const cardsInFlightEditors = new WeakSet<object>();
/** 编辑器尚未就绪时也要防抖，此时没有可作键的实例 */
let cardsInFlightWithoutEditor = false;

function isGeneratingCards(editor: CrepeEditorApi | null | undefined): boolean {
  return editor ? cardsInFlightEditors.has(editor) : cardsInFlightWithoutEditor;
}

function setGeneratingCards(editor: CrepeEditorApi | null | undefined, running: boolean): void {
  if (!editor) {
    cardsInFlightWithoutEditor = running;
    return;
  }
  if (running) cardsInFlightEditors.add(editor);
  else cardsInFlightEditors.delete(editor);
}

/** 制卡入口：任务在途时忽略重复点击，完成/失败后恢复 */
export function generateCardsFromEditor(
  editor: CrepeEditorApi | null | undefined,
  noteTitle?: string,
): void {
  if (isGeneratingCards(editor)) return;
  setGeneratingCards(editor, true);
  void generateCardsFromNote({ editor, noteTitle }).finally(() => {
    setGeneratingCards(editor, false);
  });
}

/**
 * 宿主侧扩展（不依赖编辑器实例的命令）。
 */
export interface MobileEditorCommandExtras {
  openFind?: () => void;
  noteId?: string;
  noteTitle?: string;
  enableGenerateCards?: boolean;
  selectionActions?: MobileEditorToolbarSelectionActions;
}

/** Isolate deletion from nearby typing. An old notice must never undo a newer edit. */
function deleteTablePart(
  editor: CrepeEditorApi | null | undefined,
  command: typeof deleteGfmRows | typeof deleteGfmColumns,
): TableUndo | undefined {
  let action: TableUndo | undefined;
  withEditorView(editor, (view) => {
    if (!canEditCrepeView(view) || view.composing || !isInTable(view.state)) return;
    const before = view.state.doc;
    command(view.state, tr => view.dispatch(closeHistory(tr)));
    const after = view.state.doc;
    if (after === before) return;
    view.dispatch(closeHistory(view.state.tr));
    view.focus();
    const isCurrent = () => !view.isDestroyed && !view.composing && canEditCrepeView(view) &&
      view.state.doc === after && undo(view.state);
    action = {
      isCurrent,
      undo: () => {
        if (isCurrent() && undo(view.state, view.dispatch)) view.focus();
      },
    };
  });
  return action;
}

export function buildMobileEditorCommands(
  editor: CrepeEditorApi | null | undefined,
  extras?: MobileEditorCommandExtras,
): MobileEditorToolbarCommands {
  return {
    subscribeState: editor?.subscribeCommandState,
    blockSelection: () => {
      let result: ReturnType<typeof touchBlockState> = null;
      withEditorView(editor, view => { if (canEditCrepeView(view) && !isInTable(view.state)) result = touchBlockState(view); });
      return result;
    },
    selectBlocks: action => withEditorView(editor, view => {
      if (canEditCrepeView(view) && !isInTable(view.state)) touchBlockAction(view, action);
    }),
    hasSelection: () => {
      let nonEmpty = false;
      withEditorView(editor, (view) => {
        const { selection, doc } = view.state;
        if (selection.empty || selection instanceof NodeSelection || selection instanceof BlockRangeSelection) return;
        nonEmpty = doc.textBetween(selection.from, selection.to, ' ', '').trim().length > 0;
      });
      return nonEmpty;
    },
    isInTable: () => {
      let inside = false;
      withEditorView(editor, (view) => {
        inside = canEditCrepeView(view) && isInTable(view.state);
      });
      return inside;
    },
    isActionActive: (action) => {
      let active = false;
      withEditorView(editor, (view) => {
        if (action === 'highlight') active = isSelectionHighlighted(view.state);
        else if (action === 'cloze') active = isSelectionClozed(view.state);
      });
      return active;
    },
    canExecute: (action) => {
      if (action === 'select-blocks') {
        let available = false;
        withEditorView(editor, view => {
          available = canEditCrepeView(view) && !isInTable(view.state) && touchBlockState(view)?.count === 0;
        });
        return available;
      }
      const ids: Record<string, CrepeCommandId> = {
        bold: 'bold',
        italic: 'italic',
        strikethrough: 'strikethrough',
        code: 'inline-code',
        h1: 'heading-1',
        h2: 'heading-2',
        h3: 'heading-3',
        bullet: 'bullet-list',
        task: 'task-list',
        'insert-task': 'task-list',
        ordered: 'ordered-list',
        codeblock: 'code-block',
        'inline-math': 'inline-math',
        math: 'math',
        columns: 'insert-columns',
        cornell: 'insert-cornell',
        convertColumns: 'convert-columns',
        convertCornell: 'convert-cornell',
        convertCornellTemplate: 'convert-cornell-template',
        unwrapColumns: 'unwrap-columns',
      };
      if (action === 'generateCards' || action === 'find' || action === 'recall' || action === 'dismiss-keyboard') {
        return Boolean(editor);
      }
      if (
        action === 'slash' ||
        action === 'blockActions' ||
        action === 'wikilink' ||
        action === 'camera' ||
        action === 'highlight' ||
        action === 'cloze' ||
        action === 'create-qa' ||
        action === 'ask-ai' ||
        action === 'quote-to-chat' ||
        action === 'excerpt-to-mindmap'
      ) {
        let enabled = false;
        withEditorView(editor, (view) => {
          enabled =
            action === 'ask-ai' || action === 'quote-to-chat' || action === 'excerpt-to-mindmap'
              ? Boolean(view && !view.isDestroyed)
              : action === 'wikilink' ? canInsertWikilink(view) : canEditCrepeView(view);
        });
        return enabled;
      }
      if (action === 'move-block-up' || action === 'move-block-down') {
        let enabled = false;
        withEditorView(editor, (view) => {
          enabled = canMoveBlockInView(view, action === 'move-block-up' ? -1 : 1);
        });
        return enabled;
      }
      if (
        action === 'table-add-row' ||
        action === 'table-add-col' ||
        action === 'table-del-row' ||
        action === 'table-del-col'
      ) {
        let enabled = false;
        withEditorView(editor, (view) => {
          if (!canEditCrepeView(view) || view.composing || !isInTable(view.state)) return;
          if (action === 'table-add-row') enabled = addRowAfter(view.state);
          else if (action === 'table-add-col') enabled = addColumnAfter(view.state);
          else if (action === 'table-del-row') enabled = deleteGfmRows(view.state);
          else if (action === 'table-del-col') enabled = deleteGfmColumns(view.state);
        });
        return enabled;
      }
      const id = ids[action] ?? (action as CrepeCommandId);
      if (editor?.canExecuteCommand) return editor.canExecuteCommand(id, { toggle: true });
      let enabled = false;
      withEditorView(editor, (view) => {
        enabled = canExecuteCrepeCommand(view, id, { toggle: true });
      });
      return enabled;
    },
    toggleBold: () => editor?.toggleBold(),
    toggleItalic: () => editor?.toggleItalic(),
    toggleStrikethrough: () => editor?.toggleStrikethrough(),
    toggleInlineCode: () => runEditorCommand(editor, 'inline-code'),
    toggleHighlight: () => {
      withEditorView(editor, (view) => {
        if (!canEditCrepeView(view)) return;
        toggleHighlightSelection(view);
        view.focus();
      });
    },
    toggleCloze: () => {
      withEditorView(editor, (view) => {
        if (!canEditCrepeView(view)) return;
        toggleClozeSelection(view);
        view.focus();
      });
    },
    insertWikilink: () => {
      insertWikilinkBracketPair(editor);
    },
    insertHeading: (level) => turnCurrentBlockInto(editor, `heading-${level}`),
    toggleBulletList: () => turnCurrentBlockInto(editor, 'bullet-list'),
    toggleTaskList: () => turnCurrentBlockInto(editor, 'task-list'),
    indent: () => indentEditor(editor),
    outdent: () => outdentEditor(editor),
    moveBlockUp: () => {
      moveEditorBlock(editor, -1);
    },
    moveBlockDown: () => {
      moveEditorBlock(editor, 1);
    },
    insertImage: () => {
      void insertImageFromDevice(editor, extras?.noteId);
    },
    insertCameraImage: () => {
      void insertCameraImageFromDevice(editor, extras?.noteId);
    },
    openSlash: () => openSlashMenu(editor),
    undo: () => undoEditor(editor),
    redo: () => redoEditor(editor),
    dismissKeyboard: () => dismissEditorKeyboard(editor),
    toggleOrderedList: () => turnCurrentBlockInto(editor, 'ordered-list'),
    toggleBlockquote: () => turnCurrentBlockInto(editor, 'quote'),
    insertLink: () => editor?.insertLink(),
    insertCodeBlock: () => turnCurrentBlockInto(editor, 'code-block'),
    insertInlineMath: () => runEditorCommand(editor, 'inline-math'),
    insertMath: () => runEditorCommand(editor, 'math'),
    insertTable: () => editor?.insertTable(),
    addTableRow: () => {
      withEditorView(editor, (view) => {
        if (!canEditCrepeView(view)) return;
        if (addRowAfter(view.state, view.dispatch)) view.focus();
      });
    },
    addTableColumn: () => {
      withEditorView(editor, (view) => {
        if (!canEditCrepeView(view)) return;
        if (addColumnAfter(view.state, view.dispatch)) view.focus();
      });
    },
    deleteTableRow: () => deleteTablePart(editor, deleteGfmRows),
    deleteTableColumn: () => deleteTablePart(editor, deleteGfmColumns),
    // 触屏无 hover 块句柄：当前块操作菜单入口（Turn into / 复制 / 删除等）
    openBlockActions: () => {
      if (editor?.executeCommand && editor.openBlockMenuAtSelection) editor.openBlockMenuAtSelection();
      else withEditorView(editor, (view) => {
        openCrepeBlockCommandMenu(view, true);
      });
    },
    insertColumns: () => runEditorCommand(editor, 'insert-columns'),
    insertCornell: () => runEditorCommand(editor, 'insert-cornell'),
    convertColumns: () => runEditorCommand(editor, 'convert-columns'),
    convertCornell: () => runEditorCommand(editor, 'convert-cornell'),
    convertCornellTemplate: () => runEditorCommand(editor, 'convert-cornell-template'),
    unwrapColumns: () => runEditorCommand(editor, 'unwrap-columns'),
    ...(extras?.selectionActions ? { selectionActions: extras.selectionActions } : {}),
    ...(extras?.enableGenerateCards
      ? {
          generateCards: () => generateCardsFromEditor(editor, extras.noteTitle),
        }
      : {}),
    ...(extras?.openFind ? { openFind: extras.openFind } : {}),
  };
}
