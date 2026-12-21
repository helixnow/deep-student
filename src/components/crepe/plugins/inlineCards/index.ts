/**
 * Crepe inline card indicator decoration plugin (`editor:inline-cards`).
 *
 * Opt-in via `CrepePluginsOptions.inlineCards` (`defaultPluginOptions.inlineCards = false`).
 * Renders a non-editable indicator pill (`QA` / `C1`..`C12`)
 * at the end of compiled blocks without mutating the ProseMirror document or Markdown.
 *
 * Strictly skips scanning/rebuilding while `view.composing === true` (CJK IME safety)
 * and refreshes cleanly after `compositionend`.
 */
import type { Node as ProseNode } from '@milkdown/prose/model';
import { Plugin, PluginKey } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import { $prose } from '@milkdown/kit/utils';
import i18next from 'i18next';
import { findHighlightMatches, highlightPluginKey } from '../highlight';
import {
  compileInlineCardsFromDoc,
  inlineCardRecallAnswers,
  type InlineCardKind,
} from './scanner';
import { registerInlineCardRecall } from './recall';

export interface InlineCardsPluginConfig {
  /** Owning note ID (or lazy getter) used for deterministic block-scoped card IDs. */
  noteId?: string | (() => string | null | undefined);
}

interface InlineCardsMeta {
  forceRebuild?: boolean;
}

const DEFAULT_FALLBACK_NOTE_ID = 'inline-preview';

export const inlineCardsPluginKey = new PluginKey<DecorationSet>('crepeInlineCards');

function resolveNoteId(config?: InlineCardsPluginConfig | boolean): string {
  if (!config || config === true) return DEFAULT_FALLBACK_NOTE_ID;
  const raw = typeof config.noteId === 'function' ? config.noteId() : config.noteId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_FALLBACK_NOTE_ID;
}

export function createInlineCardIndicatorElement(
  kind: InlineCardKind,
  cardCount: number,
): HTMLSpanElement {
  const pill = document.createElement('span');
  pill.setAttribute('contenteditable', 'false');
  pill.setAttribute('data-testid', 'inline-card-indicator');
  pill.setAttribute('data-card-kind', kind);
  pill.className =
    'ml-2 inline-flex items-center gap-1 rounded-full border border-border/35 bg-muted/50 px-1.5 py-0.5 text-2xs text-muted-foreground select-none align-middle';

  const typeLabel = kind === 'qa'
    ? i18next.t('notes:inlineCards.badge_qa')
    : i18next.t('notes:inlineCards.badge_cloze');
  // The scanner knows the card type immediately. Saving and deck sync happen
  // separately and can be skipped or fail even while this widget is present.
  pill.title = typeLabel || (kind === 'qa' ? 'QA' : `C${cardCount}`);
  pill.setAttribute('aria-label', pill.title);

  const code = document.createElement('span');
  code.className = 'font-mono tabular-nums leading-none';
  code.textContent = kind === 'qa' ? 'QA' : `C${cardCount}`;

  pill.appendChild(code);
  return pill;
}

interface CachedInlineCardEntry {
  relWidgetPos: number;
  key: string;
  kind: InlineCardKind;
  cardCount: number;
}

const blockCardsCache = new WeakMap<ProseNode, Map<string, readonly CachedInlineCardEntry[]>>();

function scanRootBlockInlineCards(
  docType: ProseNode['type'],
  block: ProseNode,
  noteId: string,
): readonly CachedInlineCardEntry[] {
  let byNote = blockCardsCache.get(block);
  if (byNote) {
    const cached = byNote.get(noteId);
    if (cached !== undefined) return cached;
  }
  const singleDoc = docType.create(null, [block]);
  const matches = compileInlineCardsFromDoc(singleDoc, { noteId });
  const entries: CachedInlineCardEntry[] = matches.map((match) => ({
    relWidgetPos: match.widgetPos,
    key: match.key,
    kind: match.kind,
    cardCount: match.cardCount,
  }));
  if (!byNote) {
    byNote = new Map();
    blockCardsCache.set(block, byNote);
  }
  byNote.set(noteId, entries);
  return entries;
}

function createDecorationsForBlock(
  entries: readonly CachedInlineCardEntry[],
  blockOffset: number,
): Decoration[] {
  return entries.map((entry) =>
    Decoration.widget(
      blockOffset + entry.relWidgetPos,
      () => createInlineCardIndicatorElement(entry.kind, entry.cardCount),
      {
        side: 1,
        key: entry.key,
        ignoreSelection: true,
      },
    ),
  );
}

