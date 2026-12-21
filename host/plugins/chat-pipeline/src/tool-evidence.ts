/** Project a copy for one delivery. The persisted UI receipt is never an access grant. */
import type { Context } from '@deepseek-ai/cordis';
import type { StudyContextResolution, ToolResultInfo } from '../../chat/api.ts';
import { DEFAULT_TOOL_RESULT_CHAR_BUDGET, preBudgetOutput } from '../../../kernel/agent-api.ts';
import { canonicalToolName as local } from './authority-mode.ts';
import type { LegacyChatMessage } from './microcompact.ts';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined;
const searches = new Set(['rag_search', 'unified_search', 'multimodal_search']);
const lists = new Set(['resource_list', 'resource_search']);
const study = new Set(['study_evidence', 'study_publish']);
const memoryTool = (name: string) => name.startsWith('memory_') || name.startsWith('learner_profile_');

export function needsToolEvidence(name: string): boolean {
  const tool = local(name);
  return searches.has(tool) || lists.has(tool) || study.has(tool) || memoryTool(tool)
    || ['resource_read', 'folder_list', 'tool_pack', 'ptc_run'].includes(tool);
}

export const RECHECK_TOOL = '本次未提供旧资料。请按当前权限重新读取所需来源，核对版本后再引用。';
// Keep the two status flags without forwarding service diagnostics or query data.
function rankingStatus(value: unknown) {
  const status = object(value);
  return typeof status?.requested === 'boolean' && typeof status.applied === 'boolean'
    ? { rerank: { requested: status.requested, applied: status.applied } } : {};
}

const withheld = { requiresReread: true, message: RECHECK_TOOL };
type Revision = { resourceId: string; revision: string; sourceId?: string };
type MemoryKind = 'read' | 'source' | 'study' | 'current';
export interface EvidenceAuthority {
  verifyPayload(row: ObjectValue): boolean;
  current(sessionId: string, resourceId: string, initial?: StudyContextResolution | null): Revision | null;
  memory(sessionId: string, kind: MemoryKind, data: unknown, initial?: StudyContextResolution | null): boolean;
}

/** Keep owner lookups live across plugin unloads, delayed model selection and transport retries. */
export function evidenceAuthority(ctx: Context): EvidenceAuthority {
  return {
    verifyPayload: row => ctx.get('vfs')?.evidence?.verifyPayload(row) === true,
    current: (session, id, initial) => ctx.get('vfs')?.evidence?.current(session, id, initial) ?? null,
    memory(session, kind, data, initial) {
      const provider = ctx.get('memoryProvider');
      if (kind === 'study') return provider?.verifyStudyDelivery?.(session, data) === true;
      if (kind === 'read') return provider?.verifyMemoryReadDelivery?.(session, data) === true;
      if (kind === 'source') return provider?.verifyMemorySourceDelivery?.(session, data) === true;
      const scope = ctx.get('chatRetrievalScope')?.resolveTurnStudyContext?.(ctx.chatSession.database, session);
      return scope?.kind === 'resolved' && ctx.get('memory')?.isPrivacyMode() === false
        && (!initial || (initial.kind === 'resolved' && initial.value.spaceId === scope.value.spaceId
          && initial.value.memoryScope === scope.value.memoryScope));
    },
  };
}

interface ProjectionOptions {
  sessionId: string;
  initial?: StudyContextResolution | null;
  history?: boolean;
  memoryEnabled?: boolean | null;
  authority?: EvidenceAuthority;
}
export interface ToolDelivery {
  messages: LegacyChatMessage[];
  /** Synchronous host callback only. Never serialize this into the provider body. */
  isCurrent?: () => boolean;
}

/**
 * Generic budgeting may shorten individual fields, breaking the receipt for an
 * otherwise valid hit. Select complete bound rows from the host-only original
 * within the same budget. Never pass through the generic JSON preview.
 */
