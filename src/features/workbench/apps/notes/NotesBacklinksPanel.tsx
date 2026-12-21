import { watchNoteFolderChanges } from '@/dstu/watchNoteFolderChanges';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CaretDown,
  CaretRight,
  CircleNotch,
  FileText,
  LinkSimple,
  MagnifyingGlass,
  Plus,
  X,
} from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { dstu, type DstuNode } from '@/dstu';
import {
  buildBacklinkCandidateQueries,
  createWikiLinkIndex,
  parseNoteLinks,
  resolveNoteLink,
  isNoteReference,
  type UnresolvedWikiLink,
  type WikiLink,
  type WikiLinkIndex,
  type WikiLinkRelationship,
  type WikiLinkRelationships,
} from '@/features/notes/wikilinks';
import {
  findUnlinkedMentions,
  UNLINKED_MENTION_MIN_TITLE_LENGTH,
  type UnlinkedMention,
} from '@/features/notes/unlinkedMentions';
import { publishNotesFindQuery, type NotesFindMatch } from '@/events/notesFindQuery';
import { noteOccurrenceMatch, outgoingByStart } from '@/shared/notes/wikilinkLocations';
import { isAutocompleteNoteId } from '@/shared/notes/wikilinkPaths';
import { publishNotesHeadingTarget } from '@/features/notes/headingTargetBridge';
import {
  backlinkRowToRelationship,
  fetchBacklinksFromBackend,
  fetchOutgoingLinksFromBackend,
  type NoteOutgoingLinkDto,
  type NoteBacklinkDto,
} from './backlinksBackend';
import { isContentDirty } from '@/shared/content/contentDirtyRegistry';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  BACK_PRIORITY,
  isElementVisibleForBack,
  registerBackHandler,
} from '@/app/navigation/androidBackCoordinator';
import './NotesBacklinksPanel.css';
import './notes-backlinks-extras.css';

type RelationshipsLoadState =
  | { status: 'idle' }
  | { status: 'loading' }
  | {
    status: 'ready';
    relationships: WikiLinkRelationships;
    extraNodesById: ReadonlyMap<string, DstuNode>;
    contentsByNoteId: ReadonlyMap<string, string>;
    incomingMayBeIncomplete: boolean;
    scannedCandidateCount: number;
    /** 'backend' = persistent note_links graph; 'client' = bounded search scan. */
    source: 'backend' | 'client';
  }
  | { status: 'error'; message: string };

interface CachedContent {
  version: string;
  content: string;
}

type SectionKey = 'outgoing' | 'incoming' | 'mentions' | 'unresolved';

interface SectionCollapseState {
  outgoing: boolean;
  incoming: boolean;
  mentions: boolean;
  unresolved: boolean;
}

interface UnlinkedMentionRow {
  node: DstuNode;
  mention: UnlinkedMention;
  content: string;
}

function relocateMention(row: UnlinkedMentionRow, content: string, title: string) {
  if (content === row.content) return row.mention;
  const previous = findUnlinkedMentions(row.content, title);
  const current = findUnlinkedMentions(content, title);
  // A changed occurrence count means a neighbour could have taken its place.
  if (previous.length !== current.length) return undefined;
  const index = previous.findIndex((mention) => mention.start === row.mention.start);
  return current[index]?.text === row.mention.text ? current[index] : undefined;
}

type MentionsLoadState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; entries: readonly UnlinkedMentionRow[]; mayBeIncomplete: boolean }
  | { status: 'error'; message: string };

export const NOTE_CONTENT_LOAD_CONCURRENCY = 8;
/**
 * A backlink query may match a popular note thousands of times. The panel
 * deliberately loads a bounded candidate set instead of fetching every note
 * in the workspace on every save. "加载更多" raises the budget one page at a
 * time (see `candidateLimit`).
 */
export const BACKLINK_CANDIDATE_LIMIT = 256;
/**
 * Backend mode: how many backlink sources get their markdown fetched for
 * context snippets. Rows beyond this budget still render (title + open),
 * just without an inline excerpt.
 */
export const BACKEND_CONTEXT_SOURCE_LIMIT = 64;
export const UNLINKED_MENTION_CANDIDATE_LIMIT = 64;
const UNLINKED_MENTION_MAX_PER_NOTE = 3;
const BACKLINK_WATCH_REFRESH_DEBOUNCE_MS = 120;
const CONTEXT_RADIUS_DEFAULT = 80;
const CONTEXT_RADIUS_EXPANDED = 220;
// Keep the match near the beginning of a line-clamped CJK excerpt.
const contextPrefix = (radius: number) => radius === CONTEXT_RADIUS_DEFAULT ? 20 : 72;
const SECTION_COLLAPSE_STORAGE_KEY = 'notes-backlinks-panel:section-collapse';
const MORE_CONTEXT_STORAGE_KEY = 'notes-backlinks-panel:more-context';

const DEFAULT_SECTION_COLLAPSE: SectionCollapseState = {
  outgoing: false,
  incoming: false,
  mentions: false,
  unresolved: false,
};

export interface NotesBacklinksPanelProps {
  /** Whether the panel is rendered and allowed to fetch note content. */
  open: boolean;
  /** The note currently shown by the workspace, or null when no note is active. */
  activeResource: DstuNode | null;
  /** Note nodes available to the workspace. Non-note nodes are ignored defensively. */
  notes: readonly DstuNode[];
  /** Opens a resolved linked note in the owning workspace. */
  onOpenResource: (resource: DstuNode) => void | Promise<void>;
  /** Closes the panel without changing the active workspace resource. */
  onClose: () => void;
  /**
   * Creates a note from an unresolved wiki-link target title, then opens it.
   * Host owns real create/open logic. When omitted, create buttons are hidden.
   */
  onCreateFromUnresolved?: (title: string) => void | Promise<void>;
  /**
   * Optional host refresh hook after an optimistic create succeeds.
   * The panel also triggers its own internal data reload.
   */
  onRefresh?: () => void;
  /**
   * 统一右侧栏「大纲」页签：当前笔记的独立大纲视图（提供时显示在页签最左侧）。
   * 未提供时保持原有 3 页签行为以向后兼容。
   */
  outlineContent?: React.ReactNode;
  /**
   * 统一右侧栏：提供时头部渲染「属性 / 链接」页签，属性页显示该内容。
   * 与笔记内嵌属性浮层互斥（宿主应同时隐藏内嵌浮层）。
   */
  propertiesContent?: React.ReactNode;
  /** 统一右侧栏「图谱」页签：当前笔记的局部链接图（提供时显示页签）。 */
  graphContent?: React.ReactNode;
  requestedTab?: NotesBacklinksTabRequest | null;
  /** 面板当前真实生效页签变化时通知宿主，供快捷键/命令面板判断切换目标。 */
  onActiveTabChange?: (tab: PanelTab) => void;
  /** 宿主顶栏/状态栏已提供常驻切换入口时隐藏面板内部重复的关闭按钮 */
  hideCloseButton?: boolean;
  className?: string;
}

export type PanelTab = 'outline' | 'properties' | 'links' | 'graph';

export interface NotesBacklinksTabRequest {
  tab: PanelTab;
  requestId: number;
}

const PANEL_TAB_STORAGE_KEY = 'notes-backlinks-panel:active-tab';

function readInitialPanelTab(): PanelTab {
  try {
    const raw = window.localStorage.getItem(PANEL_TAB_STORAGE_KEY);
    return raw === 'outline' || raw === 'properties' || raw === 'links' || raw === 'graph'
      ? raw
      : 'links';
  } catch {
    return 'links';
  }
}

export function useRequestedPanelTab(
  hasPropertiesTab: boolean,
  requestedTab: NotesBacklinksTabRequest | null | undefined,
  hasGraphTab = false,
  hasOutlineTab = false,
): readonly [PanelTab, (tab: PanelTab) => void] {
  const [activeTab, setActiveTab] = useState<PanelTab>(readInitialPanelTab);
  const requested = requestedTab?.tab;
  useEffect(() => {
    if (requested === 'links' || (requested === 'outline' && hasOutlineTab)
      || (requested === 'properties' && hasPropertiesTab) || (requested === 'graph' && hasGraphTab)) {
      setActiveTab(requested);
    }
  }, [hasGraphTab, hasOutlineTab, hasPropertiesTab, requestedTab?.requestId, requested]);
  const switchTab = useCallback((tab: PanelTab) => {
    setActiveTab(tab);
    try {
      window.localStorage.setItem(PANEL_TAB_STORAGE_KEY, tab);
    } catch {
      // localStorage unavailable: retain the in-memory selection only.
    }
  }, []);
  return [activeTab, switchTab] as const;
}

export interface ContextSnippet {
  before: string;
  match: string;
  after: string;
  truncatedStart: boolean;
  truncatedEnd: boolean;
}

// Summaries are plain text, never an HTML or math-rendering surface. Preserve
// simple expressions; omit complex TeX rather than guessing its meaning.
const mathText: Readonly<Record<string, string>> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', theta: 'θ', lambda: 'λ', pi: 'π',
  sigma: 'σ', mu: 'μ', omega: 'ω', times: '×', cdot: '·', pm: '±', infty: '∞',
  leq: '≤', geq: '≥', neq: '≠', in: '∈', to: '→', approx: '≈',
};

