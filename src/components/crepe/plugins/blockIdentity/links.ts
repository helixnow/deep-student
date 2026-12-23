import type { EditorView } from '@milkdown/prose/view';
import { NodeSelection, Selection, TextSelection } from '@milkdown/prose/state';
import { applyPasteUrlLink, shouldSkipPasteLinkContext } from '../pasteLink/applyPasteUrlLink';
import { BLOCK_ID_ATTR, readBlockMarker } from './markdown';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { readCrepeLinkHref } from '../../crepeViewAccess';
import { isBlockLinkTarget, parseBlockLink, type BlockLinkTarget } from '../../../../../contracts/note-block-link';
export { buildBlockLink, parseBlockLink, type BlockLinkTarget } from '../../../../../contracts/note-block-link';
import { BLOCK_LINK_OPEN_EVENT, requestBlockLinkOpen } from '@/events/notesBlockLink';
export { BLOCK_LINK_OPEN_EVENT } from '@/events/notesBlockLink';

export function handleBlockLinkClick(view: EditorView, event: MouseEvent): boolean {
  if (event.button !== 0 || !(event.target instanceof Element)) return false;
  const link = event.target.closest('a[href]');
  if (!link) return false;
  // The tooltip is a sibling of the document. Never navigate using text from the note.
  const preview = link.matches('.milkdown-link-preview a.link-display[href=""]') && !view.dom.contains(link);
  const target = parseBlockLink((preview ? link.textContent : readCrepeLinkHref(link, view))?.trim() ?? '');
  if (!target) return false;
  event.preventDefault();
  event.stopPropagation();
  requestBlockLinkOpen(target);
  return true;
}

/** Milkdown's link form accepts web protocols only. Apply a validated block
 * mark to its active selection, then let the form perform its normal reset. */
export function bindBlockLinkTooltip(container: HTMLElement, view: EditorView): () => void {
  const confirm = (element: Element) => {
    if (!view.editable || view.isDestroyed || view.dom.contains(element)) return;
    const form = element.closest('.milkdown-link-edit[data-show="true"]');
    const href = form?.querySelector('input')?.value.trim();
    if (!href || !parseBlockLink(href) || !(view.state.selection instanceof TextSelection)
      || shouldSkipPasteLinkContext(view.state)) return;
    const tr = applyPasteUrlLink(view.state, href);
    if (tr) view.dispatch(tr);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && !event.isComposing && event.target instanceof HTMLInputElement) confirm(event.target);
  };
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest('.milkdown-link-edit .confirm')) confirm(event.target);
    else if (event.target.closest('.milkdown-link-preview a.link-display')) handleBlockLinkClick(view, event);
  };
  container.addEventListener('keydown', onKeyDown, true);
  container.addEventListener('click', onClick, true);
  return () => {
    container.removeEventListener('keydown', onKeyDown, true);
    container.removeEventListener('click', onClick, true);
  };
}

export function focusBlockId(view: EditorView, id: string): boolean {
  let found: number | null = null;
  view.state.doc.forEach((node, pos) => { if (node.attrs[BLOCK_ID_ATTR] === id) found = pos; });
  if (found === null) return false;
  const node = view.state.doc.nodeAt(found);
  if (!node) return false;
  const selection = node.isLeaf && NodeSelection.isSelectable(node)
    ? NodeSelection.create(view.state.doc, found)
    : Selection.near(view.state.doc.resolve(found + 1));
  view.dispatch(view.state.tr.setSelection(selection).scrollIntoView());
  const dom = view.nodeDOM(found);
  if (dom instanceof HTMLElement) dom.scrollIntoView?.({ block: 'center' });
  view.focus();
  return true;
}

/** Host opens/materializes the requested note and returns its live editor API. */
export function installBlockLinkBridge(host: {
  /** Resolve the Markdown owner after a cross-page move; null means deleted.
   * Use resolveBlockLinkOwner below or an equivalent authoritative backend index. */
  resolveTarget: (target: BlockLinkTarget) => Promise<BlockLinkTarget | null>;
  openNote: (noteId: string) => Promise<{ focusBlock: (id: string) => boolean | Promise<boolean> }>;
  onMissing: (target: BlockLinkTarget) => void;
  onError: (error: unknown) => void;
}): () => void {
  let ticket = 0;
  const listener = (event: Event) => {
    const target = (event as CustomEvent<BlockLinkTarget>).detail;
    if (!isBlockLinkTarget(target)) return;
    event.preventDefault();
    const current = ++ticket;
    void host.resolveTarget(target).then(async resolved => {
      if (current !== ticket) return;
      if (!resolved) { host.onMissing(target); return; }
      const api = await host.openNote(resolved.noteId);
      if (current !== ticket) return;
      const focused = await api.focusBlock(resolved.blockId);
      if (current === ticket && !focused) host.onMissing(target);
    }).catch(error => { if (current === ticket) host.onError(error); });
  };
  const unlisten = registerEventEntries([{ target: 'window', type: BLOCK_LINK_OPEN_EVENT, listener }]);
  return () => { ticket++; unlisten(); };
}

/** Markdown remains the authority. The original note is a routing hint; after a
 * move, locate its ID in complete note Markdown. Hosts may replace the scan with
 * an index maintained by backend transactions. Never use title matching. */
export async function resolveBlockLinkOwner(target: BlockLinkTarget, source: {
  readMarkdown(noteId: string): Promise<string | null>;
  listNoteIds(): Promise<readonly string[]>;
  parse(markdown: string): { children: { type: string; value?: unknown }[] };
}): Promise<BlockLinkTarget | null> {
  const contains = async (noteId: string) => {
    const markdown = await source.readMarkdown(noteId);
    if (markdown === null) return false;
    const children = source.parse(markdown).children;
    return children.some((node, index) => node.type === 'html'
      && readBlockMarker(node.value) === target.blockId && children[index + 1]
      && !readBlockMarker(children[index + 1].value));
  };
  if (await contains(target.noteId)) return target;
  let owner: string | null = null;
  for (const noteId of new Set(await source.listNoteIds())) {
    if (noteId === target.noteId || !await contains(noteId)) continue;
    if (owner) throw new Error(`Ambiguous block ID: ${target.blockId}`);
    owner = noteId;
  }
  return owner ? { noteId: owner, blockId: target.blockId } : null;
}
