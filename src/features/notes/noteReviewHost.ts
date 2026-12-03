import { invoke } from '@tauri-apps/api/core';
import { editorViewCtx, parserCtx, serializerCtx } from '@milkdown/kit/core';
import { EditorState } from '@milkdown/prose/state';
import { diffChars } from 'diff';
import type { FullDocumentSearchApi, FullDocumentSnapshot } from './fullDocument';
import type { AIReviewScope } from './officialDiffContract';
import type { NoteLeaseAuth } from './noteHostCoordinator';
import { noteHostError } from './noteHostErrors';

/** Map a serializer probe's UTF-16 boundary back through context-dependent Markdown
 * escaping. The probe lives only in an immutable PM document, never in the view. */
function sourceOffset(source: string, probed: string, marker: string): number {
  const at = probed.indexOf(marker);
  if (at < 0 || probed.indexOf(marker, at + marker.length) !== -1) throw new Error(noteHostError('range_unresolved', '无法精确定位所选范围。'));
  const without = probed.slice(0, at) + probed.slice(at + marker.length);
  let from = 0, to = 0;
  for (const part of diffChars(without, source)) {
    if (part.added) { to += part.value.length; continue; }
    if (from + part.value.length >= at) return to + (part.removed ? 0 : at - from);
    from += part.value.length;
    if (!part.removed) to += part.value.length;
  }
  return source.length;
}

export function resolveNoteReviewScope(api: FullDocumentSearchApi, kind: AIReviewScope['kind']): AIReviewScope {
  return resolveScope(api, kind);
}

/** Shared UTF-16 mapping for a remembered template bookmark, including a caret. */
export function resolveNoteMarkdownRange(api: FullDocumentSearchApi, range: { from: number; to: number }): AIReviewScope {
  return resolveScope(api, 'selection', range);
}

function resolveScope(api: FullDocumentSearchApi, kind: AIReviewScope['kind'], range?: { from: number; to: number }): AIReviewScope {
  const baseline = api.getFullDocument();
  if (kind === 'page') return { kind, from: 0, to: baseline.markdown.length, baseline };
  const crepe = api.getCrepe();
  if (!crepe) throw new Error(noteHostError('editor_not_ready', '笔记编辑器尚未就绪。'));
  return crepe.editor.action(ctx => {
    const view = ctx.get(editorViewCtx);
    const doc = api.isDocumentWindowed?.() ? ctx.get(parserCtx)(baseline.markdown) : view.state.doc;
    if (!doc) throw new Error(noteHostError('full_read_failed', '无法读取完整笔记。'));
    const serialize = ctx.get(serializerCtx);
    const marker = `DSSCOPE${crypto.randomUUID().replace(/-/g, '')}`;
    const boundary = (pos: number, root = false, end = false) => {
      if (pos === 0) return 0;
      if (pos === doc.content.size) return baseline.markdown.length;
      const tr = EditorState.create({ doc }).tr;
      if (root) tr.insert(pos, doc.type.schema.nodes.paragraph.create(null, doc.type.schema.text(marker)));
      else {
        const resolved = doc.resolve(pos);
        const neighbor = end ? resolved.nodeBefore : resolved.nodeAfter;
        tr.insert(pos, doc.type.schema.text(marker, neighbor?.isInline ? neighbor.marks : resolved.marks()));
      }
      return sourceOffset(baseline.markdown, serialize(tr.doc), marker);
    };
    const selection = range ? { ...range, empty: range.from === range.to,
      $from: doc.resolve(range.from), $to: doc.resolve(range.to) } : view.state.selection;
    if (kind === 'selection') {
      if (selection.empty && !range) throw new Error(noteHostError('select_text_first', '请先在笔记中选择文本。'));
      const from = boundary(selection.from, selection.$from.depth === 0);
      const to = selection.empty ? from : boundary(selection.to, selection.$to.depth === 0, true);
      if (to < from || (to === from && !selection.empty)) throw new Error(noteHostError('range_unresolved', '无法精确定位所选范围。'));
      return { kind, from, to, baseline };
    }
    const roots: Array<{ pos: number; end: number; heading: number | null }> = [];
    doc.forEach((node, pos) => roots.push({ pos, end: pos + node.nodeSize,
      heading: node.type.name === 'heading' ? Number(node.attrs.level) : null }));
    let index = roots.findIndex(root => selection.from >= root.pos && selection.from < root.end);
    if (index < 0) index = roots.length - 1;
    let end = index + 1;
    if (kind === 'section') {
      while (index > 0 && roots[index].heading === null) index--;
      const level = roots[index]?.heading;
      end = index + 1;
      while (end < roots.length && (roots[end].heading === null || (level !== null && roots[end].heading! > level))) end++;
    }
    return { kind, from: boundary(roots[index]?.pos ?? 0, true),
      to: boundary(roots[end]?.pos ?? doc.content.size, true), baseline };
  });
}

