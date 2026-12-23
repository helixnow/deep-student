import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { openQuestionInExam } from '@/events/examQuestionFocus';
import { reviewAnchorLocation } from '@/platform/navigation/reviewAnchorLabels';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import {
  parseSemanticAnchor,
  sanitizeSemanticAnchor,
  serializeSemanticAnchor,
  type SemanticAnchor,
  type SemanticAnchorKind,
} from '@/ui-kernel/contracts/interop';
import {
  formatMediaTimestampShort,
  type ResolvedSprintSourceAnchor,
  type SprintAnchorInput,
  type SprintAnchorRevealResult,
  type SprintAnchorRevealer,
  type SprintCompoundQueueItem,
  type SprintSourceAnchor,
} from './sprintContracts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeAnchorKind(raw: unknown): SemanticAnchorKind | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'pdf') return 'pdf';
  if (lower === 'epub') return 'epub';
  if (lower === 'media' || lower === 'video' || lower === 'audio' || lower === 'bilibili') {
    return 'media';
  }
  if (lower === 'note' || lower === 'markdown') return 'note';
  if (lower === 'mindmap') return 'mindmap';
  if (lower === 'qbank' || lower === 'question' || lower === 'exam') return 'qbank';
  if (lower === 'custom') return 'custom';
  return null;
}

function resolvedFromSemanticAnchor(
  semantic: SemanticAnchor,
  explicitCanonicalUri?: string | null,
): ResolvedSprintSourceAnchor {
  const canonicalUri =
    explicitCanonicalUri && explicitCanonicalUri.startsWith('ds-anchor://v1/')
      ? explicitCanonicalUri
      : serializeSemanticAnchor(semantic);

  return {
    canonicalUri,
    semanticAnchor: semantic,
    kind: semantic.kind,
    resourceId: semantic.resourceId,
    label: semantic.label ?? null,
    page: semantic.kind === 'pdf' ? semantic.page : null,
    startMs: semantic.kind === 'media' ? semantic.startMs : null,
    endMs: semantic.kind === 'media' && semantic.endMs !== undefined ? semantic.endMs : null,
    blockId: semantic.kind === 'note' ? (semantic.blockId ?? null) : null,
    nodeId: semantic.kind === 'mindmap' ? (semantic.nodeId ?? null) : null,
    questionId: semantic.kind === 'qbank' ? (semantic.questionId ?? null) : null,
    quote:
      'quote' in semantic && typeof semantic.quote === 'string' && semantic.quote.length > 0
        ? semantic.quote
        : null,
  };
}

const legacyAnchorKeys = new Map([
  ['p', 'page'], ['ms', 't'], ['startMs', 't'], ['endMs', 'end'],
  ['blockId', 'block'], ['nodeId', 'node'], ['question', 'q'], ['questionId', 'q'],
]);

function validResourceId(id: string): boolean {
  return !!id && id === id.trim() && id !== '.' && !id.includes('..') && !/[\\/]|\p{Cc}/u.test(id);
}

function anchorParams(query: string): URLSearchParams | null {
  // Reject leading `?` (`??...`) so URLSearchParams cannot silently strip it.
  if (query.startsWith('?')) return null;
  // URLSearchParams silently replaces malformed UTF-8 and keeps duplicate keys.
  try {
    decodeURIComponent(query);
  } catch {
    return null;
  }
  const params = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(query)) {
    if (key.startsWith('?')) return null;
    const name = legacyAnchorKeys.get(key) ?? key;
    if (params.has(name) && params.get(name) !== value) return null;
    params.set(name, value);
  }
  for (const name of ['page', 't', 'end']) {
    const raw = params.get(name);
    if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))) return null;
  }
  if (params.has('page') && Number(params.get('page')) < 1) return null;
  if (params.has('end') && Number(params.get('end')) < Number(params.get('t'))) return null;
  if (params.has('rect')) {
    const parts = params.get('rect')!.split(',');
    const [x, y, w, h] = parts.map(Number) as [number, number, number, number];
    if (parts.length !== 4 || parts.some(part => !part.trim() || !Number.isFinite(Number(part)))
      || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.000001 || y + h > 1.000001) return null;
  }
  return params;
}

