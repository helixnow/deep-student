import { TextSelection } from '@milkdown/prose/state';
import type { EditorView } from '@milkdown/prose/view';
import { editorViewCtx } from '@milkdown/kit/core';
import { canEditCrepeView } from '@/components/crepe/commandRegistry';
import { blockIdentityKey } from '@/components/crepe/plugins/blockIdentity';
import { resolveBlockTarget, resolveStableBlockTarget, isBlockTargetCurrent, type BlockTarget } from '@/components/crepe/blockTarget';
import { INLINE_REFERENCE_MARKER, readInlineSource } from '@/components/crepe/plugins/inlineCards/scanner';
import type { CrepeEditorApi } from '@/components/crepe/types';
import { formatAnchorShortLocator, type SemanticAnchor } from '@/ui-kernel/contracts/interop';
import { compileInlineCardsFromDoc, compileInlineCardText } from './inlineCardParser';

interface SelectionCardSource {
  uri: string;
  label: string;
  selected: boolean;
}

export interface SelectionCardDraft {
  noteId: string;
  answer: string;
  target: BlockTarget;
  sources: SelectionCardSource[];
  identity: 'stable' | 'optional' | 'legacy';
}

function sourceLabel(anchor: SemanticAnchor, text: string) {
  const title = text === INLINE_REFERENCE_MARKER ? anchor.label : text;
  const locator = formatAnchorShortLocator(anchor);
  const summary = 'quote' in anchor && anchor.quote ? anchor.quote.slice(0, 80) : '';
  return [...new Set([title, locator, summary].filter(Boolean))].join(' · ') || anchor.resourceId;
}

/** Select only links belonging to the selected text blocks or their enclosing excerpt.
 * Other note links are offered as explicit choices, never inferred from matching text. */
export function captureSelectionCard(view: EditorView, noteId: string): SelectionCardDraft | null {
  if (!canEditCrepeView(view)) return null;
  const { doc, selection } = view.state;
  const { from, to, $to } = selection;
  if (selection.empty || !$to.depth) return null;
  const target = resolveBlockTarget(view, $to.before(1));
  const answer = doc.textBetween(from, to, ' ').trim();
  if (!target || !answer) return null;

  const sources = new Map<string, SelectionCardSource>();
  doc.descendants((node, pos) => {
    if (node.type.spec.code) return false;
    if (!node.isText) return true;
    const ref = readInlineSource(node);
    if (!ref) return false;
    const { uri, anchor } = ref;
    const $pos = doc.resolve(pos);
    let depth = $pos.depth;
    for (let level = depth; level > 0; level--) {
      if ($pos.node(level).type.name === 'blockquote') {
        depth = level;
        break;
      }
    }
    const selected = from < $pos.end(depth) && to > $pos.start(depth);
    if (!sources.has(uri) || selected) {
      sources.set(uri, { uri, label: sourceLabel(anchor, node.textContent), selected });
    }
    return false;
  });
  const stable = blockIdentityKey.getState(view.state);
  // Do not migrate notes with legacy card IDs. Their existing study history
  // relies on those IDs until a mapping to stable block IDs is available.
  const identity = stable ? 'stable' : stable === false && !compileInlineCardsFromDoc(doc, { noteId }).length
    ? 'optional' : 'legacy';
  return { noteId, answer, target, sources: [...sources.values()], identity };
}

export function formatSelectionCard(question: string, answer: string): string | null {
  const front = question.trim();
  const back = answer.trim().replace(/[\r\n]+/g, ' ');
  const text = `${front} >> ${back}`;
  const card = compileInlineCardText(text);
  return card?.kind === 'qa' && card.front === front && card.back === back ? text : null;
}

/** Keep the excerpt intact. The new paragraph is a regular editable inline card. */
export async function insertSelectionCard(
  api: CrepeEditorApi, draft: SelectionCardDraft, text: string, links: ReadonlySet<string>, upgrade: boolean,
): Promise<boolean> {
  const view = api.getCrepe()?.editor.ctx.get(editorViewCtx);
  let target: BlockTarget | null = draft.target;
  if (!view || !isBlockTargetCurrent(view, target) || !canEditCrepeView(view)) return false;
  if (upgrade && draft.identity === 'optional') {
    const id = await api.ensureBlockIdentity?.(target);
    if (!id || !canEditCrepeView(view)) return false;
    target = resolveStableBlockTarget(view, [id]);
    if (!target) return false;
  }
  const { schema, tr } = view.state;
  const content = [schema.text(text)];
  for (const { uri } of draft.sources) {
    if (!links.has(uri)) continue;
    const href = uri.replace(/\(/g, '%28').replace(/\)/g, '%29');
    content.push(schema.text(' '), schema.text(INLINE_REFERENCE_MARKER, [schema.marks.link.create({ href })]));
  }
  const paragraph = schema.nodes.paragraph.create(null, content);
  tr.insert(target.to, paragraph);
  tr.setSelection(TextSelection.create(tr.doc, target.to + 1 + text.length));
  view.dispatch(tr.scrollIntoView());
  return true;
}
