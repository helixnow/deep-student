/**
 * wikilink NodeView：解析态样式 + 点击跳转/创建 + 触屏长按 420ms 原位预览
 * 只读模式下仍可点击；不可编辑（atom + contenteditable=false）。
 *
 * - 歧义标题（resolve.ambiguous）：着重样式 + 点击弹出锚定候选浮层（B13）
 * - 已解析链接：桌面悬停或触屏长按显示目标笔记内容预览卡片（支持一键固定为可拖拽对照小窗）
 */

import i18next from 'i18next';
import type { Node as ProseNode } from '@milkdown/prose/model';
import type { EditorView, NodeView } from '@milkdown/prose/view';
import { $view } from '@milkdown/kit/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

import { wikilinkSchema, WIKILINK_NODE_NAME } from './schema';
import { splitWikiLinkTarget } from './format';
import {
  closeWikilinkCandidatePickerFor,
  openWikilinkCandidatePicker,
} from './candidatePicker';
import {
  closeWikilinkCreateConfirm,
  closeWikilinkCreateConfirmFor,
  isWikilinkCreateConfirmOpenFor,
  openWikilinkCreateConfirm,
} from './createConfirm';
import {
  cancelWikilinkPreview,
  hideWikilinkPreviewNow,
  scheduleWikilinkPreview,
} from './hoverPreview';
import {
  dispatchCreateFromWikilink,
  dispatchOpenNote,
  normalizeResolve,
  type WikilinkPluginConfig,
} from './types';

function displayText(node: ProseNode): string {
  const label = (node.attrs.label as string) || '';
  const target = (node.attrs.target as string) || '';
  return label || target || '';
}

/** '/folder/sub/note_1' -> '/folder/sub'；根目录或缺失时返回 '' */
function folderFromPath(path: string | undefined): string {
  if (!path) return '';
  const cut = path.lastIndexOf('/');
  return cut > 0 ? path.slice(0, cut) : '';
}

/**
 * 预览卡 meta（所在文件夹路径）。宿主缓存的 getNotes 同步返回数组；
 * 异步数据源直接跳过（meta 非关键信息，不值得等待）。
 */
function previewMetaFor(
  getNotes: WikilinkPluginConfig['getNotes'],
  noteId: string,
): string | undefined {
  if (!getNotes) return undefined;
  try {
    const notes = getNotes();
    if (!Array.isArray(notes)) return undefined;
    const note = (notes as readonly { id: string; path?: string }[]).find((n) => n.id === noteId);
    return folderFromPath(note?.path) || undefined;
  } catch {
    return undefined;
  }
}

