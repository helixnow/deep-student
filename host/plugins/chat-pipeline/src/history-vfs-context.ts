/** pipeline/history.rs:578–712. Resource resolution belongs to L05. */
import type { Context } from '@deepseek-ai/cordis';
import type { ChatMessage } from '../../chat/api.ts';
import type { AgentVfsResolver, VfsContextRefData, VfsResourceRef } from '../../agent-workspace/api.ts';
import { blocksToContent } from '../../agent-workspace/portable.ts';
import type { ResourceLiveReader } from '../../vfs-repos/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';

type Logger = Pick<Context['logger'], 'debug' | 'info' | 'warn'>;
const resourceTypes = ['note', 'textbook', 'exam', 'translation', 'essay', 'image',
  'file', 'retrieval', 'mindmap', 'insightcard'] as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function unitEnum<T extends string>(value: unknown, variants: readonly T[]): T | null {
  if (record(value)) {
    const keys = Object.keys(value);
    if (keys.length !== 1 || value[keys[0]!] !== null) return null;
    value = keys[0];
  }
  return typeof value === 'string' && variants.includes(value as T) ? value as T : null;
}

/** The serde_json::from_str call at history.rs:642; invalid data takes the inline branch. */
export function parseContextRefData(text: string): VfsContextRefData | null {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return null; }
  if (!record(data) || !Array.isArray(data.refs)) return null;
  if (data.truncated !== undefined && typeof data.truncated !== 'boolean') return null;
  if (data.totalCount !== undefined && (typeof data.totalCount !== 'number'
    || !Number.isInteger(data.totalCount) || data.totalCount < 0 || data.totalCount >= 18_446_744_073_709_551_616)) return null;
  const refs: VfsResourceRef[] = [];
  for (const raw of data.refs) {
    if (!record(raw) || typeof raw.sourceId !== 'string' || typeof raw.resourceHash !== 'string'
      || typeof raw.name !== 'string') return null;
    const type = unitEnum(raw.type, resourceTypes);
    if (type === null) return null;
    if ([raw.resourceId, raw.snippet].some(value => value != null && typeof value !== 'string')) return null;
    const ref: VfsResourceRef = { sourceId: raw.sourceId, resourceHash: raw.resourceHash, type, name: raw.name };
    if (raw.resourceId !== undefined) ref.resourceId = raw.resourceId as string | null;
    if (raw.snippet !== undefined) ref.snippet = raw.snippet as string | null;
    if (raw.injectModes != null) {
      if (!record(raw.injectModes)) return null;
      const modes: NonNullable<VfsResourceRef['injectModes']> = {};
      for (const key of ['image', 'pdf'] as const) {
        const input = raw.injectModes[key];
        if (input == null) { if (input === null) modes[key] = null; continue; }
        if (!Array.isArray(input)) return null;
        if (key === 'image') {
          const parsed = input.map(value => unitEnum(value, ['image', 'ocr'] as const));
          if (parsed.some(value => value === null)) return null;
          modes.image = parsed as ('image' | 'ocr')[];
        } else {
          const parsed = input.map(value => unitEnum(value, ['text', 'ocr', 'image'] as const));
          if (parsed.some(value => value === null)) return null;
          modes.pdf = parsed as ('text' | 'ocr' | 'image')[];
        }
      }
      ref.injectModes = modes;
    } else if (raw.injectModes === null) ref.injectModes = null;
    refs.push(ref);
  }
  return { refs, truncated: (data.truncated as boolean | undefined) ?? false,
    totalCount: (data.totalCount as number | undefined) ?? 0 };
}

export interface HistoryContext {
  prefix: string;
  images: string[];
}

type ReadResource = (id: string) => ReturnType<ResourceLiveReader['getLiveResource']> | undefined;