function summarizeMath(formula: string): string {
  const text = formula.trim()
    .replace(/\\(?:boldsymbol|mathbf|mathrm|mathit|text)\{([^{}]*)\}/g, '$1')
    .replace(/\\([A-Za-z]+)/g, (original: string, command: string) => (
      Object.hasOwn(mathText, command) ? mathText[command] : original
    ));
  return /[\\{}]/.test(text) || text.length > 48 ? '…' : text;
}

function cleanSnippetContext(
  raw: string,
  resolveTarget?: (target: string) => string | undefined,
): string {
  return raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, formula: string) => summarizeMath(formula))
    .replace(/(?<!\\)\$(?!\s)([^$\n]*?\S)\$(?!\d)/g, (_, formula: string) => summarizeMath(formula))
    .replace(/^[ \t]*(?:>[ \t]*)*(?:[-+*][ \t]+|\d+[.)][ \t]+)?\[[ xX]\][ \t]+/gm, ' ')
    .replace(/^\s*(?:>{1,3}\s+|[-+*]\s+|\d+[.)]\s+)/gm, ' ')
    .replace(/!?(?:\[([^\]\n]*)\])\((?:https?:\/\/|attachment:)[^)\n]*\)/gi, '$1')
    .replace(/(\*\*|__|~~|==)(?!\s)([^\n]*?\S)\1/g, '$2')
    .replace(/\*\*|`+/g, '')
    .replace(/(?:^|\n)\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*(?::?-{3,}:?\s*)?(?=\n|$)/g, ' ')
    .replace(/\|\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?/g, ' ')
    .replace(/(?:^|\n)\s*#{1,6}\s+/g, ' ')
    .replace(/\[([^\]\n]+)\]\(note:\/\/([^)\s]+)\)/g, (_, label: string, noteId: string) => (
      label.trim() || resolveTarget?.(noteId.trim()) || noteId.trim()
    ))
    .replace(/\[\[([^\]\n]+)\]\]/g, (full: string, inner: string) => {
      const pipeIdx = inner.indexOf('|');
      const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
      const alias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : '';
      if (alias) return alias;
      const hashIdx = rawTarget.indexOf('#');
      const baseTarget = (hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget).trim();
      const heading = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1).trim() : '';
      if (!baseTarget) return full;
      const resolved = resolveTarget?.(baseTarget);
      if (resolved) {
        return heading ? `${resolved}#${heading}` : resolved;
      }
      return rawTarget;
    })
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ');
}

/** Extract ~radius chars around a wiki-link occurrence for backlink context. */
export function extractContextSnippet(
  content: string,
  start: number,
  end: number,
  radius: number,
  resolveTarget?: (target: string) => string | undefined,
  beforeRadius = radius,
): ContextSnippet | null {
  if (!content || start < 0 || end <= start || start >= content.length) return null;
  const safeEnd = Math.min(end, content.length);
  // A short bounded lookaround avoids slicing a URL, formula, or wiki link
  // in half. Only shorten display text; navigation keeps raw source offsets.
  const lookaround = 160;
  const sliceStart = Math.max(0, start - beforeRadius - lookaround);
  const sliceEnd = Math.min(content.length, safeEnd + radius + lookaround);
  const before = Array.from(cleanSnippetContext(content.slice(sliceStart, start), resolveTarget));
  const after = Array.from(cleanSnippetContext(content.slice(safeEnd, sliceEnd), resolveTarget));
  return {
    before: before.slice(Math.max(0, before.length - beforeRadius)).join(''),
    match: content.slice(start, safeEnd),
    after: after.slice(0, radius).join(''),
    truncatedStart: sliceStart > 0 || before.length > beforeRadius,
    truncatedEnd: sliceEnd < content.length || after.length > radius,
  };
}

