// Non-destructive `note_review` action for Markdown notes and mindmaps, including
// finding normalization, section quote anchoring, and mindmap node indexing.
import type { Context } from '@deepseek-ai/cordis';
import type {} from '../../../vfs-repos/api.ts';
import type { ExecutionContext } from '../../../../kernel/agent-api.ts';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import { notesLog } from '../../repository/log.ts';
import { noteReviewRepository } from '../../repository/review.ts';
import { getMindmapScopePlacement, isHiddenSystemTitle } from '../../repository/scope-guard.ts';
import { resolveMarkdownSectionOffsets } from '../canvas-commands.ts';
import {
  expectedNoteRevision,
  firstStringArg,
  stringArg,
  toolErrorText,
  trimmedStringArg,
  type Args,
} from './args.ts';
import {
  companionCanvasNoteId,
  loadScopedNoteWithContent,
  type ResolvedCanvasTurnScope,
} from './scope-and-watch.ts';

interface NormalizedReviewFindingInput {
  readonly id: string;
  readonly severity: 'error' | 'warning' | 'suggestion';
  readonly blockId: string | null;
  readonly section: string | null;
  readonly quotedText: string | null;
  readonly nodeId: string | null;
  readonly explanation: string;
  readonly suggestedReplacement: string | null;
}

interface IndexedMindmapNode {
  readonly id: string;
  readonly text: string;
  readonly ancestry: readonly { readonly id: string; readonly text: string }[];
}

export function normalizeReviewFindingInput(
  raw: unknown,
  index: number,
  targetKind: 'note' | 'mindmap',
): NormalizedReviewFindingInput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`findings[${index}] 必须是对象`);
  }
  const obj = raw as Record<string, unknown>;
  const id = trimmedStringArg(obj, 'id') ?? `finding_${index + 1}`;
  const sevRaw = typeof obj.severity === 'string' ? rustTrim(obj.severity).toLowerCase() : 'error';
  const severity: 'error' | 'warning' | 'suggestion' = sevRaw === 'warning' || sevRaw === 'suggestion'
    ? sevRaw
    : 'error';
  const explanation = trimmedStringArg(obj, 'explanation');
  if (explanation === null) {
    throw new Error(`findings[${index}] 缺少必需字段: explanation`);
  }
  const blockId = trimmedStringArg(obj, 'block_id', 'blockId');
  const section = trimmedStringArg(obj, 'section');
  const quotedRaw = firstStringArg(obj, 'quoted_text', 'quotedText');
  const quotedText = quotedRaw !== null && quotedRaw.length > 0 ? quotedRaw : null;
  const nodeId = trimmedStringArg(obj, 'node_id', 'nodeId');
  const suggestedReplacement = firstStringArg(obj, 'suggested_replacement', 'suggestedReplacement');

  if (targetKind === 'mindmap' && nodeId === null && quotedText === null) {
    throw new Error(`findings[${index}] 审阅思维导图时必须提供 node_id 或 quoted_text`);
  }
  if (targetKind === 'note' && quotedText === null && blockId === null && section === null) {
    throw new Error(`findings[${index}] 审阅笔记时必须提供 quoted_text、block_id 或 section 之一`);
  }
  return {
    id,
    severity,
    blockId,
    section,
    quotedText,
    nodeId,
    explanation,
    suggestedReplacement,
  };
}

export function indexMindmapNodesForReview(rawContent: string): Map<string, IndexedMindmapNode> {
  const index = new Map<string, IndexedMindmapNode>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (error) {
    notesLog.warn(`[CanvasToolExecutor] Failed to parse mindmap JSON during review: ${toolErrorText(error)}`);
    return index;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return index;
  }
  const root = (parsed as Record<string, unknown>).root;
  const walk = (
    node: unknown,
    depth: number,
    ancestry: readonly { readonly id: string; readonly text: string }[],
  ): void => {
    if (depth > 100 || index.size >= 10_000 || node === null || typeof node !== 'object' || Array.isArray(node)) {
      return;
    }
    const obj = node as Record<string, unknown>;
    const id = typeof obj.id === 'string' && rustTrim(obj.id).length > 0 ? rustTrim(obj.id) : '';
    const text = typeof obj.text === 'string' ? obj.text : '';
    const boundedAncestry = ancestry.length <= 8
      ? ancestry
      : [ancestry[0]!, ...ancestry.slice(-7)];
    if (id.length > 0 && !index.has(id)) {
      index.set(id, { id, text, ancestry: boundedAncestry });
    }
    const nextAncestry = id.length > 0 ? [...ancestry, { id, text }] : ancestry;
    const children = Array.isArray(obj.children) ? obj.children : [];
    for (const child of children) {
      walk(child, depth + 1, nextAncestry);
    }
  };
  walk(root, 0, []);
  return index;
}

