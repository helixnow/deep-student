/**
 * 输入 @ 触发笔记补全浮层（防抖查询、↑↓ Enter Esc）
 */

import { Plugin, PluginKey, TextSelection } from '@milkdown/prose/state';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import type { EditorView } from '@milkdown/prose/view';
import { $prose } from '@milkdown/kit/utils';

import { handleMentionLinkClick } from './click';
import { detectMentionTrigger, shouldSkipMentionContext } from './detectTrigger';
import { applyMentionInsert } from './insertMention';
import { createMentionOverlay } from './overlay';
import { anchorRectFromView } from '../shared/suggestOverlay';
import { defaultSearchNotes, sliceSuggestions } from './search';
import type { MentionNoteCandidate, MentionPluginConfig } from './types';

export const mentionAutocompleteKey = new PluginKey('crepeMentionAutocomplete');

interface ActiveTrigger {
  from: number;
  query: string;
}

function readTrigger(view: EditorView): ActiveTrigger | null {
  const { state, editable } = view;
  const { selection } = state;
  if (!editable || !(selection instanceof TextSelection) || !selection.empty || shouldSkipMentionContext(state)) return null;
  const { $from } = selection;
  const detected = detectMentionTrigger($from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc'));
  return detected && { from: $from.start() + detected.triggerStartInText, query: detected.query };
}

export function createMentionAutocompletePlugin(config: MentionPluginConfig = {}) {
  const maxSuggestions = config.maxSuggestions ?? 8;
  const debounceMs = config.debounceMs ?? 150;
  const searchNotes = config.searchNotes ?? defaultSearchNotes;

  return $prose(() => {
    const overlay = createMentionOverlay(() => active?.query ?? '');
    let active: ActiveTrigger | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const clearDebounce = () => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    };

    const closeAll = () => {
      clearDebounce();
      overlay.close();
      active = null;
    };

    const applyPick = (view: EditorView, note: MentionNoteCandidate) => {
      if (!active || view.isDestroyed || view.composing || !overlay.getItems().includes(note)) return;
      const trigger = readTrigger(view);
      if (!trigger || trigger.from !== active.from || trigger.query !== active.query) {
        closeAll();
        return;
      }
      const tr = applyMentionInsert(view.state, trigger.from, view.state.selection.from, note);
      if (!tr) return;
      closeAll();
      view.dispatch(tr);
    };

    const runSearch = async (view: EditorView, trigger: ActiveTrigger) => {
      try {
        const results = await searchNotes(trigger.query);
        if (trigger !== active || view.isDestroyed || !view.dom.isConnected || !overlay.isOpen()) return;
        overlay.moveAnchor(anchorRectFromView(view, view.state.selection.from));
        overlay.update(sliceSuggestions(results, maxSuggestions), 0, 'empty');
      } catch {
        if (trigger === active && overlay.isOpen()) overlay.update([], 0, 'empty');
      }
    };

    return new Plugin({
      key: mentionAutocompleteKey,
      view(editorView) {
        const refresh = () => {
          const trigger = readTrigger(editorView);
          if (!trigger) {
            if (active) closeAll();
            return;
          }

          const rect = anchorRectFromView(editorView, editorView.state.selection.from);
          if (active?.from === trigger.from && active.query === trigger.query && overlay.isOpen()) {
            overlay.moveAnchor(rect);
            return;
          }

          // 每次查询或锚点改变时立刻换代。旧结果不能在新搜索的防抖窗口中写回，
          // 即使用户删字后又输入相同内容（A → AB → A）。
          active = trigger;
          clearDebounce();
          if (!overlay.isOpen()) {
            overlay.open(rect, [], (note) => applyPick(editorView, note), 'loading');
          } else {
            overlay.moveAnchor(rect);
            overlay.update([], 0, 'loading');
          }
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void runSearch(editorView, trigger);
          }, debounceMs);
        };

        return {
          update(view, prevState) {
            if (
              editorView.editable
              && view.state.doc.eq(prevState.doc)
              && view.state.selection.eq(prevState.selection)
            ) {
              return;
            }
            refresh();
          },
          destroy() {
            closeAll();
            overlay.destroy();
          },
        };
      },
      props: {
        handleKeyDown(view, event) {
          if (view.composing || isComposingKeyEvent(event)) return false;
          if (!overlay.isOpen() || !active) return false;

          if (event.key === 'Escape') {
            event.preventDefault();
            closeAll();
            return true;
          }
          if (event.key === ' ' || event.key === 'Spacebar') {
            // 空格取消补全，仍插入空格
            closeAll();
            return false;
          }
          if (event.key === 'ArrowDown') {
            if (overlay.getItems().length === 0) return false;
            event.preventDefault();
            overlay.setSelected(overlay.getSelectedIndex() + 1);
            return true;
          }
          if (event.key === 'ArrowUp') {
            if (overlay.getItems().length === 0) return false;
            event.preventDefault();
            overlay.setSelected(overlay.getSelectedIndex() - 1);
            return true;
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            const notes = overlay.getItems();
            if (notes.length === 0) return false;
            event.preventDefault();
            const note = notes[overlay.getSelectedIndex()];
            if (!note) return false;
            applyPick(view, note);
            return true;
          }
          return false;
        },
        handleDOMEvents: {
          blur() {
            closeAll();
            return false;
          },
          click(view, event) {
            return handleMentionLinkClick(view, event);
          },
        },
      },
    });
  });
}