function compareNoteIds(left: DstuNode, right: DstuNode): number {
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function collectNoteNodes(activeResource: DstuNode | null, notes: readonly DstuNode[]): DstuNode[] {
  const nodesById = new Map<string, DstuNode>();
  for (const node of notes) {
    if (node.type === 'note') nodesById.set(node.id, node);
  }
  if (activeResource?.type === 'note') nodesById.set(activeResource.id, activeResource);
  return Array.from(nodesById.values()).sort(compareNoteIds);
}

function cacheVersion(node: DstuNode): string {
  return `${node.path}\u0000${node.updatedAt}`;
}

function compareNotesByRecentUpdate(left: DstuNode, right: DstuNode): number {
  return right.updatedAt - left.updatedAt || compareNoteIds(left, right);
}

async function findBacklinkCandidates(activeResource: DstuNode, candidateLimit: number, isCurrent: () => boolean): Promise<{
  nodes: DstuNode[];
  incomingMayBeIncomplete: boolean;
  scannedCandidateCount: number;
}> {
  const searchResultLimit = candidateLimit + 1;
  const searchResults = await mapWithConcurrency(
    buildBacklinkCandidateQueries(noteReference(activeResource)),
    NOTE_CONTENT_LOAD_CONCURRENCY,
    async (query) => {
      const result = await dstu.search(query, { typeFilter: 'note', limit: searchResultLimit });
      if (!result.ok) throw result.error;
      return result.value;
    },
    isCurrent,
  );

  const nodesById = new Map<string, DstuNode>();
  let incomingMayBeIncomplete = false;
  for (const result of searchResults) {
    // Asking for one more than the displayed budget lets us distinguish a
    // complete result from a query whose remaining matches were not fetched.
    if (result.length >= searchResultLimit) incomingMayBeIncomplete = true;
    for (const node of result) {
      if (node.type !== 'note' || node.id === activeResource.id) continue;
      nodesById.set(node.id, node);
    }
  }

  const nodes = Array.from(nodesById.values()).sort(compareNotesByRecentUpdate);
  if (nodes.length > candidateLimit) incomingMayBeIncomplete = true;
  const limited = nodes.slice(0, candidateLimit);
  return {
    nodes: limited,
    incomingMayBeIncomplete,
    scannedCandidateCount: limited.length,
  };
}

function noteReference(node: DstuNode) {
  return { id: node.id, title: node.name, path: node.path, metadata: node.metadata };
}

function buildScopedWikiLinkRelationships(params: {
  outgoingRows?: readonly NoteOutgoingLinkDto[];
  activeNoteId: string;
  contentNodes: readonly DstuNode[];
  contents: ReadonlyMap<string, string>;
  baseIndex: WikiLinkIndex;
  knownNotes: readonly DstuNode[];
  knownNotesById: ReadonlyMap<string, DstuNode>;
  extraNodes: readonly DstuNode[];
}): WikiLinkRelationships {
  const {
    activeNoteId,
    contentNodes,
    contents,
    baseIndex,
    knownNotes,
    knownNotesById,
    extraNodes,
  } = params;
  const hasUnknownExtra = extraNodes.some(
    (node) => knownNotesById.get(node.id)?.name !== node.name,
  );
  const index = hasUnknownExtra
    ? createWikiLinkIndex([
      ...knownNotes.map(noteReference),
      ...extraNodes.map(noteReference),
    ])
    : baseIndex;

  const outboundByNoteId: Record<string, WikiLinkRelationship[]> = Object.create(null);
  const inboundByNoteId: Record<string, WikiLinkRelationship[]> = Object.create(null);
  outboundByNoteId[activeNoteId] = [];
  inboundByNoteId[activeNoteId] = [];
  const unresolved: UnresolvedWikiLink[] = [];

  const sortedSources = [...contentNodes].sort(compareNoteIds);
  for (const sourceNode of sortedSources) {
    const markdown = contents.get(sourceNode.id) ?? '';
    if (!markdown) continue;
    const stored = params.outgoingRows && sourceNode.id === activeNoteId
      ? outgoingByStart(markdown, params.outgoingRows) : undefined;
    for (const link of parseNoteLinks(markdown)) {
      const resolution = resolveNoteLink(index, link, stored?.get(link.start));
      if (!resolution.noteId) {
        if (sourceNode.id === activeNoteId) {
          unresolved.push({ sourceId: sourceNode.id, link, resolution });
        }
        continue;
      }
      const relationship: WikiLinkRelationship = {
        sourceId: sourceNode.id,
        targetId: resolution.noteId,
        link,
        resolution,
      };
      if (sourceNode.id === activeNoteId) {
        outboundByNoteId[activeNoteId].push(relationship);
      }
      if (resolution.noteId === activeNoteId) {
        inboundByNoteId[activeNoteId].push(relationship);
      }
    }
  }

  return { outboundByNoteId, inboundByNoteId, unresolved };
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  limit: number,
  mapper: (value: T) => Promise<R>,
  shouldContinue: () => boolean,
): Promise<R[]> {
  const results: R[] = [];
  const workerCount = Math.min(Math.max(1, limit), values.length);
  let nextIndex = 0;
  let stopped = false;

  const worker = async (): Promise<void> => {
    while (!stopped && shouldContinue()) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      try {
        results[index] = await mapper(values[index]);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'toUserMessage' in error) {
    const toUserMessage = (error as { toUserMessage?: unknown }).toUserMessage;
    if (typeof toUserMessage === 'function') {
      const message = toUserMessage.call(error);
      if (typeof message === 'string' && message.trim()) return message;
    }
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}

function relationshipDisplayTitle(
  relationship: WikiLinkRelationship,
  target: DstuNode,
  direction: 'inbound' | 'outbound',
): string {
  return direction === 'inbound' ? target.name : relationship.link.label || target.name;
}

function readSectionCollapseState(): SectionCollapseState {
  try {
    const raw = window.localStorage.getItem(SECTION_COLLAPSE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SECTION_COLLAPSE };
    const parsed = JSON.parse(raw) as Partial<SectionCollapseState>;
    return {
      outgoing: Boolean(parsed.outgoing),
      incoming: Boolean(parsed.incoming),
      mentions: Boolean(parsed.mentions),
      unresolved: Boolean(parsed.unresolved),
    };
  } catch {
    return { ...DEFAULT_SECTION_COLLAPSE };
  }
}

function writeSectionCollapseState(state: SectionCollapseState): void {
  try {
    window.localStorage.setItem(SECTION_COLLAPSE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota / private-mode failures.
  }
}

function readMoreContextPreference(): boolean {
  try {
    return window.localStorage.getItem(MORE_CONTEXT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeMoreContextPreference(value: boolean): void {
  try {
    window.localStorage.setItem(MORE_CONTEXT_STORAGE_KEY, value ? '1' : '0');
  } catch {
    // Ignore quota / private-mode failures.
  }
}

/** Yield to the browser before sync wiki-link graph parsing (may touch 256 notes). */
function yieldForIdleWork(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve();
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(() => done(), { timeout: 120 });
      void idleId;
      return;
    }
    window.setTimeout(done, 0);
  });
}

/** Human-readable link text for context snippets, mirroring the editor view. */
export function wikiLinkDisplayText(link: WikiLink): string {
  return link.label?.trim() || link.target;
}

/**
 * 未链接提及 → 双链的替换文本。提及是对标题的大小写不敏感命中：
 * 原文与标题（忽略大小写）一致时直接包成 `[[原文]]`（解析同样大小写不敏感，
 * 保持正文显示不变）；极端不一致时退化为 `[[标题|原文]]` 保证可解析。
 */
export function buildMentionWikiLink(mentionText: string, noteTitle: string): string {
  const title = noteTitle.trim();
  if (mentionText.trim().toLocaleLowerCase() === title.toLocaleLowerCase()) {
    return `[[${mentionText}]]`;
  }
  return `[[${title}|${mentionText}]]`;
}

/** 打开链接后在目标笔记内定位的方式。 */
interface OpenLocateTarget {
  /** 打开来源笔记后用查找条定位到引用文本（反向链接 / 提及行） */
  findQuery?: string;
  match?: NotesFindMatch;
  /** 打开目标笔记后滚动到 `[[Note#Heading]]` 指定的标题（出链行） */
  heading?: string;
}

const ContextSnippetView: React.FC<{ snippet: ContextSnippet; matchDisplay?: string }> = ({
  snippet,
  matchDisplay,
}) => (
  <p className="notes-backlinks-panel-context">
    {snippet.truncatedStart && <span className="notes-backlinks-panel-context-ellipsis">…</span>}
    <span>{snippet.before}</span>
    <mark className="notes-backlinks-panel-context-mark">{matchDisplay ?? snippet.match}</mark>
    <span>{snippet.after}</span>
    {snippet.truncatedEnd && <span className="notes-backlinks-panel-context-ellipsis">…</span>}
  </p>
);

const LinkedNoteRow: React.FC<{
  relationship: WikiLinkRelationship;
  resource: DstuNode;
  direction: 'inbound' | 'outbound';
  disabled: boolean;
  onOpen: (resource: DstuNode) => void;
  openLabel: (title: string) => string;
  contextSnippet?: ContextSnippet | null;
}> = ({
  relationship,
  resource,
  direction,
  disabled,
  onOpen,
  openLabel,
  contextSnippet,
}) => {
  const descriptionId = useId();
  const displayTitle = relationshipDisplayTitle(relationship, resource, direction);
  const folder = resource.path.split('/').filter(Boolean).slice(0, -1).join('/');
  const heading = direction === 'outbound' && relationship.link.heading;
  const location = [folder, heading && '#' + heading].filter(Boolean).join(' · ');
  const showsAlias = direction === 'outbound'
    && relationship.link.label
    && relationship.link.label !== resource.name;

  return (
    <li className="notes-backlinks-panel-link-row">
      <button
        type="button"
        className="notes-backlinks-panel-link"
        data-direction={direction}
        disabled={disabled}
        onClick={() => onOpen(resource)}
        aria-label={openLabel(resource.name)}
        aria-describedby={descriptionId}
        title={showsAlias ? `${displayTitle} (${resource.name})` : displayTitle}
      >
        <FileText size={15} aria-hidden="true" />
        <span className="notes-backlinks-panel-link-copy" id={descriptionId}>
          <span className="notes-backlinks-panel-link-title">{displayTitle}</span>
          {showsAlias && <span className="notes-backlinks-panel-link-name">{resource.name}</span>}
          {location && <span className="notes-backlinks-panel-link-name" title={location}>{location}</span>}
          {contextSnippet && <span className="sr-only">
            {contextSnippet.before}{wikiLinkDisplayText(relationship.link)}{contextSnippet.after}
          </span>}
        </span>
      </button>
      {contextSnippet && (
        <ContextSnippetView
          snippet={contextSnippet}
          matchDisplay={wikiLinkDisplayText(relationship.link)}
        />
      )}
    </li>
  );
};

const UnlinkedMentionRowView: React.FC<{
  row: UnlinkedMentionRow;
  disabled: boolean;
  converting: boolean;
  contextRadius: number;
  resolveSnippetTarget?: (target: string) => string | undefined;
  onOpen: (row: UnlinkedMentionRow) => void;
  onConvert: (row: UnlinkedMentionRow) => void;
  openLabel: (title: string) => string;
  convertLabel: (title: string) => string;
  convertButtonText: string;
}> = ({ row, disabled, converting, contextRadius, resolveSnippetTarget, onOpen, onConvert, openLabel, convertLabel, convertButtonText }) => {
  const snippet = extractContextSnippet(
    row.content,
    row.mention.start,
    row.mention.end,
    contextRadius,
    resolveSnippetTarget,
    contextPrefix(contextRadius),
  );

  return (
    <li className="notes-backlinks-panel-link-row notes-backlinks-panel-mention-row">
      <div className="notes-backlinks-panel-mention-main">
        <button
          type="button"
          className="notes-backlinks-panel-link"
          data-direction="mention"
          disabled={disabled}
          onClick={() => onOpen(row)}
          aria-label={openLabel(row.node.name)}
          title={row.node.name}
        >
          <FileText size={15} aria-hidden="true" />
          <span className="notes-backlinks-panel-link-copy">
            <span className="notes-backlinks-panel-link-title">{row.node.name}</span>
          </span>
        </button>
        <button
          type="button"
          className="notes-backlinks-panel-create-button notes-backlinks-panel-convert-button"
          disabled={disabled || converting}
          onClick={() => onConvert(row)}
          aria-label={convertLabel(row.node.name)}
          title={convertLabel(row.node.name)}
        >
          {converting
            ? <CircleNotch className="notes-backlinks-panel-spinner" size={14} aria-hidden="true" />
            : <LinkSimple size={14} aria-hidden="true" />}
          <span className="notes-backlinks-panel-convert-label" aria-hidden={converting || undefined}>
            {converting ? '' : convertButtonText}
          </span>
        </button>
      </div>
      {snippet && <ContextSnippetView snippet={snippet} />}
    </li>
  );
};

const UnresolvedLinkRow: React.FC<{
  item: UnresolvedWikiLink;
  canCreate: boolean;
  creating: boolean;
  onCreate: (title: string) => void;
  createLabel: (title: string) => string;
}> = ({ item, canCreate, creating, onCreate, createLabel }) => {
  const title = item.link.target;

  return (
    <li className="notes-backlinks-panel-unresolved-row">
      {canCreate ? (
        <button
          type="button"
          className="notes-backlinks-panel-unresolved-btn"
          disabled={creating}
          onClick={() => onCreate(title)}
          aria-label={createLabel(title)}
          title={createLabel(title)}
        >
          <LinkSimple size={15} aria-hidden="true" />
          <code>{item.link.raw}</code>
          <span className="notes-backlinks-panel-unresolved-create-icon" aria-hidden="true">
            {creating
              ? <CircleNotch className="notes-backlinks-panel-spinner" size={14} />
              : <Plus size={14} />}
          </span>
        </button>
      ) : (
        <div className="notes-backlinks-panel-unresolved-static" title={item.link.raw}>
          <LinkSimple size={15} aria-hidden="true" />
          <code>{item.link.raw}</code>
        </div>
      )}
    </li>
  );
};

const EmptySection: React.FC<{
  icon: React.ReactNode;
  message: string;
}> = ({ icon, message }) => (
  <div className="notes-backlinks-panel-empty">
    {icon}
    <p>{message}</p>
  </div>
);

export const NotesBacklinksPanel: React.FC<NotesBacklinksPanelProps> = ({
  open,
  activeResource,
  notes,
  onOpenResource,
  onClose,
  onCreateFromUnresolved,
  onRefresh,
  outlineContent,
  propertiesContent,
  graphContent,
  requestedTab,
  onActiveTabChange,
  hideCloseButton = false,
  className,
}) => {
  const { t } = useTranslation('workbench');
  const hasOutlineTab = outlineContent !== undefined;
  const hasPropertiesTab = propertiesContent !== undefined;
  const hasGraphTab = graphContent !== undefined;
  const hasExtraTabs = hasOutlineTab || hasPropertiesTab || hasGraphTab;
  const [activeTab, switchTab] = useRequestedPanelTab(
    hasPropertiesTab,
    requestedTab,
    hasGraphTab,
    hasOutlineTab,
  );
  const resolvedTab: PanelTab = (activeTab === 'outline' && hasOutlineTab)
    || (activeTab === 'properties' && hasPropertiesTab)
    || (activeTab === 'graph' && hasGraphTab)
    ? activeTab
    : 'links';
  useEffect(() => {
    onActiveTabChange?.(resolvedTab);
  }, [onActiveTabChange, resolvedTab]);
  const [loadState, setLoadState] = useState<RelationshipsLoadState>({ status: 'idle' });
  const [mentionsState, setMentionsState] = useState<MentionsLoadState>({ status: 'idle' });
  const [candidateLimit, setCandidateLimit] = useState(BACKLINK_CANDIDATE_LIMIT);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [openingResourceId, setOpeningResourceId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [creatingTitles, setCreatingTitles] = useState<ReadonlySet<string>>(() => new Set());
  const [resolvedCreatedTitles, setResolvedCreatedTitles] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [sectionCollapse, setSectionCollapse] = useState<SectionCollapseState>(readSectionCollapseState);
  const [moreContext, setMoreContext] = useState(readMoreContextPreference);
  const contentCacheRef = useRef(new Map<string, CachedContent>());
  const loadSequenceRef = useRef(0);
  const mentionsSequenceRef = useRef(0);
  const watchRefreshTimerRef = useRef<number | null>(null);
  const creatingTitlesRef = useRef(new Set<string>());
  const panelRef = useRef<HTMLElement>(null);
  const titleId = useId();

  const noteNodes = useMemo(
    () => collectNoteNodes(activeResource, notes),
    [activeResource, notes],
  );
  const noteNodesById = useMemo(
    () => new Map(noteNodes.map((node) => [node.id, node])),
    [noteNodes],
  );
  const wikiLinkIndex = useMemo(
    () => createWikiLinkIndex(noteNodes.map(noteReference)),
    [noteNodes],
  );
  const activeNoteId = activeResource?.type === 'note' ? activeResource.id : null;

  useEffect(() => {
    creatingTitlesRef.current = new Set();
    setCreatingTitles(new Set());
    setResolvedCreatedTitles(new Set());
    setCandidateLimit(BACKLINK_CANDIDATE_LIMIT);
    setOpenError(null);
  }, [activeNoteId, open]);

  useEffect(() => {
    if (!open) {
      contentCacheRef.current.clear();
      return undefined;
    }
    const refresh = (noteId?: string) => {
      // Invalidate pending reads immediately. A result arriving during the
      // debounce interval must not put yesterday's snapshot back in the cache.
      ++loadSequenceRef.current;
      ++mentionsSequenceRef.current;
      if (noteId) contentCacheRef.current.delete(noteId);
      else contentCacheRef.current.clear();
      if (watchRefreshTimerRef.current !== null) {
        window.clearTimeout(watchRefreshTimerRef.current);
      }
      watchRefreshTimerRef.current = window.setTimeout(() => {
        watchRefreshTimerRef.current = null;
        setRefreshVersion((value) => value + 1);
      }, BACKLINK_WATCH_REFRESH_DEBOUNCE_MS);
    };
    const unwatchFolder = watchNoteFolderChanges(refresh);
    const unwatch = dstu.watch('*', (event) => {
      if (event.node?.type && event.node.type !== 'note' && event.node.type !== 'folder') return;
      refresh(event.node?.type === 'note' ? event.node.id : undefined);
    });

    return () => {
      unwatchFolder();
      unwatch();
      if (watchRefreshTimerRef.current !== null) {
        window.clearTimeout(watchRefreshTimerRef.current);
        watchRefreshTimerRef.current = null;
      }
    };
  }, [open]);

  useEffect(() => {
    const sequence = ++loadSequenceRef.current;
    if (!open || !activeNoteId) {
      setLoadState({ status: 'idle' });
      setOpenError(null);
      return undefined;
    }

    let disposed = false;
    const isCurrentLoad = () => !disposed && sequence === loadSequenceRef.current;
    setLoadState({ status: 'loading' });

    void (async () => {
      try {
        const activeNote = activeResource?.type === 'note' ? activeResource : null;
        if (!activeNote) return;

        const fetchContent = async (node: DstuNode) => {
          const version = cacheVersion(node);
          const cached = contentCacheRef.current.get(node.id);
          if (cached?.version === version) return [node.id, cached.content] as const;

          const result = await dstu.getContent(node.path);
          if (!result.ok) throw result.error;
          const content = typeof result.value === 'string'
            ? result.value
            : await result.value.text();
          if (isCurrentLoad()) contentCacheRef.current.set(node.id, { version, content });
          return [node.id, content] as const;
        };

        // Backend-first: the persistent note_links graph answers "who links
        // here" for the whole library in one query. Any failure (command
        // missing, VFS not configured) silently falls back to the legacy
        // bounded client scan below.
        const [backendRows, outgoingRows] = await Promise.all([
          fetchBacklinksFromBackend(activeNote.id).catch((): NoteBacklinkDto[] | null => null),
          fetchOutgoingLinksFromBackend(activeNote.id).catch(() => undefined),
        ]);
        if (!isCurrentLoad()) return;

        // The commands can fail independently. Keep saved destinations and
        // their IDs even when incoming links have to be discovered by search.
        const extraNodesFor = (sources: readonly DstuNode[]) => {
          const extraNodes = new Map(sources.map((node) => [node.id, node]));
          for (const row of outgoingRows ?? []) {
            const id = row.targetId;
            if (!row.resolved || !id || noteNodesById.has(id) || extraNodes.has(id)) continue;
            extraNodes.set(id, {
              id, sourceId: id, path: `/${id}`, name: row.targetTitle,
              type: 'note', createdAt: 0, updatedAt: 0,
            });
          }
          return extraNodes;
        };

        if (backendRows !== null) {
          const rows = backendRows
            .filter((row) => row.sourceId !== activeNote.id)
            .sort((left, right) => (
              (Date.parse(right.sourceUpdatedAt) || 0) - (Date.parse(left.sourceUpdatedAt) || 0)
              || (left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0)
              || left.position - right.position
            ));

          const sourceNodes: DstuNode[] = [];
          const seenSources = new Set<string>();
          for (const row of rows) {
            if (seenSources.has(row.sourceId)) continue;
            seenSources.add(row.sourceId);
            sourceNodes.push(noteNodesById.get(row.sourceId) ?? {
              id: row.sourceId,
              sourceId: row.sourceId,
              path: `/${row.sourceId}`,
              name: row.sourceTitle,
              type: 'note',
              createdAt: 0,
              updatedAt: Date.parse(row.sourceUpdatedAt) || 0,
            });
          }

          const contentNodes = [activeNote, ...sourceNodes.slice(0, BACKEND_CONTEXT_SOURCE_LIMIT)];
          const contentEntries = await mapWithConcurrency(
            contentNodes,
            NOTE_CONTENT_LOAD_CONCURRENCY,
            async (node) => {
              // The stored incoming row remains navigable even if its optional
              // excerpt cannot be read. A failure on the active body is fatal.
              if (node.id === activeNote.id) return fetchContent(node);
              return fetchContent(node).catch(() => [node.id, ''] as const);
            },
            isCurrentLoad,
          );
          if (!isCurrentLoad()) return;
          const contents = new Map(contentEntries);

          await yieldForIdleWork();
          if (!isCurrentLoad()) return;

          const activeGraph = buildScopedWikiLinkRelationships({
            outgoingRows,
            activeNoteId: activeNote.id,
            contentNodes: [activeNote],
            contents,
            baseIndex: wikiLinkIndex,
            knownNotes: noteNodes,
            knownNotesById: noteNodesById,
            extraNodes: sourceNodes,
          });
          const inbound = rows.map((row) => backlinkRowToRelationship(
            row,
            activeNote.id,
            activeNote.name,
            contents.get(row.sourceId),
          ));
          setLoadState({
            status: 'ready',
            relationships: {
              outboundByNoteId: activeGraph.outboundByNoteId,
              inboundByNoteId: {
                ...activeGraph.inboundByNoteId,
                [activeNote.id]: inbound,
              },
              unresolved: activeGraph.unresolved,
            },
            extraNodesById: extraNodesFor(sourceNodes),
            contentsByNoteId: contents,
            incomingMayBeIncomplete: false,
            scannedCandidateCount: sourceNodes.length,
            source: 'backend',
          });
          return;
        }

        const {
          nodes: candidateNodes,
          incomingMayBeIncomplete,
          scannedCandidateCount,
        } = await findBacklinkCandidates(activeNote, candidateLimit, isCurrentLoad);
        if (!isCurrentLoad()) return;

        const contentNodes = [activeNote, ...candidateNodes];
        const contentEntries = await mapWithConcurrency(
          contentNodes,
          NOTE_CONTENT_LOAD_CONCURRENCY,
          fetchContent,
          isCurrentLoad,
        );

        if (!isCurrentLoad()) return;
        const contents = new Map(contentEntries);

        await yieldForIdleWork();
        if (!isCurrentLoad()) return;

        const relationships = buildScopedWikiLinkRelationships({
          outgoingRows,
          activeNoteId: activeNote.id,
          contentNodes,
          contents,
          baseIndex: wikiLinkIndex,
          knownNotes: noteNodes,
          knownNotesById: noteNodesById,
          extraNodes: candidateNodes,
        });
        setLoadState({
          status: 'ready',
          relationships,
          extraNodesById: extraNodesFor(candidateNodes),
          contentsByNoteId: contents,
          incomingMayBeIncomplete,
          scannedCandidateCount,
          source: 'client',
        });
      } catch (error) {
        if (!isCurrentLoad()) return;
        setLoadState({
          status: 'error',
          message: getErrorMessage(
            error,
            t('notesWorkspace.backlinks.loadFailed'),
          ),
        });
      }
    })();

    return () => {
      disposed = true;
    };
  }, [activeNoteId, activeResource, candidateLimit, noteNodes, noteNodesById, open, refreshVersion, t, wikiLinkIndex]);

  // Unlinked mentions: plain-text hits on the active title outside existing
  // `[[...]]` or `note://` spans. Keep notes that already contain one link so
  // remaining unlinked mentions in later paragraphs are still surfaced.
  useEffect(() => {
    const sequence = ++mentionsSequenceRef.current;
    const activeNote = activeResource?.type === 'note' ? activeResource : null;
    if (!open || !activeNote || loadState.status !== 'ready') {
      setMentionsState({ status: 'idle' });
      return undefined;
    }

    const title = activeNote.name.trim();
    if (title.length < UNLINKED_MENTION_MIN_TITLE_LENGTH) {
      setMentionsState({ status: 'ready', entries: [], mayBeIncomplete: false });
      return undefined;
    }

    let disposed = false;
    const isCurrentLoad = () => !disposed && sequence === mentionsSequenceRef.current;
    setMentionsState({ status: 'loading' });

    void (async () => {
      try {
        const result = await dstu.search(title, {
          typeFilter: 'note',
          limit: UNLINKED_MENTION_CANDIDATE_LIMIT + 1,
        });
        if (!result.ok) throw result.error;
        if (!isCurrentLoad()) return;

        const mayBeIncomplete = result.value.length > UNLINKED_MENTION_CANDIDATE_LIMIT;
        const candidates = result.value
          .filter((node) => node.type === 'note' && node.id !== activeNote.id)
          .sort(compareNotesByRecentUpdate)
          .slice(0, UNLINKED_MENTION_CANDIDATE_LIMIT);

        const contentEntries = await mapWithConcurrency(
          candidates,
          NOTE_CONTENT_LOAD_CONCURRENCY,
          async (node) => {
            const version = cacheVersion(node);
            const cached = contentCacheRef.current.get(node.id);
            if (cached?.version === version) return [node, cached.content] as const;

            const contentResult = await dstu.getContent(node.path);
            if (!contentResult.ok) throw contentResult.error;
            const content = typeof contentResult.value === 'string'
              ? contentResult.value
              : await contentResult.value.text();
            if (isCurrentLoad()) contentCacheRef.current.set(node.id, { version, content });
            return [node, content] as const;
          },
          isCurrentLoad,
        );
        if (!isCurrentLoad()) return;

        const entries: UnlinkedMentionRow[] = [];
        for (const [node, content] of contentEntries) {
          const mentions = findUnlinkedMentions(content, title, {
            maxMentions: UNLINKED_MENTION_MAX_PER_NOTE,
          });
          for (const mention of mentions) entries.push({ node, mention, content });
        }
        setMentionsState({ status: 'ready', entries, mayBeIncomplete });
      } catch (error) {
        if (!isCurrentLoad()) return;
        setMentionsState({
          status: 'error',
          message: getErrorMessage(
            error,
            t('notesWorkspace.backlinks.mentionsFailed', { defaultValue: '无法扫描未链接提及。' }),
          ),
        });
      }
    })();

    return () => {
      disposed = true;
    };
  }, [activeResource, loadState, open, t]);

  const loadMoreCandidates = useCallback(() => {
    setCandidateLimit((value) => value + BACKLINK_CANDIDATE_LIMIT);
  }, []);

  const refresh = useCallback(() => {
    contentCacheRef.current.clear();
    setRefreshVersion((value) => value + 1);
  }, []);

  const openLinkedResource = useCallback(async (resource: DstuNode, locate?: OpenLocateTarget) => {
    if (openingResourceId) return;
    setOpeningResourceId(resource.id);
    setOpenError(null);
    try {
      await onOpenResource(resource);
      // 定位在打开之后发布：桥接层「发布并保留」，编辑器已挂载走事件、
      // 冷挂载走 pending 消费（与全文搜索定位同一条通道）
      if (locate?.heading) {
        publishNotesHeadingTarget({ noteId: resource.id, heading: locate.heading });
      } else if (locate?.findQuery) {
        publishNotesFindQuery({
          noteId: resource.id, query: locate.findQuery,
          ...(locate.match ? { match: locate.match, readFirst: true } : {}),
        });
      }
    } catch (error) {
      setOpenError(getErrorMessage(
        error,
        t('notesWorkspace.backlinks.openFailed'),
      ));
    } finally {
      setOpeningResourceId(null);
    }
  }, [onOpenResource, openingResourceId, t]);

  // ── 未链接提及 → 双链（真实写回，OCC 保护） ─────────────────────────
  const convertingKeysRef = useRef(new Set<string>());
  const [convertingKeys, setConvertingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const convertingAllRef = useRef(false);
  const [convertingAll, setConvertingAll] = useState(false);

  // Keep edits scoped to the panel that initiated them. A late read after
  // a note switch must never continue into a write or alert in the new panel.
  const conversionScope = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    conversionScope.current = controller;
    convertingKeysRef.current = new Set();
    convertingAllRef.current = false;
    setConvertingKeys(new Set());
    setConvertingAll(false);
    return () => controller.abort();
  }, [activeNoteId, activeResource?.name, open]);

  const mentionReplacement = useCallback((text: string, active: DstuNode) => {
    const resolved = wikiLinkIndex.resolve(text);
    return resolved.ambiguous || resolved.noteId !== active.id || /[#＃|｜]/.test(text)
      ? `[[${active.id}|${text}]]` : buildMentionWikiLink(text, active.name);
  }, [wikiLinkIndex]);

  const convertMentionToLink = useCallback(async (row: UnlinkedMentionRow) => {
    const activeNote = activeResource?.type === 'note' ? activeResource : null;
    if (!activeNote || convertingAllRef.current) return;
    const signal = conversionScope.current?.signal;
    if (!signal || signal.aborted) return;
    const rowKey = `${row.node.id}:${row.mention.start}`;
    if (convertingKeysRef.current.has(rowKey)) return;
    convertingKeysRef.current.add(rowKey);
    setConvertingKeys(new Set(convertingKeysRef.current));
    setOpenError(null);
    try {
      // 来源笔记正被编辑（脏）时拒绝改盘：磁盘改动会被编辑器自动保存覆盖
      if (isContentDirty('note', row.node.id)) {
        setOpenError(t('notesWorkspace.backlinks.convertDirty', {
          defaultValue: '「{{title}}」有未保存的修改，请先保存再转为链接。',
          title: row.node.name,
        }));
        return;
      }
      // 写回基线取最新节点（OCC）；路径可能已因移动失效，回退按 ID 寻址
      const nodeResult = await dstu.get(row.node.path);
      const fallbackResult = nodeResult.ok ? null : await dstu.get(`/${row.node.id}`);
      const freshNode = nodeResult.ok
        ? nodeResult.value
        : fallbackResult?.ok
          ? fallbackResult.value
          : null;
      if (signal.aborted) return;
      if (!freshNode || freshNode.id !== row.node.id || freshNode.type !== 'note' || freshNode.path.startsWith('/_trash')) {
        setOpenError(t('notesWorkspace.backlinks.convertFailed', { defaultValue: '无法转为链接。' }));
        return;
      }
      const contentResult = await dstu.getContent(freshNode.path);
      if (signal.aborted) return;
      if (!contentResult.ok || typeof contentResult.value !== 'string') {
        setOpenError(t('notesWorkspace.backlinks.convertFailed', { defaultValue: '无法转为链接。' }));
        return;
      }
      const content = contentResult.value;
      const target = relocateMention(row, content, activeNote.name.trim());
      if (!target) {
        setOpenError(t('notesWorkspace.backlinks.convertMissing', {
          defaultValue: '「{{title}}」内容已变化，未找到该提及。',
          title: row.node.name,
        }));
        refresh();
        return;
      }
      const next = content.slice(0, target.start)
        + mentionReplacement(target.text, activeNote)
        + content.slice(target.end);
      if (isContentDirty('note', row.node.id)) {
        setOpenError(t('notesWorkspace.backlinks.convertDirty', { title: row.node.name }));
        return;
      }
      const updateResult = await dstu.update(freshNode.path, next, 'note', {
        expectedUpdatedAtMs: freshNode.updatedAt,
      });
      if (signal.aborted) return;
      if (!updateResult.ok) {
        setOpenError(getErrorMessage(
          updateResult.error,
          t('notesWorkspace.backlinks.convertFailed', { defaultValue: '无法转为链接。' }),
        ));
        refresh();
        return;
      }
      contentCacheRef.current.delete(row.node.id);
      refresh();
    } catch (error) {
      if (signal.aborted) return;
      setOpenError(getErrorMessage(
        error,
        t('notesWorkspace.backlinks.convertFailed', { defaultValue: '无法转为链接。' }),
      ));
    } finally {
      if (!signal.aborted) {
        convertingKeysRef.current.delete(rowKey);
        setConvertingKeys(new Set(convertingKeysRef.current));
      }
    }
  }, [activeResource, mentionReplacement, refresh, t]);

  const convertAllMentionsToLinks = useCallback(async () => {
    const activeNote = activeResource?.type === 'note' ? activeResource : null;
    if (!activeNote || mentionsState.status !== 'ready' || mentionsState.entries.length === 0) return;
    if (convertingAllRef.current || convertingKeysRef.current.size > 0) return;
    const signal = conversionScope.current?.signal;
    if (!signal || signal.aborted) return;
    convertingAllRef.current = true;
    setConvertingAll(true);
    setOpenError(null);
    const title = activeNote.name.trim();
    const byNodeId = new Map<string, { node: DstuNode; rows: UnlinkedMentionRow[] }>();
    for (const row of mentionsState.entries) {
      const existing = byNodeId.get(row.node.id);
      if (existing) existing.rows.push(row);
      else byNodeId.set(row.node.id, { node: row.node, rows: [row] });
    }

    const dirtyTitles: string[] = [];
    let failedError: string | null = null;
    try {
      for (const [nodeId, group] of byNodeId) {
        if (isContentDirty('note', nodeId)) {
          dirtyTitles.push(group.node.name);
          continue;
        }
        const nodeResult = await dstu.get(group.node.path);
        const fallbackResult = nodeResult.ok ? null : await dstu.get(`/${nodeId}`);
        const freshNode = nodeResult.ok
          ? nodeResult.value
          : fallbackResult?.ok
            ? fallbackResult.value
            : null;
        if (signal.aborted) return;
        if (!freshNode || freshNode.id !== nodeId || freshNode.type !== 'note' || freshNode.path.startsWith('/_trash')) {
          failedError ??= t('notesWorkspace.backlinks.convertFailed', { defaultValue: '无法转为链接。' });
          continue;
        }
        const contentResult = await dstu.getContent(freshNode.path);
        if (signal.aborted) return;
        if (!contentResult.ok || typeof contentResult.value !== 'string') {
          failedError ??= t('notesWorkspace.backlinks.convertFailed', { defaultValue: '无法转为链接。' });
          continue;
        }
        const content = contentResult.value;
        const targets = group.rows.map((row) => relocateMention(row, content, title))
          .filter((target): target is UnlinkedMention => Boolean(target));
        if (targets.length !== group.rows.length || new Set(targets.map((target) => target.start)).size !== targets.length) {
          failedError ??= t('notesWorkspace.backlinks.convertMissing', { title: group.node.name });
          continue;
        }
        if (isContentDirty('note', nodeId)) {
          dirtyTitles.push(group.node.name);
          continue;
        }
        targets.sort((a, b) => b.start - a.start);
        let nextContent = content;
        for (const target of targets) {
          nextContent = nextContent.slice(0, target.start)
            + mentionReplacement(target.text, activeNote)
            + nextContent.slice(target.end);
        }
        const updateResult = await dstu.update(freshNode.path, nextContent, 'note', {
          expectedUpdatedAtMs: freshNode.updatedAt,
        });
        if (signal.aborted) return;
        if (!updateResult.ok) {
          failedError ??= getErrorMessage(
            updateResult.error,
            t('notesWorkspace.backlinks.convertFailed', { defaultValue: '无法转为链接。' }),
          );
          continue;
        }
        contentCacheRef.current.delete(nodeId);
      }
      if (dirtyTitles.length > 0) {
        setOpenError(t('notesWorkspace.backlinks.convertDirty', {
          defaultValue: '「{{title}}」有未保存的修改，请先保存再转为链接。',
          title: dirtyTitles.join('、'),
        }));
      } else if (failedError) {
        setOpenError(failedError);
      }
      refresh();
    } catch (error) {
      if (signal.aborted) return;
      setOpenError(getErrorMessage(
        error,
        t('notesWorkspace.backlinks.convertFailed', { defaultValue: '无法转为链接。' }),
      ));
    } finally {
      if (!signal.aborted) {
        convertingAllRef.current = false;
        setConvertingAll(false);
      }
    }
  }, [activeResource, mentionReplacement, mentionsState, refresh, t]);

  const createFromUnresolved = useCallback(async (title: string) => {
    if (!onCreateFromUnresolved || creatingTitlesRef.current.has(title)) return;
    creatingTitlesRef.current.add(title);
    setCreatingTitles(new Set(creatingTitlesRef.current));
    setOpenError(null);
    try {
      await onCreateFromUnresolved(title);
      setResolvedCreatedTitles((prev) => new Set(prev).add(title));
      refresh();
      onRefresh?.();
    } catch (error) {
      setOpenError(getErrorMessage(
        error,
        t('notesWorkspace.backlinks.createFailed'),
      ));
    } finally {
      creatingTitlesRef.current.delete(title);
      setCreatingTitles(new Set(creatingTitlesRef.current));
    }
  }, [onCreateFromUnresolved, onRefresh, refresh, t]);

  const toggleSection = useCallback((key: SectionKey) => {
    setSectionCollapse((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      writeSectionCollapseState(next);
      return next;
    });
  }, []);

  const toggleMoreContext = useCallback(() => {
    setMoreContext((prev) => {
      const next = !prev;
      writeMoreContextPreference(next);
      return next;
    });
  }, []);

  const onPanelKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || isComposingKeyEvent(event) || event.key !== 'Escape') return;
    // React events from a portalled preview still bubble through this component.
    if (!(event.target instanceof HTMLElement) || !event.currentTarget.contains(event.target)) return;
    // 属性页内的输入控件（如标签输入）用 Esc 取消编辑，不应关闭整个面板
    const target = event.target as HTMLElement;
    if (
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    return registerBackHandler(() => {
      if (!isElementVisibleForBack(panelRef.current)) return false;
      onClose();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [onClose, open]);

  const onTabListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isComposingKeyEvent(event)) return;
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const index = tabs.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    let next: number;
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'ArrowLeft': next = (index - 1 + tabs.length) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    tabs[next].focus();
    tabs[next].click();
  };

  const extraNodesById = loadState.status === 'ready' ? loadState.extraNodesById : null;
  const resolveRelationshipNode = useCallback((id: string): DstuNode | undefined => (
    extraNodesById?.get(id) ?? noteNodesById.get(id)
  ), [extraNodesById, noteNodesById]);

  const noteTitleByLookupKey = useMemo(() => {
    const lookup = new Map<string, string>();
    for (const node of noteNodes) {
      lookup.set(node.id, node.name);
      const normalized = node.name.trim().toLocaleLowerCase();
      if (normalized && !lookup.has(normalized)) {
        lookup.set(normalized, node.name);
      }
    }
    if (extraNodesById) {
      for (const node of extraNodesById.values()) {
        lookup.set(node.id, node.name);
        const normalized = node.name.trim().toLocaleLowerCase();
        if (normalized && !lookup.has(normalized)) {
          lookup.set(normalized, node.name);
        }
      }
    }
    return lookup;
  }, [extraNodesById, noteNodes]);

  const resolveSnippetTarget = useCallback((target: string): string | undefined => {
    const trimmed = target.trim();
    if (!trimmed) return undefined;
    return noteTitleByLookupKey.get(trimmed) ?? noteTitleByLookupKey.get(trimmed.toLocaleLowerCase());
  }, [noteTitleByLookupKey]);

  const renderedOutlineContent = useMemo(() => {
    if (
      React.isValidElement(outlineContent)
      && typeof outlineContent.type !== 'string'
      && outlineContent.type !== React.Fragment
      && (outlineContent.props as { hideHeader?: boolean }).hideHeader === undefined
    ) {
      return React.cloneElement(
        outlineContent as React.ReactElement<{ hideHeader?: boolean }>,
        { hideHeader: true },
      );
    }
    return outlineContent;
  }, [outlineContent]);

  if (!open) return null;

  const outgoing = loadState.status === 'ready'
    ? loadState.relationships.outboundByNoteId[activeNoteId ?? ''] ?? []
    : [];
  const incoming = loadState.status === 'ready'
    ? loadState.relationships.inboundByNoteId[activeNoteId ?? ''] ?? []
    : [];
  const unresolved = loadState.status === 'ready'
    ? loadState.relationships.unresolved
      .filter((item) => item.sourceId === activeNoteId)
      .filter((item) => !resolvedCreatedTitles.has(item.link.target))
    : [];
  const canShowLinks = Boolean(activeNoteId);
  const contentsByNoteId = loadState.status === 'ready'
    ? loadState.contentsByNoteId
    : null;
  const contextRadius = moreContext ? CONTEXT_RADIUS_EXPANDED : CONTEXT_RADIUS_DEFAULT;
  const panelTitle = t('notesWorkspace.backlinks.title');
  const outlineTabLabel = t('notesWorkspace.backlinks.tabOutline', { defaultValue: '大纲' });
  const propertiesTabLabel = t('notesWorkspace.backlinks.tabProperties', { defaultValue: '属性' });
  const linksTabLabel = t('notesWorkspace.backlinks.tabLinks', { defaultValue: '链接' });
  const graphTabLabel = t('notesWorkspace.backlinks.tabGraph', { defaultValue: '图谱' });
  const closeButtonLabel = hasExtraTabs
    ? t('notesWorkspace.backlinks.closePanel', { defaultValue: '关闭面板' })
    : t('notesWorkspace.backlinks.close');
  const openLinkedNoteLabel = (title: string) => t('notesWorkspace.backlinks.openLinkedNote', { title },);
  const createNoteLabel = (title: string) => t('notesWorkspace.backlinks.createFromUnresolved', { title },);
  const convertMentionLabel = (title: string) => t('notesWorkspace.backlinks.convertMention', {
    defaultValue: '在「{{title}}」中转为链接',
    title,
  });
  const convertMentionButtonText = t('notesWorkspace.backlinks.convertMentionButton', {
    defaultValue: '转为链接',
  });
  const canCreate = typeof onCreateFromUnresolved === 'function';

  const renderSectionHeader = (
    key: SectionKey,
    headingId: string,
    label: string,
    count: number,
  ) => {
    const collapsed = sectionCollapse[key];
    return (
      <h3 id={headingId}>
        <button
          type="button"
          className="notes-backlinks-panel-section-toggle"
          aria-expanded={!collapsed}
          aria-controls={`${headingId}-body`}
          onClick={() => toggleSection(key)}
        >
          <span className="notes-backlinks-panel-section-toggle-label">
            {collapsed
              ? <CaretRight size={12} aria-hidden="true" />
              : <CaretDown size={12} aria-hidden="true" />}
            {label}
          </span>
          <span className="notes-backlinks-panel-section-count">{count}</span>
        </button>
      </h3>
    );
  };

  return (
    <aside
      ref={panelRef}
      className={cn('notes-backlinks-panel', className)}
      data-notes-backlinks-panel
      role="complementary"
      {...(hasExtraTabs
        ? { 'aria-label': t('notesWorkspace.backlinks.panelAria', { defaultValue: '笔记信息面板' }) }
        : { 'aria-labelledby': titleId })}
      onKeyDown={onPanelKeyDown}
    >
      <header className="notes-backlinks-panel-header">
        {hasExtraTabs ? (
          <div
            className="notes-backlinks-panel-tabs"
            role="tablist"
            onKeyDown={onTabListKeyDown}
            aria-label={t('notesWorkspace.backlinks.panelAria', { defaultValue: '笔记信息面板' })}
          >
            {hasOutlineTab && (
              <button
                type="button"
                role="tab"
                id={`${titleId}-tab-outline`}
                className="notes-backlinks-panel-tab"
                title={outlineTabLabel}
                aria-selected={resolvedTab === 'outline'}
                aria-controls={`${titleId}-panel-outline`}
                tabIndex={resolvedTab === 'outline' ? 0 : -1}
                onClick={() => switchTab('outline')}
              >
                <span className="min-w-0 truncate">{outlineTabLabel}</span>
              </button>
            )}
            {hasPropertiesTab && (
              <button
                type="button"
                role="tab"
                id={`${titleId}-tab-properties`}
                className="notes-backlinks-panel-tab"
                title={propertiesTabLabel}
                aria-selected={resolvedTab === 'properties'}
                aria-controls={`${titleId}-panel-properties`}
                tabIndex={resolvedTab === 'properties' ? 0 : -1}
                onClick={() => switchTab('properties')}
              >
                <span className="min-w-0 truncate">{propertiesTabLabel}</span>
              </button>
            )}
            <button
              type="button"
              role="tab"
              id={`${titleId}-tab-links`}
              className="notes-backlinks-panel-tab"
              title={linksTabLabel}
              aria-selected={resolvedTab === 'links'}
              aria-controls={`${titleId}-panel-links`}
              tabIndex={resolvedTab === 'links' ? 0 : -1}
              onClick={() => switchTab('links')}
            >
              <span className="min-w-0 truncate">{linksTabLabel}</span>
            </button>
            {hasGraphTab && (
              <button
                type="button"
                role="tab"
                id={`${titleId}-tab-graph`}
                className="notes-backlinks-panel-tab"
                title={graphTabLabel}
                aria-selected={resolvedTab === 'graph'}
                aria-controls={`${titleId}-panel-graph`}
                tabIndex={resolvedTab === 'graph' ? 0 : -1}
                onClick={() => switchTab('graph')}
              >
                <span className="min-w-0 truncate">{graphTabLabel}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="notes-backlinks-panel-heading">
            <h2 id={titleId}>{panelTitle}</h2>
            {activeResource?.type === 'note' && <span title={activeResource.name}>{activeResource.name}</span>}
          </div>
        )}
        {!hideCloseButton && (
          <div className="notes-backlinks-panel-actions">
            <button
              type="button"
              className="notes-backlinks-panel-icon-button"
              onClick={onClose}
              aria-label={closeButtonLabel}
              title={closeButtonLabel}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        )}
      </header>

      {hasExtraTabs && activeResource?.type === 'note' && (
        <div className="notes-backlinks-panel-note" title={activeResource.name}>
          <FileText size={13} aria-hidden="true" />
          <span>{activeResource.name}</span>
        </div>
      )}

      {/* Keep outline & property drafts mounted when switching tabs; hidden panels leave the focus order. */}
      {hasOutlineTab && (
        <div
          id={`${titleId}-panel-outline`}
          className="notes-backlinks-panel-outline"
          role="tabpanel"
          hidden={resolvedTab !== 'outline'}
          aria-labelledby={`${titleId}-tab-outline`}
        >
          {renderedOutlineContent}
        </div>
      )}
      {hasPropertiesTab && (
        <div
          id={`${titleId}-panel-properties`}
          className="notes-backlinks-panel-properties"
          role="tabpanel"
          hidden={resolvedTab !== 'properties'}
          aria-labelledby={`${titleId}-tab-properties`}
        >
          {propertiesContent}
        </div>
      )}
      {hasGraphTab && (
        <div
          id={`${titleId}-panel-graph`}
          className="notes-backlinks-panel-graph"
          role="tabpanel"
          hidden={resolvedTab !== 'graph'}
          tabIndex={0}
          aria-labelledby={`${titleId}-tab-graph`}
        >
          {resolvedTab === 'graph' && graphContent}
        </div>
      )}
      <ScrollArea
        className="notes-backlinks-panel-body"
        hidden={resolvedTab !== 'links'}
        viewportProps={{
          'aria-live': 'polite',
          ...(hasExtraTabs
            ? { id: `${titleId}-panel-links`, role: 'tabpanel' as const, 'aria-labelledby': `${titleId}-tab-links`, tabIndex: 0 }
            : {}),
        }}
        trackOffset={{ top: 4, bottom: 6, right: 3 }}
      >
        {resolvedTab !== 'links' ? null : !canShowLinks ? (
          <div className="notes-backlinks-panel-message">
            <FileText size={22} aria-hidden="true" />
            {t('notesWorkspace.backlinks.noActiveNote')}
          </div>
        ) : loadState.status === 'loading' || loadState.status === 'idle' ? (
          <div className="notes-backlinks-panel-message" role="status">
            <CircleNotch className="notes-backlinks-panel-spinner" size={16} aria-hidden="true" />
            {t('notesWorkspace.backlinks.loading')}
          </div>
        ) : loadState.status === 'error' ? (
          <div className="notes-backlinks-panel-message notes-backlinks-panel-message-error" role="alert">
            <span>{loadState.message}</span>
            <button type="button" onClick={refresh}>
              {t('notesWorkspace.backlinks.retry')}
            </button>
          </div>
        ) : (
          <>
            <section
              className={cn(
                'notes-backlinks-panel-section',
                sectionCollapse.outgoing && 'notes-backlinks-panel-section-collapsed',
              )}
              aria-labelledby={`${titleId}-outgoing`}
            >
              {renderSectionHeader(
                'outgoing',
                `${titleId}-outgoing`,
                t('notesWorkspace.backlinks.outgoing'),
                outgoing.length,
              )}
              <div
                id={`${titleId}-outgoing-body`}
                {...(sectionCollapse.outgoing ? { inert: '', 'aria-hidden': true } : {})}
                className="notes-backlinks-panel-section-body"
              >
                <div className="notes-backlinks-panel-section-body-inner">
                  {outgoing.length > 0 ? (
                    <ul>
                      {outgoing.map((relationship, index) => {
                        const resource = resolveRelationshipNode(relationship.targetId);
                        return resource ? (
                          <LinkedNoteRow
                            key={`${relationship.sourceId}:${relationship.link.start}:${index}`}
                            relationship={relationship}
                            resource={resource}
                            direction="outbound"
                            disabled={openingResourceId !== null}
                            onOpen={(node) => void openLinkedResource(
                              node,
                              // [[Note#Heading]]：打开目标后滚动到对应标题
                              relationship.link.heading
                                ? { heading: relationship.link.heading }
                                : undefined,
                            )}
                            openLabel={openLinkedNoteLabel}
                          />
                        ) : null;
                      })}
                    </ul>
                  ) : (
                    <EmptySection
                      icon={<LinkSimple size={18} aria-hidden="true" />}
                      message={t('notesWorkspace.backlinks.noOutgoing')}
                    />
                  )}
                </div>
              </div>
            </section>

            <section
              className={cn(
                'notes-backlinks-panel-section',
                sectionCollapse.incoming && 'notes-backlinks-panel-section-collapsed',
              )}
              data-more-context={moreContext ? 'true' : 'false'}
              aria-labelledby={`${titleId}-incoming`}
            >
              {renderSectionHeader(
                'incoming',
                `${titleId}-incoming`,
                t('notesWorkspace.backlinks.incoming'),
                incoming.length,
              )}
              <div
                id={`${titleId}-incoming-body`}
                {...(sectionCollapse.incoming ? { inert: '', 'aria-hidden': true } : {})}
                className="notes-backlinks-panel-section-body"
              >
                <div className="notes-backlinks-panel-section-body-inner">
                  {incoming.length > 0 ? (
                    <>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        className="notes-backlinks-panel-more-context"
                        aria-pressed={moreContext}
                        onClick={toggleMoreContext}
                      >
                        {moreContext
                          ? t('notesWorkspace.backlinks.lessContext')
                          : t('notesWorkspace.backlinks.moreContext')}
                      </DsButton>
                      <ul>
                        {incoming.map((relationship, index) => {
                          const resource = resolveRelationshipNode(relationship.sourceId);
                          const sourceContent = contentsByNoteId?.get(relationship.sourceId) ?? '';
                          const contextSnippet = extractContextSnippet(
                            sourceContent,
                            relationship.link.start,
                            relationship.link.end,
                            contextRadius,
                            resolveSnippetTarget,
                            contextPrefix(contextRadius),
                          );
                          return resource ? (
                            <LinkedNoteRow
                              key={`${relationship.sourceId}:${relationship.link.start}:${index}`}
                              relationship={relationship}
                              resource={resource}
                              direction="inbound"
                              disabled={openingResourceId !== null}
                              // 打开来源后用查找条定位到该处引用（编辑器里渲染的
                              // 是别名或目标标题，与 display text 一致）
                              onOpen={(node) => void openLinkedResource(node, {
                                findQuery: wikiLinkDisplayText(relationship.link),
                                match: noteOccurrenceMatch(sourceContent, relationship.link.start,
                                  relationship.link.end, wikiLinkDisplayText(relationship.link)),
                              })}
                              openLabel={openLinkedNoteLabel}
                              contextSnippet={contextSnippet}
                            />
                          ) : null;
                        })}
                      </ul>
                    </>
                  ) : (
                    <EmptySection
                      icon={<MagnifyingGlass size={18} aria-hidden="true" />}
                      message={t('notesWorkspace.backlinks.noIncoming')}
                    />
                  )}
                  {loadState.status === 'ready' && loadState.incomingMayBeIncomplete && (
                    <div className="notes-backlinks-panel-scanned-hint" role="status">
                      <p>
                        {t('notesWorkspace.backlinks.incomingLimited', { scanned: loadState.scannedCandidateCount,
                            count: BACKLINK_CANDIDATE_LIMIT },)}
                      </p>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        className="notes-backlinks-panel-load-more"
                        onClick={loadMoreCandidates}
                      >
                        {t('notesWorkspace.backlinks.loadMore', { defaultValue: '加载更多来源' })}
                      </DsButton>
                    </div>
                  )}
                </div>
              </div>
            </section>

            <section
              className={cn(
                'notes-backlinks-panel-section',
                sectionCollapse.mentions && 'notes-backlinks-panel-section-collapsed',
              )}
              aria-labelledby={`${titleId}-mentions`}
            >
              {renderSectionHeader(
                'mentions',
                `${titleId}-mentions`,
                t('notesWorkspace.backlinks.mentions', { defaultValue: '未链接提及' }),
                mentionsState.status === 'ready' ? mentionsState.entries.length : 0,
              )}
              <div
                id={`${titleId}-mentions-body`}
                {...(sectionCollapse.mentions ? { inert: '', 'aria-hidden': true } : {})}
                className="notes-backlinks-panel-section-body"
              >
                <div className="notes-backlinks-panel-section-body-inner">
                  {mentionsState.status === 'loading' || mentionsState.status === 'idle' ? (
                    <div className="notes-backlinks-panel-mentions-loading">
                      <CircleNotch className="notes-backlinks-panel-spinner" size={13} aria-hidden="true" />
                      {t('notesWorkspace.backlinks.mentionsLoading', { defaultValue: '正在扫描提及…' })}
                    </div>
                  ) : mentionsState.status === 'error' ? (
                    <p className="notes-backlinks-panel-mentions-error">{mentionsState.message}</p>
                  ) : mentionsState.entries.length > 0 ? (
                    <>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        className="notes-backlinks-panel-more-context"
                        data-testid="notes-backlinks-convert-all"
                        disabled={openingResourceId !== null || convertingAll || convertingKeys.size > 0}
                        onClick={() => void convertAllMentionsToLinks()}
                      >
                        {t('notesWorkspace.backlinks.convertAllMentions', { defaultValue: '全部转为双链' })}
                      </DsButton>
                      <ul>
                        {mentionsState.entries.map((row, index) => (
                          <UnlinkedMentionRowView
                            key={`${row.node.id}:${row.mention.start}:${index}`}
                            row={row}
                            disabled={openingResourceId !== null || convertingAll}
                            converting={convertingAll || convertingKeys.has(`${row.node.id}:${row.mention.start}`)}
                            contextRadius={contextRadius}
                            resolveSnippetTarget={resolveSnippetTarget}
                            onOpen={(mentionRow) => void openLinkedResource(mentionRow.node, {
                              findQuery: mentionRow.mention.text,
                              match: noteOccurrenceMatch(mentionRow.content, mentionRow.mention.start,
                                mentionRow.mention.end, mentionRow.mention.text),
                            })}
                            onConvert={(mentionRow) => void convertMentionToLink(mentionRow)}
                            openLabel={openLinkedNoteLabel}
                            convertLabel={convertMentionLabel}
                            convertButtonText={convertMentionButtonText}
                          />
                        ))}
                      </ul>
                    </>
                  ) : (
                    <EmptySection
                      icon={<MagnifyingGlass size={18} aria-hidden="true" />}
                      message={t('notesWorkspace.backlinks.noMentions', { defaultValue: '没有找到未链接的提及' })}
                    />
                  )}
                  {mentionsState.status === 'ready' && mentionsState.mayBeIncomplete && (
                    <p className="notes-backlinks-panel-scanned-hint">
                      {t('notesWorkspace.backlinks.mentionsLimited', {
                        defaultValue: '仅扫描最近 {{count}} 篇候选笔记。',
                        count: UNLINKED_MENTION_CANDIDATE_LIMIT,
                      })}
                    </p>
                  )}
                </div>
              </div>
            </section>

            {unresolved.length > 0 && (
              <section
                className={cn(
                  'notes-backlinks-panel-section',
                  sectionCollapse.unresolved && 'notes-backlinks-panel-section-collapsed',
                )}
                aria-labelledby={`${titleId}-unresolved`}
              >
                {renderSectionHeader(
                  'unresolved',
                  `${titleId}-unresolved`,
                  t('notesWorkspace.backlinks.unresolved'),
                  unresolved.length,
                )}
                <div
                  id={`${titleId}-unresolved-body`}
                  {...(sectionCollapse.unresolved ? { inert: '', 'aria-hidden': true } : {})}
                  className="notes-backlinks-panel-section-body"
                >
                  <div className="notes-backlinks-panel-section-body-inner">
                    <ul>
                      {unresolved.map((item, index) => (
                        <UnresolvedLinkRow
                          key={`${item.sourceId}:${item.link.start}:${index}`}
                          item={item}
                          canCreate={canCreate && !isNoteReference(item.link) && !isAutocompleteNoteId(item.link.target)}
                          creating={creatingTitles.has(item.link.target)}
                          onCreate={(title) => void createFromUnresolved(title)}
                          createLabel={createNoteLabel}
                        />
                      ))}
                    </ul>
                  </div>
                </div>
              </section>
            )}
          </>
        )}
        {resolvedTab === 'links' && openError && <p className="notes-backlinks-panel-open-error" role="alert">{openError}</p>}
      </ScrollArea>
    </aside>
  );
};

export default NotesBacklinksPanel;