type MarkdownSectionOffsets = NonNullable<ReturnType<typeof resolveMarkdownSectionOffsets>>;

function locateQuoteWithinSectionOffsets(
  markdown: string,
  offsets: MarkdownSectionOffsets,
  quotedText: string,
): { start: number; end: number } | null {
  const bodySlice = markdown.slice(offsets.bodyStart, offsets.end);
  const bodyLocalIdx = bodySlice.indexOf(quotedText);
  if (bodyLocalIdx >= 0) {
    const start = offsets.bodyStart + bodyLocalIdx;
    return { start, end: start + quotedText.length };
  }
  if (rustTrim(quotedText).startsWith('#')) {
    const fullSlice = markdown.slice(offsets.headingStart, offsets.end);
    const fullLocalIdx = fullSlice.indexOf(quotedText);
    if (fullLocalIdx >= 0) {
      const start = offsets.headingStart + fullLocalIdx;
      return { start, end: start + quotedText.length };
    }
  }
  return null;
}

/**
 * Locates `quotedText` within `markdown`, optionally scoped to `section`.
 * When `quotedText` starts with `#`, falls back from section body to the full section slice
 * (including its heading line).
 */
export function locateQuoteRangeInMarkdown(
  markdown: string,
  section: string | null,
  quotedText: string,
): { start: number; end: number } | null {
  if (section === null) {
    const idx = markdown.indexOf(quotedText);
    return idx >= 0 ? { start: idx, end: idx + quotedText.length } : null;
  }
  const offsets = resolveMarkdownSectionOffsets(markdown, section);
  if (offsets === null) return null;
  return locateQuoteWithinSectionOffsets(markdown, offsets, quotedText);
}

function reviewNote(
  conn: SqlExecutor,
  targetId: string,
  parsedFindings: readonly NormalizedReviewFindingInput[],
  expectedRevision: string | null,
  summary: string | null,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  const [note, body] = loadScopedNoteWithContent(conn, targetId, scope, true);
  const baselineOutdated = expectedRevision !== null && expectedRevision !== note.updatedAt;
  let candidateMarkdown = body;
  let appliedSuggestionCount = 0;

  const resolvedFindings = parsedFindings.map((finding) => {
    const sectionOffsets = finding.section !== null
      ? resolveMarkdownSectionOffsets(body, finding.section)
      : null;
    const sectionMatched = finding.section === null || sectionOffsets !== null;
    const matchRange = finding.quotedText !== null
      ? (finding.section === null
        ? locateQuoteRangeInMarkdown(body, null, finding.quotedText)
        : (sectionOffsets !== null
          ? locateQuoteWithinSectionOffsets(body, sectionOffsets, finding.quotedText)
          : null))
      : null;
    const quoteOffset = matchRange !== null ? matchRange.start : -1;
    const anchorMatched = finding.quotedText !== null ? quoteOffset >= 0 : sectionMatched;

    if (
      !baselineOutdated
      && anchorMatched
      && finding.quotedText !== null
      && finding.suggestedReplacement !== null
    ) {
      const candidateRange = appliedSuggestionCount === 0
        ? matchRange
        : locateQuoteRangeInMarkdown(candidateMarkdown, finding.section, finding.quotedText);
      if (candidateRange !== null) {
        candidateMarkdown = candidateMarkdown.slice(0, candidateRange.start)
          + finding.suggestedReplacement
          + candidateMarkdown.slice(candidateRange.end);
        appliedSuggestionCount += 1;
      }
    }

    return {
      id: finding.id,
      severity: finding.severity,
      ...(finding.blockId !== null ? { blockId: finding.blockId } : {}),
      ...(finding.section !== null ? { section: finding.section } : {}),
      ...(finding.quotedText !== null ? { quotedText: finding.quotedText } : {}),
      explanation: finding.explanation,
      ...(finding.suggestedReplacement !== null ? { suggestedReplacement: finding.suggestedReplacement } : {}),
      anchorMatched,
      ...(quoteOffset >= 0 ? { offset: quoteOffset } : {}),
      canApplySuggestion: !baselineOutdated && anchorMatched && finding.suggestedReplacement !== null,
    };
  });

  return {
    success: true,
    nonDestructive: true,
    sourcePreserved: true,
    targetKind: 'note',
    targetId: note.id,
    noteId: note.id,
    title: note.title,
    baselineRevision: expectedRevision ?? note.updatedAt,
    currentRevision: note.updatedAt,
    baselineOutdated,
    rereadRecommended: baselineOutdated,
    ...(baselineOutdated ? {
      rereadHint: '原笔记版本已更新，审阅意见与原句引用仍已完整保留；如需采纳修改建议，请先调用 note_read 重新读取最新内容。',
    } : {}),
    summary,
    findingCount: resolvedFindings.length,
    findings: resolvedFindings,
    ...(!baselineOutdated && appliedSuggestionCount > 0 ? { candidateMarkdown } : {}),
  };
}