function parseLegacyDsAnchorUri(uri: string): ResolvedSprintSourceAnchor | null {
  const prefix = 'ds-anchor://v1/';
  if (!uri.startsWith(prefix) || uri.includes('#')) return null;
  const rest = uri.slice(prefix.length);
  const separator = rest.indexOf('?');
  const path = separator < 0 ? rest : rest.slice(0, separator);
  const query = separator < 0 ? '' : rest.slice(separator + 1);
  const segments = path.split('/');
  if (segments.length !== 2) return null;
  try {
    if (!validResourceId(decodeURIComponent(segments[1]!))) return null;
  } catch {
    return null;
  }

  const params = anchorParams(query);
  if (!params) return null;
  // A bare card origin opens at the beginning. Never default a supplied invalid locator.
  const original = new URLSearchParams(query);
  if (segments[0] === 'pdf' && !params.has('page')) params.set('page', '1');
  if (segments[0] === 'media' && !params.has('t')) params.set('t', '0');
  const canonicalUri = params.toString() === original.toString() ? uri : `${prefix}${path}?${params}`;
  const semantic = parseSemanticAnchor(canonicalUri);
  if (!semantic || !validResourceId(semantic.resourceId)) return null;
  const resolved = resolvedFromSemanticAnchor(semantic, canonicalUri);
  return { ...resolved, quote: resolved.quote ?? nullableTrimmed(params.get('quote')) };
}

export function normalizeSprintAnchorInput(
  raw: SprintAnchorInput | unknown,
): ResolvedSprintSourceAnchor | null {
  if (typeof raw === 'string') {
    return parseLegacyDsAnchorUri(raw);
  }
  if (!isRecord(raw)) return null;

  const explicitUri = raw.anchorUri;
  const resolved = typeof explicitUri === 'string' ? parseLegacyDsAnchorUri(explicitUri) : null;
  if (explicitUri != null && !resolved) return null;
  const kind = normalizeAnchorKind(raw.kind);
  const resourceId = raw.resourceId;
  if (!kind || typeof resourceId !== 'string' || !validResourceId(resourceId)) return resolved;
  if (resolved?.semanticAnchor) {
    // The envelope may omit exact locations (PDF crops, media ranges, note blocks).
    // Keep its title and excerpt, but use the link as the authoritative destination.
    if (resolved.kind !== kind || resolved.resourceId !== resourceId) return resolved;
    const mergedLabel = resolved.semanticAnchor.label ?? nullableTrimmed(raw.label) ?? undefined;
    const mergedQuote = ('quote' in resolved.semanticAnchor ? resolved.semanticAnchor.quote : undefined)
      ?? nullableTrimmed(raw.quote) ?? undefined;
    const target = sanitizeSemanticAnchor({
      ...resolved.semanticAnchor,
      ...(mergedLabel ? { label: mergedLabel } : {}),
      ...(mergedQuote ? { quote: mergedQuote } : {}),
    }) ?? resolved.semanticAnchor;
    return {
      ...resolvedFromSemanticAnchor(target, resolved.canonicalUri),
      quote: resolved.quote ?? nullableTrimmed(raw.quote),
    };
  }

  if (kind === 'media') {
    const startMs = raw.startMs == null ? 0 : raw.startMs;
    if (typeof startMs !== 'number' || !Number.isSafeInteger(startMs) || startMs < 0) {
      return null;
    }
    if (raw.endMs != null && (typeof raw.endMs !== 'number' || !Number.isSafeInteger(raw.endMs) || raw.endMs < startMs)) {
      return null;
    }
  }
  if (kind === 'pdf' && raw.page != null && (typeof raw.page !== 'number' || !Number.isSafeInteger(raw.page) || raw.page < 1)) {
    return null;
  }

  const semantic = sanitizeSemanticAnchor({
    ...raw, kind, resourceId,
    page: raw.page ?? 1,
    startMs: raw.startMs ?? 0,
  });
  if (!semantic) return null;
  return {
    ...resolvedFromSemanticAnchor(semantic),
    quote: 'quote' in semantic ? semantic.quote ?? null : nullableTrimmed(raw.quote),
  };
}