export function buildInlineCardDecorations(doc: ProseNode, noteId: string): DecorationSet {
  const cleanNoteId = noteId.trim();
  if (!cleanNoteId) return DecorationSet.empty;

  const decorations: Decoration[] = [];
  doc.forEach((block, offset) => {
    const entries = scanRootBlockInlineCards(doc.type, block, cleanNoteId);
    if (entries.length > 0) {
      decorations.push(...createDecorationsForBlock(entries, offset));
    }
  });
  return decorations.length === 0 ? DecorationSet.empty : DecorationSet.create(doc, decorations);
}

// A mapped widget retains its spec. A replacement at the same position (even
// with identical text/cardId) must not inherit the previous exercise's reveal.
const recallIds = new WeakMap<object, number>();
let nextRecallId = 0;

function withRecallAnswers(doc: ProseNode, widgets: DecorationSet, highlights?: DecorationSet): DecorationSet {
  const answers: Decoration[] = [];
  const cover = (from: number, to: number, group: string) => {
    // The outer button stays focusable. The inner span can be hidden from
    // assistive technology without removing the text's layout or changing PM.
    answers.push(
      Decoration.inline(from, to, { nodeName: 'span', 'data-recall-content': '' }),
      Decoration.inline(from, to, { nodeName: 'span', 'data-recall-group': group }),
    );
  };
  for (const widget of widgets.find()) {
    const pos = doc.resolve(widget.from);
    if (!pos.parent.isTextblock) continue;
    const start = pos.start();
    let id = recallIds.get(widget.spec);
    if (id === undefined) {
      id = ++nextRecallId;
      recallIds.set(widget.spec, id);
    }
    for (const { from, to, group } of inlineCardRecallAnswers(pos.parent)) {
      cover(start + from, start + to, `${id}:${group}`);
    }
  }
  if (highlights && highlights !== DecorationSet.empty) {
    // Also protect the text descendants of existing highlight buttons. Where
    // an answer intersects a highlight, keep only the more precise card range.
    const cards = answers.length;
    let index = 0;
    for (const { innerStart, innerEnd } of findHighlightMatches(doc)) {
      while (index < cards && answers[index].to <= innerStart) index++;
      if (index === cards || answers[index].from >= innerEnd) cover(innerStart, innerEnd, `highlight:${innerStart}`);
    }
  }
  return answers.length ? widgets.add(doc, answers) : widgets;
}

function collectDirtyNewDocRanges(tr: Parameters<NonNullable<Plugin<DecorationSet>['spec']['state']>['apply']>[0]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < tr.steps.length; i += 1) {
    const stepMap = tr.mapping.maps[i];
    const rest = tr.mapping.slice(i + 1);
    let hadRange = false;
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      hadRange = true;
      ranges.push([rest.map(newStart, -1), rest.map(newEnd, 1)]);
    });
    if (!hadRange) {
      // Adding/removing an inline code mark changes the grammar with an empty StepMap.
      const step = tr.steps[i] as { pos?: number; from?: number; to?: number };
      if (typeof step.from === 'number' && typeof step.to === 'number') {
        ranges.push([rest.map(step.from, -1), rest.map(step.to, 1)]);
      } else if (typeof step.pos === 'number') {
        const mapped = rest.map(step.pos, 1);
        ranges.push([mapped, mapped]);
      }
    }
  }
  return ranges;
}

