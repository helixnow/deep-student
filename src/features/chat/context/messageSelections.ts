import type { ChatStore } from '../core/types/store';
import type { SelectionRefData } from './selectionRef';
import { createXmlTextBlock, type ContextRef } from './types';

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

async function readSelection(ref: Pick<ContextRef, 'resourceId' | 'hash'>) {
  try {
    const { resourceStoreApi } = await import('../resources');
    const resource = await resourceStoreApi.get(ref.resourceId);
    if (!resource?.data || resource.hash !== ref.hash || resource.type !== 'retrieval') return null;
    const data = JSON.parse(resource.data) as SelectionRefData;
    if (typeof data?.text !== 'string' || !data.text.trim() || typeof data.source?.kind !== 'string') return null;
    return { resource, data };
  } catch {
    return null;
  }
}

type PageBundle = { sourceId: string; sourceName: string; locator: string; text: string };

export async function prepareCliSelections(
  pending: readonly ContextRef[],
  pages?: PageBundle | null,
): Promise<{ refs: ContextRef[]; text: string }> {
  const { selectionDefinition } = await import('./definitions/selection');
  const refs: ContextRef[] = pending
    .filter((ref) => ref.typeId === 'selection' && !ref.autoLoaded)
    .map(({ resourceId, hash, typeId, displayName }) => ({ resourceId, hash, typeId, displayName }));
  if (pages) {
    const { createSelectionRef } = await import('./selectionRef');
    const ref = await createSelectionRef({
      text: pages.text,
      source: { kind: 'pdf', pagesContext: true, sourceId: pages.sourceId, title: pages.sourceName, locator: pages.locator },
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