export function budgetEvidenceRows(result: ToolResultInfo): ToolResultInfo {
  const name = local(result.toolName);
  const key = searches.has(name) ? 'sources' : lists.has(name) ? 'items' : null;
  if (!key) return result;
  const original = preBudgetOutput(result);
  if (original === result.output) return result;
  const source = object(original);
  const rows = source?.[key];
  if (!source || !Array.isArray(rows)) return result;
  const guide = typeof source.citationGuide === 'string' ? source.citationGuide : undefined;
  let remaining = DEFAULT_TOOL_RESULT_CHAR_BUDGET - 512 - JSON.stringify(guide ?? '').length;
  const kept = rows.filter(row => {
    const size = (JSON.stringify(row)?.length ?? 0) + 1;
    if (size > remaining) return false;
    remaining -= size;
    return true;
  });
  return { ...result, output: {
    success: source.success, [key]: kept, count: kept.length, ...rankingStatus(source.rerank),
    ...(guide ? { citationGuide: guide } : {}), ...(kept.length < rows.length ? withheld : {}),
  } };
}

export function projectToolDelivery(messages: LegacyChatMessage[], options: ProjectionOptions): ToolDelivery {
  const { authority, sessionId, initial, history, memoryEnabled } = options;
  const checked = new Map<string, Revision | null>();
  const accepted = new Map<string, string>();
  const memoryChecks: (() => boolean)[] = [];
  const current = (id: string) => {
    try { return authority?.current(sessionId, id, initial) ?? null; } catch { return null; }
  };
  function valid(row: ObjectValue, sourceId: unknown): boolean {
    const stamp = object(row.evidence);
    const id = stamp?.resourceId;
    if (!stamp || typeof id !== 'string' || !id || typeof stamp.revision !== 'string' || !stamp.revision) return false;
    // A revision describes the source. Bind the exact returned row too,
    // including each distinct excerpt when several hits share that source.
    if (typeof stamp.payloadHash !== 'string' || !stamp.payloadHash) return false;
    try { if (!authority?.verifyPayload(row)) return false; } catch { return false; }
    if (!checked.has(id)) checked.set(id, current(id));
    const now = checked.get(id);
    if (!now || now.resourceId !== id || now.revision !== stamp.revision
      || (typeof sourceId === 'string' && now.sourceId && sourceId !== now.sourceId && sourceId !== id)) return false;
    accepted.set(id, now.revision);
    return true;
  }
  function memory(kind: MemoryKind, data: unknown): boolean {
    if (memoryEnabled === false) return false;
    const check = () => {
      try { return authority?.memory(sessionId, kind, data, initial) === true; } catch { return false; }
    };
    if (!check()) return false;
    memoryChecks.push(check);
    return true;
  }

  function project(tool: string, output: unknown, nested = false): unknown {
    if (!needsToolEvidence(tool)) return output;
    const row = object(output);
    if (row?.requiresReread === true && !searches.has(tool) && !lists.has(tool)) return withheld;
    if (tool === 'memory_read') return memory('read', output) ? output : withheld;
    if (study.has(tool)) return !history && memory('study', output) ? output : withheld;
    if (memoryTool(tool)) return !history && memory('current', output) ? output : withheld;
    if (!row) return withheld;
    if (tool === 'resource_read') {
      const read = { ...row };
      // These fields are added by the loop after the resource owner issues its receipt.
      delete read._auto_retry_attempts;
      if (history) delete read.imageDelivery;
      return valid(read, read.resolvedResourceId) ? read : withheld;
    }
    if (tool === 'folder_list') return history ? withheld : row;
    if (tool === 'ptc_run') {
      // A script can derive arbitrary strings from its subcalls. There is no item-to-output map.
      if (!Array.isArray(row.trace) || row.trace.some(entry => {
        const name = object(entry)?.tool;
        return typeof name !== 'string' || needsToolEvidence(name) || name === 'object_read';
      })) return withheld;
      return row;
    }
    if (tool === 'tool_pack') {
      if (nested || !Array.isArray(row.results)) return withheld;
      const results = row.results.map(item => {
        const value = object(item);
        if (!value || typeof value.tool_name !== 'string') return withheld;
        const name = local(value.tool_name);
        if (!needsToolEvidence(name)) return value;
        return { ...value, output: project(name, value.output, true), error: null };
      });
      return { status: row.status, results, succeeded: row.succeeded, failed: row.failed };
    }
    const search = searches.has(tool);
    const key = search ? 'sources' : 'items';
    const items = row[key];
    if (!Array.isArray(items)) return withheld; // includes the raw JSON preview of a budget-truncated result
    const kept = items.filter(item => {
      const value = object(item);
      if (!value) return false;
      if (search && value.source_type === 'memory') return !history && memory('source', value);
      if (search && value.resourceId != null && object(value.evidence)?.resourceId !== value.resourceId) return false;
      return valid(value, search ? value.sourceId : value.id);
    });
    // Do not spread the original envelope: previews, route failures and page labels can repeat removed data.
    return { success: row.success, [key]: kept, count: kept.length,
      ...(!history && search ? rankingStatus(row.rerank) : {}),
      ...(!history && search && typeof row.citationGuide === 'string' ? { citationGuide: row.citationGuide } : {}),
      ...(kept.length !== items.length || row.requiresReread === true ? withheld : !history && row.imageDelivery ? { imageDelivery: row.imageDelivery } : {}) };
  }

  const calls = new Map<string, { name: string; index: number }>();
  const allowedImages = new Set<string>();
  const projected: LegacyChatMessage[] = [];
  for (const message of messages) {
    const call = message.tool_call;
    if (call) {
      const name = local(message.evidenceTool ?? call.tool_name);
      calls.set(call.id, { name, index: projected.length });
      // Free-form queries, scripts and publication proposals can themselves quote retired text.
      // Results have evidence. Arguments do not, even when all result rows are still current.
      if (history && needsToolEvidence(name)) {
        projected.push({ ...message, tool_call: { ...call, args_json: {} } });
        continue;
      }
    }
    const meta = object(message.metadata);
    if (meta?.kind === 'retrieval_page_images') {
      const deliveries = meta.deliveries;
      if (!Array.isArray(deliveries) || !deliveries.length
        || !deliveries.every(entry => allowedImages.has(String(object(entry)?.toolCallId)))) continue;
    }
    const result = message.tool_result;
    const origin = result && calls.get(result.call_id);
    const tool = local(message.evidenceTool ?? origin?.name ?? '');
    if (!result || !needsToolEvidence(tool) || meta?.microcompacted === true) {
      projected.push(message);
      continue;
    }
    const data = project(tool, result.data_json);
    const record = object(data);
    const partialPack = tool === 'tool_pack' && Array.isArray(record?.results)
      && record.results.some(value => object(value)?.requiresReread || object(object(value)?.output)?.requiresReread);
    if (origin && (record?.requiresReread || partialPack || !result.ok)) {
      const assistant = projected[origin.index];
      if (assistant?.tool_call) {
        projected[origin.index] = { ...assistant, tool_call: { ...assistant.tool_call, args_json: {} } };
      }
    }
    if (record?.requiresReread !== true && result.ok && (tool === 'resource_read'
      || (searches.has(tool) && Array.isArray(record?.sources) && record.sources.length > 0))) {
      allowedImages.add(result.call_id);
    } else allowedImages.delete(result.call_id);
    projected.push({ ...message, content: JSON.stringify(data) ?? '', multimodal_content: null,
      image_base64: null, doc_attachments: null, tool_result: { call_id: result.call_id, ok: result.ok,
        error: result.ok ? null : RECHECK_TOOL, data_json: data, error_details: null, usage: null, citations: null } });
  }
  if (!accepted.size && !memoryChecks.length) {
    const unchanged = projected.length === messages.length && projected.every((message, index) => message === messages[index]);
    return { messages: unchanged ? messages : projected };
  }
  return { messages: projected, isCurrent() {
    for (const [id, revision] of accepted) {
      const now = current(id);
      if (!now || now.resourceId !== id || now.revision !== revision) return false;
    }
    return memoryChecks.every(check => check());
  } };
}

/** Legacy summaries and split flush segments have no per-row provenance. Check the source
 * blocks, not the serialized segment, whose first bytes can be in the middle of a JSON string. */
type ToolBlock = { toolName?: string | null; type: string };
export function protectedBlock(block: ToolBlock): boolean {
  return needsToolEvidence(block.toolName ?? block.type)
    || (!block.toolName && ['rag', 'memory'].includes(block.type));
}
export function hasProtectedTool(blocks: Iterable<readonly ToolBlock[]>): boolean {
  for (const batch of blocks) {
    if (batch.some(protectedBlock)) return true;
  }
  return false;
}
export function filteredSummary(output: unknown): boolean {
  return object(output)?.toolEvidenceFiltered === true;
}
