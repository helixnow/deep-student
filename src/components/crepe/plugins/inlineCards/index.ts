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
import {
  compileInlineCardsFromDoc,
  type InlineCardKind,
} from './scanner';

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
  const syncedTooltip = i18next.t('notes:inlineCards.synced_tooltip');
  pill.title = `${typeLabel} · ${syncedTooltip}`;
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
      const stepPos = (tr.steps[i] as { pos?: unknown }).pos;
      if (typeof stepPos === 'number') {
        const mapped = rest.map(stepPos, 1);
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

  const isViewComposing = (): boolean => Boolean(domComposing || boundView?.composing);

  return new Plugin<DecorationSet>({
    key: inlineCardsPluginKey,
    view(editorView) {
      boundView = editorView;
      return {
        destroy() {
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
      decorations(state) {
        return inlineCardsPluginKey.getState(state) ?? DecorationSet.empty;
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
