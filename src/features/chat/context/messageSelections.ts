import type { ChatStore } from '../core/types/store';
import type { SelectionRefData } from './selectionRef';
import { createXmlTextBlock, type ContextRef } from './types';
import { selectionAnchor } from '@/dstu/selectionAnchor';
import { formatPageList, type SelectedPdfPagesContextSnapshot } from '@/shared/selection/selectionRefData';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { resourceStoreApi } from '../resources';

/** Bind to this turn only. Never search earlier turns for a similar title, page or quote. */
export function getMessageSelections(
  { messageMap, messageOrder }: Pick<ChatStore, 'messageMap' | 'messageOrder'>,
  messageId: string,
): ContextRef[] {
  const current = messageMap.get(messageId);
  if (!current) return [];
  let user = current;
  if (current.role === 'assistant') {
    const index = messageOrder.indexOf(messageId);
    const source = current.parentId || (index > 0 ? messageOrder[index - 1] : undefined);
    const parent = source ? messageMap.get(source) : undefined;
    if (!parent) return [];
    user = parent;
  }
  if (user.role !== 'user') return [];
  return (user._meta?.contextSnapshot?.userRefs ?? []).filter((ref) => ref.typeId === 'selection');
}

/** Read the exact immutable selection, never substitute an entire document for missing text. */
export async function loadSelection(
  ref: Pick<ContextRef, 'resourceId' | 'hash'>,
): Promise<SelectionRefData | null> {
  return (await readSelection(ref))?.data ?? null;
}

/** Question attachments are distinct from citations asserted in a model answer. */
export async function selectionLinksForNote(refs: readonly ContextRef[]): Promise<string[]> {
  const snapshots = await Promise.all(refs.map(loadSelection));
  const links = new Map<string, string>();
  const add = (uri: string, name?: string) => {
    if (links.has(uri) || typeof name !== 'string') return;
    const label = name.replace(/\s+/g, ' ').trim().replace(/[\\[\]*_`<>]/g, '\\$&');
    if (!label) return;
    const href = uri.replace(/\(/g, '%28').replace(/\)/g, '%29');
    links.set(uri, `- [${label}](${href})`);
  };
  snapshots.forEach((snapshot, index) => {
    if (!snapshot) return;
    const { source, text } = snapshot;
    if (source.anchorUri) {
      const anchor = selectionAnchor(source);
      if (anchor) add(serializeSemanticAnchor(anchor), refs[index].displayName || source.title || source.locator);
      return;
    }
    if (source.kind !== 'pdf' || !source.sourceId) return;
    // Old ranges described min/max only. Never infer that all pages in between were selected.
    const single = /^page:([1-9]\d*)$/.exec(source.locator ?? '');
    const pages = single ? [Number(single[1])] : source.pagesContext && source.pages;
    if (!Array.isArray(pages) || !pages.every(page => Number.isSafeInteger(page) && page > 0)
      || source.locator !== `page:${formatPageList(pages)}`) return;
    for (const page of pages) {
      try {
        const uri = serializeSemanticAnchor({
          kind: 'pdf', resourceId: source.sourceId, page, quote: source.pagesContext ? undefined : text,
        });
        add(uri, `${source.title || 'PDF'} · p.${page}`);
      } catch {
        // A malformed legacy reference must not prevent saving the answer itself.
      }
    }
  });
  return [...links.values()];
}

async function readSelection(ref: Pick<ContextRef, 'resourceId' | 'hash'>) {
  try {
    const resource = await resourceStoreApi.get(ref.resourceId);
    if (!resource?.data || resource.hash !== ref.hash || resource.type !== 'retrieval') return null;
    const data = JSON.parse(resource.data) as SelectionRefData;
    if (typeof data?.text !== 'string' || !data.text.trim() || typeof data.source?.kind !== 'string') return null;
    return { resource, data };
  } catch {
    return null;
  }
}

export async function prepareCliSelections(
  pending: readonly ContextRef[],
  pages?: SelectedPdfPagesContextSnapshot | null,
): Promise<{ refs: ContextRef[]; text: string }> {
  const { selectionDefinition } = await import('./definitions/selection');
  const refs: ContextRef[] = pending
    .filter((ref) => ref.typeId === 'selection' && !ref.autoLoaded)
    .map(({ resourceId, hash, typeId, displayName }) => ({ resourceId, hash, typeId, displayName }));
  if (pages) {
    const { createSelectionRef } = await import('./selectionRef');
    const ref = await createSelectionRef({
      text: pages.text,
      source: {
        kind: 'pdf', pagesContext: true, pages: pages.pages,
        sourceId: pages.sourceId, title: pages.sourceName, locator: pages.locator,
      },
    });
    if (!refs.some((r) => r.resourceId === ref.resourceId)) refs.push(ref);
  }
  const parts = await Promise.all(refs.map(async (ref) => {
    const entry = await readSelection(ref);
    if (!entry) throw new Error('Selection is no longer available');
    const { text, source } = entry.data;
    // Keep the existing CLI page-bundle format. A quote, unlike a page bundle, has a single cite tag.
    if (source.pagesContext) {
      return createXmlTextBlock('study_context', text, {
        source: source.title, locator: source.locator,
      }).text;
    }
    const blocks = selectionDefinition.formatToBlocks(entry.resource);
    return blocks.map((block) => block.type === 'text' ? block.text : '').join('\n');
  }));
  return { refs, text: parts.join('\n\n') };
}