export function buildCanonicalSprintAnchorUri(anchor: SprintAnchorInput): string {
  const normalized = normalizeSprintAnchorInput(anchor);
  if (normalized) return normalized.canonicalUri;
  if (typeof anchor === 'string') return anchor.trim();
  return `ds-anchor://v1/${anchor.kind}/${encodeURIComponent(anchor.resourceId)}`;
}

function parseJsonAnchorList(rawJson: string | undefined): unknown[] {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return [];
  if (rawJson.trim().startsWith('ds-anchor://v1/')) return [rawJson];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

export function resolveItemSourceAnchors(
  item: SprintCompoundQueueItem,
): ResolvedSprintSourceAnchor[] {
  const ordered: ResolvedSprintSourceAnchor[] = [];
  const seenUris = new Set<string>();
  const seenIdentities = new Set<string>();

  const pushAnchor = (candidate: unknown) => {
    let normalized: ResolvedSprintSourceAnchor | null;
    let identity: string;
    try {
      normalized = normalizeSprintAnchorInput(candidate);
      if (!normalized) return;
      identity = normalized.semanticAnchor
        ? reviewAnchorLocation(normalized.semanticAnchor)
        : normalized.canonicalUri;
    } catch {
      // An invalid imported locator must not suppress the remaining review sources.
      return;
    }
    if (seenUris.has(normalized.canonicalUri) || seenIdentities.has(identity)) return;
    seenUris.add(normalized.canonicalUri);
    seenIdentities.add(identity);
    ordered.push(normalized);
  };

  if (Array.isArray(item.sourceAnchors)) {
    for (const entry of item.sourceAnchors) {
      pushAnchor(entry);
    }
  }

  if (item.kind === 'fsrs_card') {
    // Prefer the host's verified card projection, then legacy fields in standalone stages.
    if (item.sourceAnchor) pushAnchor(item.sourceAnchor);
    for (const uri of [item.fields._source_anchor, item.fields.SourceAnchorUri, item.fields.source_anchor_uri]) {
      if (uri) pushAnchor(uri);
    }
    const fieldCandidates = [
      item.fields.SourceAnchors,
      item.fields.source_anchors,
      item.fields.Anchors,
      item.fields.anchors,
    ];
    for (const rawField of fieldCandidates) {
      for (const parsed of parseJsonAnchorList(rawField)) {
        pushAnchor(parsed);
      }
    }
  } else if (item.kind === 'mistake_question' && isRecord(item.structuredData)) {
    const sdAnchors = item.structuredData.sourceAnchors ?? item.structuredData.anchors;
    if (Array.isArray(sdAnchors)) {
      for (const entry of sdAnchors) {
        pushAnchor(entry);
      }
    }
  }

  if (Array.isArray(item.excerpts)) {
    for (const excerpt of item.excerpts) {
      if (excerpt?.anchor) pushAnchor(excerpt.anchor);
      else if (excerpt?.anchorUri) pushAnchor(excerpt.anchorUri);
    }
  }

  if (item.kind === 'fsrs_card') {
    const rawExcerptsJson = item.fields.Excerpts ?? item.fields.excerpts;
    if (rawExcerptsJson && rawExcerptsJson.trim()) {
      try {
        const parsedExcerpts: unknown = JSON.parse(rawExcerptsJson);
        if (Array.isArray(parsedExcerpts)) {
          for (const ex of parsedExcerpts) {
            if (isRecord(ex)) {
              if (ex.anchor) pushAnchor(ex.anchor);
              else if (typeof ex.anchorUri === 'string') pushAnchor(ex.anchorUri);
            }
          }
        }
      } catch {
        // Ignore non-JSON Excerpts field.
      }
    }
  }

  if (item.kind !== 'fsrs_card') {
    if (item.sourceAnchor) pushAnchor(item.sourceAnchor);
  } else {
    for (const raw of [item.fields._source_anchors_extra, item.fields.AnchorsJson]) {
      for (const entry of parseJsonAnchorList(raw)) pushAnchor(entry);
    }
  }
  return ordered;
}

export function formatProvenancePillLabel(
  anchor: ResolvedSprintSourceAnchor,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  switch (anchor.kind) {
    case 'pdf':
      if (anchor.page !== null && anchor.page >= 1) {
        return `P.${anchor.page}`;
      }
      return t('examSprint.player.provenance.pdf');
    case 'mindmap':
      return t('examSprint.player.provenance.mindmapNode');
    case 'media':
      if (anchor.startMs !== null && anchor.startMs >= 0) {
        return formatMediaTimestampShort(anchor.startMs);
      }
      return t('examSprint.player.provenance.media');
    case 'note':
      return t('examSprint.player.provenance.noteBlock');
    case 'qbank':
      return t('examSprint.player.provenance.qbankQuestion');
    case 'epub':
      return t('examSprint.player.provenance.epub');
    case 'custom':
    default:
      return anchor.label ?? t('examSprint.player.provenance.source');
  }
}

function buildFallbackDstuPath(anchor: ResolvedSprintSourceAnchor): string {
  switch (anchor.kind) {
    case 'note':
      return `/notes/${anchor.resourceId}`;
    case 'mindmap':
      return `/mindmaps/${anchor.resourceId}`;
    case 'qbank':
      return `/exams/${anchor.resourceId}`;
    case 'pdf':
    case 'epub':
    case 'media':
    case 'custom':
    default:
      return `/files/${anchor.resourceId}`;
  }
}

async function fallbackRevealViaHostNavigation(
  anchor: ResolvedSprintSourceAnchor,
): Promise<boolean> {
  try {
    const { openResource } = await import('@/dstu/openResource');
    const result = await openResource(buildFallbackDstuPath(anchor));
    if (result.ok) {
      return true;
    }
  } catch {
    // Continue to view-switch event fallback.
  }

  try {
    const targetView =
      anchor.kind === 'pdf' || anchor.kind === 'epub'
        ? 'pdf-reader'
        : anchor.kind === 'media'
          ? 'media'
          : 'learning-hub';
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: targetView });
    return true;
  } catch {
    return false;
  }
}

