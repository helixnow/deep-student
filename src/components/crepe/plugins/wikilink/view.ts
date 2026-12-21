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
import { addTypedEventListener } from '@/events/registry';
import { isAutocompleteNoteId } from '@/shared/notes/wikilinkPaths';

import { registerEventEntries } from '@/hooks/useEventRegistry';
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
      const missingId = !resolution.resolved && isAutocompleteNoteId(noteTarget);
      if (missingId) dom.setAttribute('aria-disabled', 'true');
      else dom.removeAttribute('aria-disabled');
      if (resolution.resolved) closeWikilinkCreateConfirmFor(dom);
      if (!ambiguous) closeWikilinkCandidatePickerFor(dom);
      if (missingId) {
        dom.title = i18next.t('notes:wikilink.missingId', {
          defaultValue: '无法找到此笔记，请检查回收站或刷新笔记列表。',
        });
      } else if (ambiguous) {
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
    let touchStartPoint: { id: number; x: number; y: number } | null = null;
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let suppressTap = false;
    let ignoreClickUntil = 0;
    let stopTrackingFingers: (() => void) | undefined;

    const clearLongPress = () => {
      if (longPressTimer !== null) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    const activateWikilink = () => {
      if (dom.hasAttribute('aria-disabled')) return;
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
        if (isAutocompleteNoteId(noteTarget)) return;
        if (isWikilinkCreateConfirmOpenFor(dom)) {
          closeWikilinkCreateConfirm();
          return;
        }
        openWikilinkCreateConfirm({
          anchor: dom,
          title: noteTarget,
          onConfirm: () => {
            // A cache refresh or another editor may have resolved it while the
            // confirmation was visible. Never create a second note in that case.
            const latest = normalizeResolve(resolve, noteTarget);
            if (latest.resolved && latest.noteId) dispatchOpenNote(noteTarget, latest.noteId, heading);
            else if (config.createNote) void config.createNote(noteTarget, { open: true });
            else dispatchCreateFromWikilink(noteTarget);
          },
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
      if (suppressTap && Date.now() < ignoreClickUntil && event instanceof MouseEvent && event.detail > 0) {
        suppressTap = false;
        return;
      }
      activateWikilink();
    };

    const cancelTouch = () => {
      clearLongPress();
      touchStartPoint = null;
      suppressTap = true;
      ignoreClickUntil = Date.now() + 400;
      stopTrackingFingers?.();
      stopTrackingFingers = undefined;
    };

    // A second finger may land outside the link. Track it only during this gesture.
    const onAdditionalTouch = (event: TouchEvent) => {
      if (event.touches.length > 1) cancelTouch();
    };

    const onTouchStart = (event: TouchEvent) => {
      clearLongPress();
      suppressTap = false;
      if (event.touches.length !== 1) {
        cancelTouch();
        return;
      }
      stopTrackingFingers?.();
      stopTrackingFingers = registerEventEntries([{
        target: 'document', type: 'touchstart', listener: onAdditionalTouch, options: { capture: true, passive: true },
      }]);
      touchStartPoint = {
        id: event.touches[0].identifier,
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
        suppressTap = true;
        scheduleWikilinkPreview(dom, resolvedId, displayText(node) || noteTarget, {
          meta: previewMetaFor(config.getNotes, resolvedId),
          heading,
          immediate: true,
        });
      }, 420);
    };

    const stillTapping = (touch: Touch) =>
      touchStartPoint !== null && touch.identifier === touchStartPoint.id &&
      Math.hypot(touch.clientX - touchStartPoint.x, touch.clientY - touchStartPoint.y) <= 10;

    const onTouchMove = (event: TouchEvent) => {
      // Once the finger has scrolled, moving back to the origin must not open the link.
      if (event.touches.length !== 1 || !stillTapping(event.touches[0])) cancelTouch();
    };

    const onTouchEnd = (event: TouchEvent) => {
      const activate = !suppressTap && event.touches.length === 0 &&
        event.changedTouches.length === 1 && stillTapping(event.changedTouches[0]);
      cancelTouch();
      // Also suppress compatibility clicks synthesized after a long press or drag.
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      if (activate) activateWikilink();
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
    dom.addEventListener('touchcancel', cancelTouch);
    dom.addEventListener('keydown', onKeyDown);
    dom.addEventListener('mouseenter', onMouseEnter);
    dom.addEventListener('mouseleave', onMouseLeave);
    dom.addEventListener('mousedown', onMouseDown);
    const unwatchIndex = addTypedEventListener('notes:wikilink-index-updated', (_detail, event) => onIndexUpdated(event));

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
        cancelTouch();
        dom.removeEventListener('click', onClick);
        dom.removeEventListener('touchstart', onTouchStart);
        dom.removeEventListener('touchmove', onTouchMove);
        dom.removeEventListener('touchend', onTouchEnd);
        dom.removeEventListener('touchcancel', cancelTouch);
        dom.removeEventListener('keydown', onKeyDown);
        dom.removeEventListener('mouseenter', onMouseEnter);
        dom.removeEventListener('mouseleave', onMouseLeave);
        dom.removeEventListener('mousedown', onMouseDown);
        unwatchIndex();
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