export function createInlineCardsProsePlugin(
  config?: InlineCardsPluginConfig | boolean,
): Plugin<DecorationSet> {
  let boundView: EditorView | null = null;
  let domComposing = false;
  let lastNoteId = '';
  let recalling = false;
  let recallCache: { doc: ProseNode; widgets: DecorationSet; decorations: DecorationSet } | undefined;

  const isViewComposing = (): boolean => Boolean(domComposing || boundView?.composing);

  return new Plugin<DecorationSet>({
    key: inlineCardsPluginKey,
    view(editorView) {
      boundView = editorView;
      const unregister = registerInlineCardRecall(editorView.dom, (active) => {
        if (recalling === active || editorView.isDestroyed) return;
        if (!active && !editorView.editable && !isViewComposing()) {
          // Consume pending attribute restorations while PM is still readonly.
          // Otherwise its observer can reparse masks after editing resumes or
          // try to redraw marks while Milkdown is already destroying the schema.
          const view = editorView as EditorView & { domObserver?: { flush?: () => void } };
          view.domObserver?.flush?.();
        }
        recalling = active;
        recallCache = undefined;
        // Recompute view decorations only. Do not dispatch a transaction, change
        // selection, or add an undo step for entering/leaving a practice session.
        if (!isViewComposing()) editorView.updateState(editorView.state);
      });
      return {
        destroy() {
          unregister();
          recalling = false;
          recallCache = undefined;
          if (boundView === editorView) {
            boundView = null;
          }
          domComposing = false;
        },
      };
    },
    state: {
      init: (_config, state) => {
        const currentNoteId = resolveNoteId(config);
        lastNoteId = currentNoteId;
        return buildInlineCardDecorations(state.doc, currentNoteId);
      },
      apply: (tr, oldSet, _oldState, newState) => {
        const currentNoteId = resolveNoteId(config);
        const meta = tr.getMeta(inlineCardsPluginKey) as InlineCardsMeta | undefined;
        if (meta?.forceRebuild) {
          if (isViewComposing()) {
            return oldSet.map(tr.mapping, tr.doc);
          }
          lastNoteId = currentNoteId;
          return buildInlineCardDecorations(newState.doc, currentNoteId);
        }
        if (!tr.docChanged) {
          if (currentNoteId !== lastNoteId && !isViewComposing()) {
            lastNoteId = currentNoteId;
            return buildInlineCardDecorations(newState.doc, currentNoteId);
          }
          return oldSet;
        }
        if (isViewComposing() || Boolean(tr.getMeta('composition'))) {
          return oldSet.map(tr.mapping, tr.doc);
        }
        if (currentNoteId !== lastNoteId || tr.steps.length === 0) {
          lastNoteId = currentNoteId;
          return buildInlineCardDecorations(newState.doc, currentNoteId);
        }

        const dirtyRanges = collectDirtyNewDocRanges(tr);
        if (dirtyRanges.length === 0) {
          return oldSet.map(tr.mapping, newState.doc);
        }

        let nextSet = oldSet.map(tr.mapping, newState.doc);
        const added: Decoration[] = [];
        newState.doc.forEach((block, offset) => {
          const blockEnd = offset + block.nodeSize;
          const touched = dirtyRanges.some(([from, to]) => from <= blockEnd && to >= offset);
          if (!touched) return;

          if (block.nodeSize >= 2) {
            const stale = nextSet.find(offset + 1, blockEnd - 1);
            if (stale.length > 0) {
              nextSet = nextSet.remove(stale);
            }
          }
          const entries = scanRootBlockInlineCards(newState.doc.type, block, currentNoteId);
          if (entries.length > 0) {
            added.push(...createDecorationsForBlock(entries, offset));
          }
        });

        if (added.length > 0) {
          nextSet = nextSet.add(newState.doc, added);
        }
        return nextSet;
      },
    },
    props: {
      // Host readonly normally follows in a sibling effect. During the gap,
      // ProseMirror must not parse the bar's ARIA/class changes as user edits.
      editable() {
        return !recalling || isViewComposing();
      },
      decorations(state) {
        const widgets = inlineCardsPluginKey.getState(state) ?? DecorationSet.empty;
        if (!recalling || isViewComposing()) return widgets;
        if (recallCache?.doc !== state.doc || recallCache.widgets !== widgets) {
          const decorations = withRecallAnswers(state.doc, widgets, highlightPluginKey.getState(state));
          recallCache = { doc: state.doc, widgets, decorations };
        }
        return recallCache.decorations;
      },
      handleDOMEvents: {
        compositionstart() {
          domComposing = true;
          return false;
        },
        compositionend(view) {
          domComposing = false;
          queueMicrotask(() => {
            if (view.isDestroyed || view.composing || domComposing) return;
            const tr = view.state.tr
              .setMeta(inlineCardsPluginKey, { forceRebuild: true } satisfies InlineCardsMeta)
              .setMeta('addToHistory', false);
            view.dispatch(tr);
          });
          return false;
        },
      },
    },
  });
}

export function inlineCardsPlugin(config?: InlineCardsPluginConfig | boolean) {
  return $prose(() => createInlineCardsProsePlugin(config));
}