export async function revealSprintSourceAnchor(
  target: ResolvedSprintSourceAnchor | SprintAnchorInput | SprintSourceAnchor,
  options?: { anchorRevealer?: SprintAnchorRevealer },
): Promise<SprintAnchorRevealResult> {
  const resolved =
    isRecord(target) && typeof target.canonicalUri === 'string' && 'semanticAnchor' in target
      ? (target as unknown as ResolvedSprintSourceAnchor)
      : normalizeSprintAnchorInput(target);

  if (!resolved) {
    return { ok: false, outcome: 'invalid-anchor' };
  }

  if (options?.anchorRevealer) {
    try {
      const res = await options.anchorRevealer(resolved.canonicalUri, {
        splitIfClosed: true,
        pulse: true,
      });
      if (res.ok) return res;
    } catch {
      // Fall through to deterministic navigation fallback.
    }
  } else if (resolved.kind !== 'qbank' || !resolved.questionId) {
    try {
      const kernel = getAppKernel();
      const res = await kernel.anchors.reveal(
        resolved.semanticAnchor ?? resolved.canonicalUri,
        { splitIfClosed: true, pulse: true },
      );
      if (res.ok) return res;
    } catch {
      // Fall through to deterministic navigation fallback.
    }
  }

  if (resolved.kind === 'qbank' && resolved.questionId) {
    const opened = await openQuestionInExam(resolved.resourceId, resolved.questionId, true);
    return { ok: opened, outcome: opened ? 'opened-and-revealed' : 'unhandled' };
  }
  const fallbackOk = await fallbackRevealViaHostNavigation(resolved);
  return {
    ok: fallbackOk,
    outcome: fallbackOk ? 'opened-via-host-fallback' : 'unhandled',
  };
}