export interface ReviewSaveAsResponse { noteId: string; revision: number; markdown: string; updatedAt: string }
export interface SaveReviewAsOptions {
  /** Optional source note storage token validated separately from the saved copy's `expectedUpdatedAt`. */
  expectedSourceUpdatedAt?: string | null;
}
export interface SourceBaselineCheckResult {
  valid: boolean;
  reason?: 'note_mismatch' | 'revision_changed' | 'updated_at_changed' | 'markdown_changed';
}
export function validateReviewSourceBaseline(
  current: FullDocumentSnapshot & { updatedAt?: string | null },
  expectedBaseline: FullDocumentSnapshot & { updatedAt?: string | null },
): SourceBaselineCheckResult {
  if (current.noteId !== expectedBaseline.noteId) {
    return { valid: false, reason: 'note_mismatch' };
  }
  if (
    typeof expectedBaseline.updatedAt === 'string'
    && expectedBaseline.updatedAt.length > 0
    && typeof current.updatedAt === 'string'
    && current.updatedAt.length > 0
    && current.updatedAt !== expectedBaseline.updatedAt
  ) {
    return { valid: false, reason: 'updated_at_changed' };
  }
  if (current.revision !== expectedBaseline.revision) {
    return { valid: false, reason: 'revision_changed' };
  }
  if (current.markdown !== expectedBaseline.markdown) {
    return { valid: false, reason: 'markdown_changed' };
  }
  return { valid: true };
}
export type MindmapReviewApplyResult =
  | { applied: true }
  | { applied: false; reason: 'stale_revision' | 'node_not_found' | 'empty_replacement' };
export function applyMindmapReviewSuggestion(params: {
  mindmapId: string;
  expectedUpdatedAt: string;
  currentUpdatedAt: string;
  nodeId: string;
  suggestedReplacement: string;
  updateNodeText: (nodeId: string, nextText: string) => boolean;
}): MindmapReviewApplyResult {
  const cleanExpected = params.expectedUpdatedAt.trim();
  const cleanCurrent = params.currentUpdatedAt.trim();
  if (!cleanExpected || cleanExpected !== cleanCurrent) {
    return { applied: false, reason: 'stale_revision' };
  }
  if (!params.suggestedReplacement.trim()) {
    return { applied: false, reason: 'empty_replacement' };
  }
  const ok = params.updateNodeText(params.nodeId, params.suggestedReplacement);
  return ok ? { applied: true } : { applied: false, reason: 'node_not_found' };
}
/** Backend owns operation idempotency and CAS; no create-note fallback. */
export async function saveReviewAs(
  markdown: string,
  operationId: string,
  sourceNoteId: string,
  _title: string,
  baseline?: FullDocumentSnapshot | ReviewSaveAsResponse,
  lease?: NoteLeaseAuth,
  options?: SaveReviewAsOptions,
): Promise<ReviewSaveAsResponse> {
  // `baseline` on subsequent saves belongs to the saved copy, never the source note.
  // If a caller mistakenly passes the source note snapshot (`noteId === sourceNoteId`),
  // reject instead of forwarding the source's revision as the copy's `expectedUpdatedAt`.
  if (baseline && baseline.noteId === sourceNoteId) {
    throw new Error(
      noteHostError(
        'review_copy_baseline_is_source',
        '另存更新基线必须指向已创建的审阅副本，原笔记版本请通过源基线单独校验。',
      ),
    );
  }
  const expectedUpdatedAt = (baseline as Partial<ReviewSaveAsResponse> | undefined)?.updatedAt;
  if (baseline && !expectedUpdatedAt) {
    throw new Error(noteHostError('review_copy_missing_version', '审阅副本缺少原保存版本，请重新审阅后另存。'));
  }
  const expectedSourceUpdatedAt = options?.expectedSourceUpdatedAt?.trim() || undefined;
  const result = await invoke<ReviewSaveAsResponse>('notes_review_save_as', {
    operationId,
    sourceNoteId,
    markdown,
    expectedUpdatedAt: expectedUpdatedAt ?? null,
    capabilities: ['ds-columns-v1'],
    ...(expectedSourceUpdatedAt ? { expectedSourceUpdatedAt } : {}),
    ...(lease ? { lease } : {}),
  });
  if (!result?.noteId || !Number.isInteger(result.revision) || typeof result.markdown !== 'string' || !result.updatedAt) {
    throw new Error(noteHostError('save_as_unconfirmed', '另存笔记未得到持久化确认。'));
  }
  return result;
}