function reviewMindmap(
  conn: SqlExecutor,
  targetId: string,
  parsedFindings: readonly NormalizedReviewFindingInput[],
  expectedRevision: string | null,
  summary: string | null,
  ctx: ExecutionContext,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  const mapPlacement = getMindmapScopePlacement(conn, targetId);
  if (mapPlacement.exists) {
    if (
      isHiddenSystemTitle(mapPlacement.title)
      || (mapPlacement.folderId !== null && scope.excludedFolderIds.has(mapPlacement.folderId))
    ) {
      throw new Error(`思维导图不存在或已被删除: ${targetId}`);
    }
    if (
      scope.allowedFolderIds !== null
      && !(
        (mapPlacement.folderId !== null && scope.allowedFolderIds.has(mapPlacement.folderId))
        || scope.mountedResourceIds.has(targetId)
        || (mapPlacement.resourceId !== null && scope.mountedResourceIds.has(mapPlacement.resourceId))
      )
    ) {
      throw new Error(`思维导图不存在或已被删除: ${targetId}`);
    }
  } else if (scope.allowedFolderIds !== null && !scope.mountedResourceIds.has(targetId)) {
    throw new Error(`思维导图不存在或已被删除: ${targetId}`);
  }

  const services = (ctx as ExecutionContext & { services?: Context }).services;
  const vfsMindmaps = services?.get('vfsRepo')?.mindmaps;
  let mapSnapshot: { id: string; title: string; updatedAt: string; content: string } | null = null;
  if (vfsMindmaps) {
    const meta = vfsMindmaps.getMindmap(conn, targetId);
    const raw = meta && meta.deletedAt === undefined ? vfsMindmaps.getMindmapContent(conn, targetId) : null;
    if (meta && meta.deletedAt === undefined && raw !== null) {
      mapSnapshot = { id: meta.id, title: meta.title, updatedAt: meta.updatedAt, content: raw };
    }
  } else {
    mapSnapshot = noteReviewRepository.readMindmapForReview(conn, targetId);
  }
  if (mapSnapshot === null || isHiddenSystemTitle(mapSnapshot.title)) {
    throw new Error(`思维导图不存在或已被删除: ${targetId}`);
  }

  const nodeIndex = indexMindmapNodesForReview(mapSnapshot.content);
  const baselineOutdated = expectedRevision !== null && expectedRevision !== mapSnapshot.updatedAt;
  const resolvedFindings = parsedFindings.map((finding) => {
    let matchedNode = finding.nodeId !== null ? (nodeIndex.get(finding.nodeId) ?? null) : null;
    if (matchedNode === null && finding.quotedText !== null) {
      const textMatches = [...nodeIndex.values()].filter((node) => node.text === finding.quotedText);
      if (textMatches.length === 1) {
        matchedNode = textMatches[0]!;
      }
    }
    const effectiveNodeId = matchedNode?.id ?? finding.nodeId;
    const nodeFound = matchedNode !== null;
    return {
      id: finding.id,
      severity: finding.severity,
      ...(effectiveNodeId !== null ? { nodeId: effectiveNodeId } : {}),
      nodeFound,
      ...(matchedNode !== null ? {
        originalNodeText: matchedNode.text,
        ancestry: matchedNode.ancestry,
      } : {}),
      ...(finding.quotedText !== null ? { quotedText: finding.quotedText } : {}),
      explanation: finding.explanation,
      ...(finding.suggestedReplacement !== null ? { suggestedReplacement: finding.suggestedReplacement } : {}),
      canApplySuggestion: !baselineOutdated && nodeFound && finding.suggestedReplacement !== null,
    };
  });

  return {
    success: true,
    nonDestructive: true,
    sourcePreserved: true,
    targetKind: 'mindmap',
    targetId: mapSnapshot.id,
    mindmapId: mapSnapshot.id,
    title: mapSnapshot.title,
    baselineRevision: expectedRevision ?? mapSnapshot.updatedAt,
    currentRevision: mapSnapshot.updatedAt,
    baselineOutdated,
    rereadRecommended: baselineOutdated,
    ...(baselineOutdated ? {
      rereadHint: '思维导图在审阅期间已更新，审阅批注仍完整保留；在应用节点修改建议前请先重新读取最新导图版本。',
    } : {}),
    summary,
    findingCount: resolvedFindings.length,
    findings: resolvedFindings,
  };
}

