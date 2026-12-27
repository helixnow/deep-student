/**
 * Crepe 媒体时间戳回链插件（`[媒体@id:mm:ss]` 文本标记 + `mediaref://` 链接）
 *
 * 只做装饰 + click 拦截 + 事件派发；打开/跳转复用 media-ref:open → media-ref:focus。
 *   crepe.editor.use(mediaRefPlugin()); // 需在 crepe.create() 之前
 */

import { Plugin, PluginKey } from '@milkdown/prose/state';
import type { Node as ProseNode } from '@milkdown/prose/model';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import { $prose } from '@milkdown/kit/utils';
import i18next from 'i18next';

import { formatMediaRefTimestamp } from '@/features/learning-hub/apps/views/media/mediaRefTime';
import { handleMediaRefClick, isMediaActivation, MEDIA_REF_ANCHOR_ATTR, MEDIA_REF_SECONDS_ATTR } from './click';
import { findMediaRefMarkers } from './protocol';
import './mediaRef.css';

export {
  MEDIA_REF_HREF_PROTOCOL,
  buildMediaRefHref,
  parseMediaRefHref,
  findMediaRefMarkers,
  type MediaRefTarget,
} from './protocol';
export { handleMediaRefClick } from './click';

interface MediaRefState {
  focused: boolean;
  decorations: DecorationSet;
}

export const mediaRefKey = new PluginKey<MediaRefState>('crepeMediaRef');

/** 扫描文档中的 `[媒体@…]` 标记生成 inline 装饰（代码块内不处理） */
/** 徽章上显示的文字（不含资源 id）；完整标记只在光标进入时露出供编辑 */
export const MEDIA_REF_LABEL_ATTR = 'data-media-ref-label';

const SVG_NS = 'http://www.w3.org/2000/svg';

function createPlayIconSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '10');
  svg.setAttribute('height', '10');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.display = 'inline-block';
  svg.style.verticalAlign = '-0.1em';
  svg.style.marginRight = '3px';
  svg.style.flexShrink = '0';

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M4 3.2v9.6L12.6 8 4 3.2z');
  svg.appendChild(path);
  return svg;
}

/**
 * @param editing 光标 / 选区所在区间：与之相交的标记显示原文（可编辑），其余收成时间戳徽章，
 *   不再把 `[媒体@file_xxx:00:05]` 原样露给读者。
 */
export function buildMediaRefDecorations(
  doc: ProseNode,
  editing?: { from: number; to: number },
): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos, parent) => {
    if (node.type.spec.code) return false;
    if (!node.isText || !node.text) return true;
    if (parent?.type.spec.code) return false;
    for (const m of findMediaRefMarkers(node.text)) {
      const time = formatMediaRefTimestamp(m.seconds);
      const from = pos + m.from;
      const to = pos + m.to;
      const isEditing = !!editing && editing.from <= to && editing.to >= from;
      const title = i18next.t('learningHub:mediaTranscript.seekTo', {
        time,
        defaultValue: time,
      });
      const anchorAttrs = {
        [MEDIA_REF_ANCHOR_ATTR]: m.resourceId,
        [MEDIA_REF_SECONDS_ATTR]: String(m.seconds),
        title,
      };
      if (isEditing) {
        decorations.push(Decoration.inline(from, to, { class: 'crepe-media-ref', ...anchorAttrs }));
        continue;
      }
      // 原文隐藏（仍在文档里，光标进入时切回原文），前面插一个时间戳徽章 widget
      decorations.push(
        Decoration.inline(from, to, { class: 'crepe-media-ref-raw', [MEDIA_REF_LABEL_ATTR]: time }),
      );
      decorations.push(
        Decoration.widget(
          from,
          () => {
            const badge = document.createElement('button');
            badge.type = 'button';
            // Moving the selection into the marker replaces this widget before click.
            // Leave touch scrolling alone and activate only via the native click.
            badge.addEventListener('mousedown', event => {
              if (isMediaActivation(event)) event.preventDefault();
            });
            badge.className = 'crepe-media-ref crepe-media-ref--badge';
            badge.appendChild(createPlayIconSvg());
            badge.appendChild(document.createTextNode(time));
            badge.setAttribute(MEDIA_REF_ANCHOR_ATTR, m.resourceId);
            badge.setAttribute(MEDIA_REF_SECONDS_ATTR, String(m.seconds));
            badge.setAttribute('title', title);
            badge.setAttribute('aria-label', title);
            badge.setAttribute('contenteditable', 'false');
            return badge;
          },
          {
            side: -1,
            key: `media-ref:${m.resourceId}:${m.seconds}:${from}`,
            ignoreSelection: true,
            // Let the button handle Enter and Space without editing the note.
            stopEvent: event => event instanceof KeyboardEvent,
          },
        ),
      );
    }
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

// A selection also exists before the first focus and after blur. Only show
// editable source text while the editor itself owns the keyboard.
function setEditorFocus(view: EditorView, focused: boolean) {
  const state = mediaRefKey.getState(view.state);
  if (state && state.focused !== focused && state.decorations !== DecorationSet.empty) {
    view.dispatch(view.state.tr.setMeta(mediaRefKey, focused).setMeta('addToHistory', false));
  }
  return false;
}

export function mediaRefPlugin() {
  return $prose(
    () => {
      let editorFocused = false;
      return new Plugin<MediaRefState>({
        key: mediaRefKey,
        state: {
          init: (_config, state) => ({ focused: false, decorations: buildMediaRefDecorations(state.doc) }),
          apply(tr, old, _oldState, state) {
            const focused = tr.getMeta(mediaRefKey) ?? (tr.docChanged ? editorFocused : old.focused);
            const focusChanged = focused !== old.focused;
            const selectionChanged = old.decorations !== DecorationSet.empty
              && (focusChanged || (focused && tr.selectionSet));
            if (tr.docChanged || selectionChanged) {
              return { focused, decorations: buildMediaRefDecorations(state.doc, focused ? state.selection : undefined) };
            }
            return focusChanged ? { ...old, focused } : old;
          },
        },
        props: {
          decorations(state) {
            return mediaRefKey.getState(state)?.decorations;
          },
          handleDOMEvents: {
            focus: view => {
              editorFocused = view.editable;
              return setEditorFocus(view, editorFocused);
            },
            blur: view => {
              editorFocused = false;
              return setEditorFocus(view, false);
            },
            click(view, event) {
              return handleMediaRefClick(view, event);
            },
          },
        },
      });
    },
  );
}
