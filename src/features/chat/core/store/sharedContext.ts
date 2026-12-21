import type { Block } from '../types/block';
import type { SharedContext, SourceInfo } from '../types/message';
import type { BackendMessageForRestore } from '../types/store';

// Legacy message sources, the corresponding wire fields, and the persisted block type.
const retrievals = [
  ['rag', 'ragSources', 'ragBlockId', 'rag'],
  ['memory', 'memorySources', 'memoryBlockId', 'memory'],
  ['graph', 'graphSources', 'graphBlockId', 'graph'],
  ['webSearch', 'webSearchSources', 'webSearchBlockId', 'web_search'],
  ['multimodal', 'multimodalSources', 'multimodalBlockId', 'multimodal_rag'],
] as const;

export function sharedBlockIds(context?: SharedContext): string[] {
  if (!context) return [];
  return retrievals.map(([, , key]) => context[key]).filter((id): id is string => !!id);
}

/** A shared block may also appear in a version's historical block list.
 * Keep its timeline entry, but resolve its citations through the shared panel. */
export function isSharedSourceBlock(block: Block, context: SharedContext): boolean {
  return retrievals.some(([, key, id, type]) =>
    block.type === type && block.id === context[id] && (block.status !== 'success' || !!context[key]?.length));
}

export function privateSourceBlocks(blocks: Block[], context?: SharedContext): Block[] {
  if (!context) return blocks;
  return blocks.filter(block => !isSharedSourceBlock(block, context));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sources(value: unknown): SourceInfo[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map(source => ({
    // Older blocks may carry citation locators directly on the row.
    ...source,
    title: typeof source.title === 'string' ? source.title : undefined,
    snippet: typeof source.snippet === 'string' ? source.snippet : undefined,
    url: typeof source.url === 'string' ? source.url : undefined,
    score: typeof source.score === 'number' ? source.score : undefined,
    metadata: isRecord(source.metadata) ? source.metadata : undefined,
  }));
}

function blockSources(block: Block): SourceInfo[] {
  if (block.citations?.length) return sources(block.citations);
  const output = block.toolOutput;
  if (!isRecord(output)) return sources(output);
  return sources(output.citations ?? output.items ?? output.sources ?? output.results);
}

/** Match the host retry fallback. Only explicit same-message retrieval references
 * may supply missing arrays. In particular, message.blockIds can contain the
 * private tools of every answer in the conversation turn. */
export function restoreSharedContext(
  message: BackendMessageForRestore,
  blocks: ReadonlyMap<string, Block>,
): SharedContext | undefined {
  const raw = message.sharedContext;
  const legacy = message.variants?.length && raw == null ? message._meta?.sources : undefined;
  if (!raw && !legacy) return undefined;
  const context: SharedContext = {};
  for (const [legacyKey, sourceKey, idKey, type] of retrievals) {
    const id = raw?.[idKey];
    const block = typeof id === 'string' && id.trim() ? blocks.get(id) : undefined;
    let rows = sources(raw?.[sourceKey] ?? legacy?.[legacyKey]);
    if (block?.messageId === message.id) {
      context[idKey] = block.id;
      if (!rows.length && block.status === 'success' && block.type === type) {
        rows = blockSources(block);
      }
    }
    if (rows.length) context[sourceKey] = rows;
  }
  return context;
}