export function executeNoteReview(
  conn: SqlExecutor,
  args: Args,
  ctx: ExecutionContext,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  const rawKind = firstStringArg(args, 'target_kind', 'targetKind');
  const explicitMindmapId = firstStringArg(args, 'mindmap_id', 'mindmapId');
  let targetKind: 'note' | 'mindmap';
  if (rawKind === 'mindmap' || (rawKind === null && explicitMindmapId !== null)) {
    targetKind = 'mindmap';
  } else if (rawKind === 'note' || rawKind === null) {
    targetKind = 'note';
  } else {
    throw new Error(`不支持的审阅目标类型: ${rawKind}`);
  }

  const inferredNoteId = companionCanvasNoteId(ctx);
  const rawTargetId = firstStringArg(args, 'target_id', 'targetId')
    ?? (targetKind === 'mindmap'
      ? explicitMindmapId
      : (firstStringArg(args, 'note_id', 'noteId') ?? (inferredNoteId !== '' ? inferredNoteId : null)));
  const targetId = rawTargetId !== null ? rustTrim(rawTargetId) : '';
  if (targetId.length === 0) {
    throw new Error(targetKind === 'mindmap'
      ? '审阅思维导图缺少必需参数: target_id（或 mindmap_id）'
      : 'Canvas 工具缺少必需参数: noteId（请确保已选择笔记或在工具参数中指定）');
  }

  const rawFindings = args.findings;
  if (!Array.isArray(rawFindings) || rawFindings.length === 0) {
    throw new Error('缺少必需参数: findings（至少提供一条审阅意见）');
  }
  if (rawFindings.length > 50) {
    throw new Error('单次审阅最多包含 50 条 findings');
  }

  const parsedFindings = rawFindings.map((entry, index) => normalizeReviewFindingInput(entry, index, targetKind));
  const expectedRevision = expectedNoteRevision(args);
  const summaryRaw = stringArg(args, 'summary');
  const summary = summaryRaw !== null && rustTrim(summaryRaw).length > 0 ? rustTrim(summaryRaw) : null;

  if (targetKind === 'note') {
    return reviewNote(conn, targetId, parsedFindings, expectedRevision, summary, scope);
  }
  return reviewMindmap(conn, targetId, parsedFindings, expectedRevision, summary, ctx, scope);
}