function prepareTurn(message: ChatMessage, read: ReadResource, logger: Logger) {
  const refs = message._meta?.contextSnapshot?.userRefs;
  if (!refs?.length) return null;
  logger.debug(`[ChatV2::pipeline] resolve_history_context_snapshot_v2 for message ${message.id}: ${refs.length} user_refs`);
  const images: string[] = [];
  // The replay skeleton indexes images by their original position. Allocate
  // those positions before looking up live data, including a now-missing
  // container. A file_ref recorded no image bytes for this resource.
  const slots = new Map<string, number[]>();
  const sources = new Set(refs.map(ref => ref.resourceId));
  for (const part of message._meta?.canonicalContent ?? []) {
    if ((part.type !== 'image_ref' && part.type !== 'file_ref')
      || !part.resource_id || !sources.has(part.resource_id)) continue;
    const positions = slots.get(part.resource_id) ?? [];
    slots.set(part.resource_id, positions);
    if (part.type === 'image_ref') {
      positions.push(images.length);
      images.push('');
    }
  }
  const entries = refs.flatMap(ref => {
    const resource = read(ref.resourceId);
    // The outer reference can itself be in the trash. Do not expand it or
    // replay a different resource revision under a historical message ID.
    if (resource === undefined) return [];
    if (resource === null || (ref.hash && resource.hash !== ref.hash)) {
      logger.warn(`[ChatV2::pipeline] Resource not found: ${ref.resourceId}`);
      return [];
    }
    if (resource.data == null) {
      logger.debug(`[ChatV2::pipeline] Resource ${ref.resourceId} has no data`);
      return [];
    }
    const data = parseContextRefData(resource.data);
    const positions = slots.get(ref.resourceId);
    if (data !== null) {
      for (const vfsRef of data.refs) {
        // Modern snapshots remember the composer's modes. Only old records
        // without a layout or explicit choice need the legacy image defaults.
        const modes = ref.injectModes ?? (positions ? vfsRef.injectModes : null);
        if (vfsRef.type === 'image') vfsRef.injectModes = { image: modes?.image ?? ['image'], pdf: null };
        else if (vfsRef.type === 'file' || vfsRef.type === 'textbook') {
          vfsRef.injectModes = { image: null, pdf: modes?.pdf ?? ['text', 'image'] };
        }
      }
    }
    return [{ ref, resource, data, positions }];
  });
  return { message, entries, images };
}

export async function resolveHistoryContextSnapshots(messages: readonly ChatMessage[], conn: SqlExecutor,
  resources: ResourceLiveReader, resolver: AgentVfsResolver, logger: Logger) {
  const read = (id: string) => {
    try { return resources.getLiveResource(conn, id); }
    catch (error) {
      logger.warn(`[ChatV2::pipeline] Failed to get resource ${id}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  // Document parsing can yield while an earlier turn or a sibling container
  // goes into the trash. L05 resolves all inputs against one final live view.
  const turns = messages.map(message => prepareTurn(message, read, logger)).filter(turn => turn !== null);
  const groups = turns.flatMap(turn => turn.entries.flatMap(entry => entry.data ?? []));
  const only = groups.length === 1 ? groups[0] : undefined;
  const single = only && (only.refs.length <= 1 || !turns.some(turn => turn.images.length))
    ? await resolver.resolveContextRefDataToContent(only, true) : null;
  const members = !single && groups.length
    ? await resolver.resolveContextRefDataToMembers({ refs: groups.flatMap(group => group.refs) }, true) : [];
  const result = new Map<string, HistoryContext>();
  let cursor = 0;
  for (const { message, entries, images } of turns) {
    const texts: string[] = [];
    for (const { ref, resource, data, positions } of entries) {
      const start = cursor;
      cursor += data?.refs.length ?? 0;
      if (groups.length) {
        const current = read(ref.resourceId);
        if (!current || current.hash !== resource.hash || current.data !== resource.data) continue;
      }
      if (data !== null) {
        const parts = single ? [single] : data.refs.map((item, i) => blocksToContent(members[start + i]!, item.name));
        let offset = 0;
        for (const [index, content] of parts.entries()) {
          texts.push(...content.textContents);
          if (!positions) {
            images.push(...content.imageBase64List);
            continue;
          }
          const item = data.refs[index];
          if (item?.type === 'image') {
            const modes = item.injectModes?.image;
            if (modes?.length && !modes.includes('image')) continue;
            // Even a missing image occupies its original slot in a folder.
            const slot = positions[offset++];
            if (slot !== undefined) images[slot] = content.imageBase64List[0] ?? '';
          } else {
            for (const image of content.imageBase64List) {
              const slot = positions[offset++];
              if (slot !== undefined) images[slot] = image;
            }
          }
        }
      } else if (ref.typeId === 'note' || ref.typeId === 'translation' || ref.typeId === 'essay') {
        if (resource.data !== '') {
          texts.push(`<injected_context>\n[${resource.metadata?.title ?? ref.typeId}]\n${resource.data}\n</injected_context>`);
        }
      } else {
        logger.debug(`[ChatV2::pipeline] Unknown type_id for resource ${ref.resourceId}: ${ref.typeId}`);
      }
    }
    const resolved = images.filter(Boolean).length;
    if (texts.length !== 0 || resolved !== 0) {
      logger.info(`[ChatV2::pipeline] Resolved ${texts.length} context items and ${resolved} images for message ${message.id}`);
    }
    result.set(message.id, {
      prefix: texts.length === 0 ? '' : `${texts.join('\n\n')}\n\n---\n\n`,
      images: resolved ? images : [],
    });
  }
  return result;
}