function createWikilinkView(
  config: WikilinkPluginConfig,
): (node: ProseNode, view: EditorView, getPos: () => number | undefined) => NodeView {
  const resolve = config.resolve;
  return (initialNode) => {
    let node = initialNode;
    const dom = document.createElement('span');
    dom.setAttribute('data-type', WIKILINK_NODE_NAME);
    dom.setAttribute('role', 'button');
    dom.tabIndex = 0;
    dom.setAttribute('contenteditable', 'false');
    dom.setAttribute('spellcheck', 'false');
    dom.classList.add('crepe-wikilink');

    const apply = (n: ProseNode) => {
      const target = (n.attrs.target as string) || '';
      const label = (n.attrs.label as string) || '';
      const { noteTarget, heading } = splitWikiLinkTarget(target);
      const resolution = normalizeResolve(resolve, noteTarget);
      const ambiguous = Boolean(resolution.ambiguous);
      dom.setAttribute('data-target', target);
      dom.setAttribute('data-label', label);
      if (heading) dom.setAttribute('data-heading', heading);
      else dom.removeAttribute('data-heading');
      dom.setAttribute('data-resolved', resolution.resolved ? 'true' : 'false');
      dom.classList.toggle('crepe-wikilink--unresolved', !resolution.resolved);
      dom.classList.toggle('crepe-wikilink--ambiguous', ambiguous);
      if (ambiguous) dom.setAttribute('data-ambiguous', 'true');
      else dom.removeAttribute('data-ambiguous');
      dom.textContent = displayText(n);
      if (ambiguous) {
        dom.title = i18next.t('notes:wikilink.ambiguousTitle', {
          defaultValue: '「{{target}}」命中 {{count}} 篇同名笔记，点击选择',
          target: noteTarget,
          count: resolution.candidateIds?.length ?? 0,
        });
      } else if (!resolution.resolved) {
        dom.title = i18next.t('notes:wikilink.unresolvedTitle', {
          defaultValue: '「{{target}}」尚未创建，点击新建笔记',
          target: noteTarget,
        });
      } else {
        dom.title = target;
      }
    };

    apply(node);

    let lastActivatedAt = 0;
    let touchStartPoint: { x: number; y: number } | null = null;
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let longPressTriggered = false;

    const clearLongPress = () => {
      if (longPressTimer !== null) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    const activateWikilink = () => {
      const now = Date.now();
      if (now - lastActivatedAt < 320) return;
      lastActivatedAt = now;

      hideWikilinkPreviewNow();
      const target = (node.attrs.target as string) || '';
      if (!target) return;
      const { noteTarget, heading } = splitWikiLinkTarget(target);
      if (!noteTarget) return;
      const resolution = normalizeResolve(resolve, noteTarget);
      if (!resolution.resolved) {
        if (isWikilinkCreateConfirmOpenFor(dom)) {
          closeWikilinkCreateConfirm();
          return;
        }
        openWikilinkCreateConfirm({
          anchor: dom,
          title: noteTarget,
          onConfirm: () => dispatchCreateFromWikilink(noteTarget),
        });
        return;
      }
      const candidateIds = resolution.candidateIds ?? [];
      if (resolution.ambiguous && candidateIds.length > 1) {
        openWikilinkCandidatePicker({
          anchor: dom,
          target: noteTarget,
          heading,
          candidateIds,
          getNotes: config.getNotes,
        });
        return;
      }
      dispatchOpenNote(noteTarget, resolution.noteId || noteTarget, heading);
    };

    const onClick = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      if (longPressTriggered) {
        longPressTriggered = false;
        return;
      }
      activateWikilink();
    };

    const onTouchStart = (event: TouchEvent) => {
      clearLongPress();
      longPressTriggered = false;
      if (event.touches.length !== 1) {
        touchStartPoint = null;
        return;
      }
      touchStartPoint = {
        x: event.touches[0].clientX,
        y: event.touches[0].clientY,
      };
      const target = (node.attrs.target as string) || '';
      const { noteTarget, heading } = splitWikiLinkTarget(target);
      if (!noteTarget) return;
      const resolution = normalizeResolve(resolve, noteTarget);
      if (!resolution.resolved || resolution.ambiguous || !resolution.noteId) return;
      const resolvedId = resolution.noteId;
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        longPressTriggered = true;
        scheduleWikilinkPreview(dom, resolvedId, displayText(node) || noteTarget, {
          meta: previewMetaFor(config.getNotes, resolvedId),
          heading,
          immediate: true,
        });
      }, 420);
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!touchStartPoint || event.touches.length !== 1) {
        clearLongPress();
        return;
      }
      const moved = Math.hypot(
        event.touches[0].clientX - touchStartPoint.x,
        event.touches[0].clientY - touchStartPoint.y,
      );
      if (moved > 10) {
        clearLongPress();
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      clearLongPress();
      if (longPressTriggered) {
        touchStartPoint = null;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!touchStartPoint || event.changedTouches.length !== 1) {
        touchStartPoint = null;
        return;
      }
      const touch = event.changedTouches[0];
      const moved = Math.hypot(
        touch.clientX - touchStartPoint.x,
        touch.clientY - touchStartPoint.y,
      );
      touchStartPoint = null;
      if (moved > 10) return;
      event.preventDefault();
      event.stopPropagation();
      activateWikilink();
    };

    const onIndexUpdated = (event: Event) => {
      const changedTarget = (event as CustomEvent<{ target?: string }>).detail?.target?.trim();
      const nodeTarget = splitWikiLinkTarget((node.attrs.target as string) || '').noteTarget;
      if (!changedTarget || changedTarget === nodeTarget) apply(node);
    };

    const onMouseEnter = (event: MouseEvent) => {
      const target = (node.attrs.target as string) || '';
      const { noteTarget, heading } = splitWikiLinkTarget(target);
      if (!noteTarget) return;
      const resolution = normalizeResolve(resolve, noteTarget);
      if (!resolution.resolved || resolution.ambiguous || !resolution.noteId) return;
      scheduleWikilinkPreview(dom, resolution.noteId, displayText(node) || noteTarget, {
        meta: previewMetaFor(config.getNotes, resolution.noteId),
        heading,
        immediate: event.metaKey || event.ctrlKey,
      });
    };

    const onMouseLeave = () => {
      cancelWikilinkPreview(dom);
    };

    const onMouseDown = (event: MouseEvent) => {
      if (event.button === 0) event.preventDefault();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isComposingKeyEvent(event)) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      onClick(event);
    };

    dom.addEventListener('click', onClick);
    dom.addEventListener('touchstart', onTouchStart, { passive: true });
    dom.addEventListener('touchmove', onTouchMove, { passive: true });
    dom.addEventListener('touchend', onTouchEnd);
    dom.addEventListener('keydown', onKeyDown);
    dom.addEventListener('mouseenter', onMouseEnter);
    dom.addEventListener('mouseleave', onMouseLeave);
    dom.addEventListener('mousedown', onMouseDown);
    window.addEventListener('notes:wikilink-index-updated', onIndexUpdated);

    return {
      dom,
      update(updated) {
        if (updated.type.name !== WIKILINK_NODE_NAME) return false;
        node = updated;
        apply(node);
        return true;
      },
      selectNode() {
        dom.classList.add('crepe-wikilink--selected');
      },
      deselectNode() {
        dom.classList.remove('crepe-wikilink--selected');
      },
      stopEvent: () => true,
      ignoreMutation: () => true,
      destroy() {
        clearLongPress();
        dom.removeEventListener('click', onClick);
        dom.removeEventListener('touchstart', onTouchStart);
        dom.removeEventListener('touchmove', onTouchMove);
        dom.removeEventListener('touchend', onTouchEnd);
        dom.removeEventListener('keydown', onKeyDown);
        dom.removeEventListener('mouseenter', onMouseEnter);
        dom.removeEventListener('mouseleave', onMouseLeave);
        dom.removeEventListener('mousedown', onMouseDown);
        window.removeEventListener('notes:wikilink-index-updated', onIndexUpdated);
        cancelWikilinkPreview(dom);
        closeWikilinkCandidatePickerFor(dom);
        closeWikilinkCreateConfirmFor(dom);
      },
    };
  };
}

export function createWikilinkViewPlugin(config: WikilinkPluginConfig = {}) {
  return $view(wikilinkSchema.node, () => createWikilinkView(config));
}
