/**
 * Unified Accessibility Tree (AXTree) + DOMSnapshot distillation, scroll telemetry
 * formatting, and line-level snapshot diffing.
 */
import { isPasswordOrOtpAttributes, matchesPasswordOrOtpFieldHint } from './security.ts';
import { DEFAULT_MAX_SNAPSHOT_CHARS, type CdpRefBox, type CdpRefEntry } from './transport.ts';

/** Unified interactive ARIA/AX role set (single SSOT across desktop and remote CDP). */
export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio',
  'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton',
  'treeitem', 'gridcell', 'columnheader', 'rowheader', 'menubar', 'menu', 'tablist', 'radiogroup',
  'scrollbar', 'clickable', 'textarea',
]);

export const STRUCTURAL_ROLES: ReadonlySet<string> = new Set([
  'heading', 'main', 'navigation', 'banner', 'contentinfo', 'complementary', 'region', 'article',
  'section', 'form', 'search', 'dialog', 'alertdialog', 'alert', 'status', 'table', 'row', 'cell',
  'list', 'listitem', 'img', 'image', 'figure', 'paragraph', 'blockquote', 'code', 'math', 'StaticText',
]);

export const COMPACT_STRUCTURAL_ROLES: ReadonlySet<string> = new Set([
  'RootWebArea', 'WebArea', 'document', 'main', 'navigation', 'banner', 'contentinfo', 'complementary',
  'form', 'region', 'dialog', 'alertdialog', 'heading', 'list', 'listitem', 'table', 'row', 'cell',
  'columnheader', 'rowheader', 'article', 'section', 'Iframe', 'IframePresentational',
]);

export const IGNORED_WRAPPER_ROLES: ReadonlySet<string> = new Set([
  'none', 'presentation', 'generic', 'RootWebArea', 'WebArea', 'InlineTextBox', 'LineBreak',
  'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'Iframe', 'IframePresentational',
]);

const CONTEXT_CONTAINER_ROLES: ReadonlySet<string> = new Set([
  'row', 'table', 'region', 'dialog', 'alertdialog', 'form', 'listitem', 'navigation', 'main',
  'section', 'article', 'group', 'columnheader', 'rowheader', 'cell', 'gridcell',
]);

export interface CdpAXValue { type?: string; value?: unknown; }
export interface CdpAXProperty { name?: string; value?: CdpAXValue; }
export interface CdpAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAXValue;
  name?: CdpAXValue;
  value?: CdpAXValue;
  description?: CdpAXValue;
  properties?: CdpAXProperty[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface CdpDOMSnapshotDocument {
  frameId?: number;
  nodes?: { backendNodeId?: number[]; nodeName?: number[]; attributes?: number[][]; inputValue?: { index?: number[]; value?: number[] } };
  layout?: { nodeIndex?: number[]; bounds?: number[][]; styles?: number[][]; text?: number[] };
}
export interface CdpDOMSnapshotResult { documents?: CdpDOMSnapshotDocument[]; strings?: string[]; }

export interface CdpDomNodeMetric {
  backendDOMNodeId: number;
  box: CdpRefBox;
  visible: boolean;
  hasLayout: boolean;
  cursorPointer: boolean;
  isPassword: boolean;
  isContentEditable: boolean;
  scrollable: boolean;
  tagName: string;
  text: string;
}

export interface CdpSnapshotNode {
  ref: string;
  role: string;
  name: string;
  hint?: string;
  box?: CdpRefBox;
  value?: string;
  password?: boolean;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  focused?: boolean;
  level?: number;
  frameId?: string;
}

export interface CdpSnapshotResult {
  url: string;
  title: string;
  viewport: { w: number; h: number; dpr: number };
  engine: 'ax-cdp';
  interactiveOnly: boolean;
  diff: boolean;
  truncated: boolean;
  count: number;
  epoch: number;
  nodes: CdpSnapshotNode[];
  tree: string;
}

export interface CdpAxFrameInput {
  nodes: readonly CdpAXNode[];
  frameId?: string;
  sessionId?: string;
  offsetX?: number;
  offsetY?: number;
}

export interface CdpPageScrollSummary { vw: number; vh: number; scrollY: number; scrollHeight: number; }
export interface CdpScrollTelemetry { scrollTop: number; scrollHeight: number; clientHeight: number; scrollPercent: number; atTop: boolean; atBottom: boolean; }
export interface CompactTrackedRef { backendDOMNodeId: number; role: string; name: string; isPassword: boolean; }

export function computeScrollMetrics(scrollTop: number, scrollHeight: number, clientHeight: number, bottomTolerancePx = 1): CdpScrollTelemetry {
  const safeTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const safeClient = Math.max(0, Number.isFinite(clientHeight) ? clientHeight : 0);
  const safeHeight = Math.max(safeClient, Number.isFinite(scrollHeight) ? scrollHeight : 0);
  const maxScroll = Math.max(0, safeHeight - safeClient);
  const scrollPercent = maxScroll <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((safeTop / maxScroll) * 100)));
  return {
    scrollTop: safeTop,
    scrollHeight: safeHeight,
    clientHeight: safeClient,
    scrollPercent,
    atTop: safeTop <= 1,
    atBottom: maxScroll <= 0 || safeTop + safeClient >= safeHeight - bottomTolerancePx,
  };
}

export function formatPageScrollHeader(summary: CdpPageScrollSummary): string {
  const vw = Math.max(0, Math.round(summary.vw));
  const vh = Math.max(0, Math.round(summary.vh));
  const scrollY = Math.max(0, Math.round(summary.scrollY));
  const scrollHeight = Math.max(vh, scrollY + vh, Math.round(summary.scrollHeight));
  const maxScroll = Math.max(0, scrollHeight - vh);
  const pct = maxScroll <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((scrollY / maxScroll) * 100)));
  const above = vh > 0 ? (scrollY / vh).toFixed(1) : '0.0';
  const below = vh > 0 ? (Math.max(0, scrollHeight - scrollY - vh) / vh).toFixed(1) : '0.0';
  return `[page: viewport=${vw}x${vh} scrollY=${scrollY}/${scrollHeight} (${pct}%, ${above}p above, ${below}p below)]`;
}

function readSnapshotString(strings: readonly string[], index: number | undefined): string {
  return typeof index === 'number' && index >= 0 && index < strings.length ? (strings[index] ?? '') : '';
}

/**
 * Parse `DOMSnapshot.captureSnapshot` into per-`backendDOMNodeId` layout, visibility,
 * pointer-interactivity, scrollability, contenteditable, and password/OTP metrics.
 */
export function extractDomSnapshotDetails(
  snapshot: CdpDOMSnapshotResult | null | undefined,
): { metrics: Map<number, CdpDomNodeMetric>; extraDocuments: number } {
  const metrics = new Map<number, CdpDomNodeMetric>();
  if (!snapshot || !Array.isArray(snapshot.documents)) return { metrics, extraDocuments: 0 };
  const strings = Array.isArray(snapshot.strings) ? snapshot.strings : [];
  const extraDocuments = snapshot.documents.length > 1 ? snapshot.documents.length - 1 : 0;

  for (const doc of snapshot.documents) {
    const { nodes, layout } = doc;
    if (!nodes || !Array.isArray(nodes.backendNodeId)) continue;
    const layoutByNodeIndex = new Map<number, number>();
    if (layout && Array.isArray(layout.nodeIndex)) {
      for (let i = 0; i < layout.nodeIndex.length; i += 1) {
        const nIdx = layout.nodeIndex[i];
        if (typeof nIdx === 'number' && !layoutByNodeIndex.has(nIdx)) layoutByNodeIndex.set(nIdx, i);
      }
    }
    const docHasLayout = layoutByNodeIndex.size > 0;

    for (let nodeIdx = 0; nodeIdx < nodes.backendNodeId.length; nodeIdx += 1) {
      const backendDOMNodeId = nodes.backendNodeId[nodeIdx];
      if (typeof backendDOMNodeId !== 'number' || backendDOMNodeId <= 0) continue;
      const rawTagName = readSnapshotString(strings, nodes.nodeName?.[nodeIdx]);
      const rawAttrIndices = nodes.attributes?.[nodeIdx];
      const attrMap = new Map<string, string>();
      if (Array.isArray(rawAttrIndices)) {
        for (let i = 0; i + 1 < rawAttrIndices.length; i += 2) {
          const name = readSnapshotString(strings, rawAttrIndices[i]).toLowerCase();
          if (name !== '') attrMap.set(name, readSnapshotString(strings, rawAttrIndices[i + 1]));
        }
      }
      const isPassword = isPasswordOrOtpAttributes(attrMap, rawTagName || 'DIV');
      const ceAttr = attrMap.get('contenteditable');
      const isContentEditable = ceAttr !== undefined && ceAttr.trim().toLowerCase() !== 'false';
      const layoutIdx = layoutByNodeIndex.get(nodeIdx);
      let box: CdpRefBox = { x: 0, y: 0, w: 0, h: 0 };
      let visible = !docHasLayout;
      let cursorPointer = false;
      let scrollable = false;
      let text = '';

      if (layoutIdx !== undefined && layout) {
        const bounds = layout.bounds?.[layoutIdx];
        if (Array.isArray(bounds) && bounds.length >= 4) {
          box = { x: Math.round(bounds[0] ?? 0), y: Math.round(bounds[1] ?? 0), w: Math.round(bounds[2] ?? 0), h: Math.round(bounds[3] ?? 0) };
        }
        const sIdx = layout.styles?.[layoutIdx];
        const display = readSnapshotString(strings, sIdx?.[0]).toLowerCase();
        const visibility = readSnapshotString(strings, sIdx?.[1]).toLowerCase();
        const opacityRaw = readSnapshotString(strings, sIdx?.[2]);
        const cursor = readSnapshotString(strings, sIdx?.[3]).toLowerCase();
        const pointerEvents = readSnapshotString(strings, sIdx?.[4]).toLowerCase();
        const overflowY = readSnapshotString(strings, sIdx?.[5]).toLowerCase();
        const opacity = opacityRaw === '' ? 1 : Number(opacityRaw);
        visible = box.w >= 1 && box.h >= 1 && display !== 'none' && visibility !== 'hidden' && visibility !== 'collapse' && !(Number.isFinite(opacity) && opacity <= 0.01);
        cursorPointer = visible && cursor === 'pointer' && pointerEvents !== 'none';
        scrollable = visible && (overflowY === 'auto' || overflowY === 'scroll');
        text = readSnapshotString(strings, layout.text?.[layoutIdx]).replace(/\s+/g, ' ').trim();
      }

      metrics.set(backendDOMNodeId, {
        backendDOMNodeId, box, visible, hasLayout: docHasLayout, cursorPointer, isPassword, isContentEditable, scrollable, tagName: rawTagName.toLowerCase(), text,
      });
    }
  }
  return { metrics, extraDocuments };
}

export function extractDomSnapshotMetrics(snapshot: CdpDOMSnapshotResult | null | undefined): Map<number, CdpDomNodeMetric> {
  return extractDomSnapshotDetails(snapshot).metrics;
}

export function axValueString(value: CdpAXValue | undefined): string {
  return value && value.value !== undefined && value.value !== null ? String(value.value).replace(/\s+/g, ' ').trim() : '';
}

export function axNodeProperty(node: CdpAXNode, name: string): unknown {
  return Array.isArray(node.properties) ? node.properties.find((p) => p.name === name)?.value?.value : undefined;
}

function escapeTreeName(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 120);
}

function resolveClickableRole(metric: CdpDomNodeMetric | undefined): string {
  return metric?.tagName && metric.tagName !== 'div' && metric.tagName !== 'span' ? metric.tagName : 'clickable';
}

function parseCheckedProp(raw: unknown): boolean | 'mixed' | undefined {
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  return raw === 'mixed' ? 'mixed' : undefined;
}

function indexAxNodes(nodes: readonly CdpAXNode[]): { byId: Map<string, CdpAXNode>; roots: CdpAXNode[] } {
  const byId = new Map<string, CdpAXNode>();
  const childSet = new Set<string>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
    if (Array.isArray(node.childIds)) {
      for (const cid of node.childIds) childSet.add(cid);
    }
  }
  const roots = nodes.filter((node) => !childSet.has(node.nodeId) && (!node.parentId || !byId.has(node.parentId)));
  return { byId, roots: roots.length > 0 ? roots : (nodes[0] ? [nodes[0]] : []) };
}

export function buildAxSnapshotTree(params: {
  axFrames: readonly CdpAxFrameInput[];
  domSnapshot: CdpDOMSnapshotResult | null;
  interactiveOnly: boolean;
  maxChars?: number;
  rootBackendNodeIds?: ReadonlySet<number> | null;
  pageScroll?: CdpPageScrollSummary | null;
}): { nodes: CdpSnapshotNode[]; refs: Map<string, CdpRefEntry>; tree: string; truncated: boolean } {
  const maxChars = params.maxChars ?? DEFAULT_MAX_SNAPSHOT_CHARS;
  const domMetrics = extractDomSnapshotMetrics(params.domSnapshot);
  const refs = new Map<string, CdpRefEntry>();
  const emittedNodes: CdpSnapshotNode[] = [];
  const emittedBackendIds = new Set<number>();
  const lines: string[] = [];
  const interactiveRecords: Array<{ nodeIndex: number; lineIndex: number; role: string; name: string; contextLabel: string }> = [];
  let refCounter = 0;
  let charCount = 0;
  let truncated = false;

  const pushLine = (line: string): boolean => {
    const addition = lines.length === 0 ? line.length : line.length + 1;
    if (charCount + addition > maxChars) { truncated = true; return false; }
    lines.push(line);
    charCount += addition;
    return true;
  };

  if (params.pageScroll && params.pageScroll.vw > 0 && params.pageScroll.vh > 0) {
    pushLine(formatPageScrollHeader(params.pageScroll));
  }

  for (let frameIdx = 0; frameIdx < params.axFrames.length && !truncated; frameIdx += 1) {
    const frame = params.axFrames[frameIdx];
    if (!frame || frame.nodes.length === 0) continue;
    const { byId, roots } = indexAxNodes(frame.nodes);
    const visited = new Set<string>();
    const offsetX = frame.offsetX ?? 0;
    const offsetY = frame.offsetY ?? 0;
    let frameHeaderPending = frameIdx > 0 && typeof frame.frameId === 'string' && frame.frameId !== '';
    let lastHeadingLabel = '';

    const pushFrameLine = (line: string): boolean => {
      if (frameHeaderPending && frame.frameId) {
        frameHeaderPending = false;
        if (!pushLine(`[frame ${frame.frameId}]`)) return false;
      }
      return pushLine(line);
    };

    const collectSelectOptions = (startNode: CdpAXNode): string[] => {
      const labels: string[] = [];
      const seenIds = new Set<string>();
      const queue: string[] = Array.isArray(startNode.childIds) ? [...startNode.childIds] : [];
      while (queue.length > 0 && seenIds.size < 200) {
        const cid = queue.shift()!;
        if (seenIds.has(cid)) continue;
        seenIds.add(cid);
        const cnode = byId.get(cid);
        if (!cnode) continue;
        const crole = axValueString(cnode.role);
        const cmetric = cnode.backendDOMNodeId !== undefined ? domMetrics.get(cnode.backendDOMNodeId) : undefined;
        if (crole === 'option' || crole === 'menuitemListOption' || cmetric?.tagName === 'option') {
          const optText = (axValueString(cnode.name) || axValueString(cnode.value) || cmetric?.text || '').trim();
          if (optText !== '') labels.push(optText);
        } else if (Array.isArray(cnode.childIds) && cnode.childIds.length > 0) {
          queue.unshift(...cnode.childIds);
        }
      }
      return labels;
    };

    const visit = (node: CdpAXNode, depth: number, inScope: boolean, contextLabel: string, inSelect = false): void => {
      if (truncated || visited.has(node.nodeId)) return;
      visited.add(node.nodeId);
      const backendId = node.backendDOMNodeId;
      const nowInScope = inScope || !params.rootBackendNodeIds || (backendId !== undefined && params.rootBackendNodeIds.has(backendId));
      const role = axValueString(node.role) || 'generic';
      const metric = backendId !== undefined ? domMetrics.get(backendId) : undefined;
      const nextInSelect = inSelect || role === 'combobox' || role === 'listbox' || role === 'MenuListPopup' || metric?.tagName === 'select';
      const rawNodeName = axValueString(node.name) || metric?.text || '';
      if (role === 'heading' && rawNodeName !== '') lastHeadingLabel = rawNodeName.slice(0, 40);
      const nextContextLabel = CONTEXT_CONTAINER_ROLES.has(role) && rawNodeName !== '' ? rawNodeName.slice(0, 40) : contextLabel;

      const isClickableNonAria = !INTERACTIVE_ROLES.has(role) && metric !== undefined && metric.cursorPointer && metric.visible;
      const isInteractive = INTERACTIVE_ROLES.has(role) || isClickableNonAria;
      const isStructural = !params.interactiveOnly && STRUCTURAL_ROLES.has(role);
      const shouldEmit = nowInScope && !(node.ignored === true && !isClickableNonAria) && !(IGNORED_WRAPPER_ROLES.has(role) && !isClickableNonAria) && (isInteractive || isStructural);

      let nextDepth = depth;
      if (shouldEmit) {
        const isPassword = metric?.isPassword === true || axNodeProperty(node, 'inputType') === 'password' || role === 'password'
          || ((role === 'textbox' || role === 'searchbox' || role === 'spinbutton') && matchesPasswordOrOtpFieldHint(axValueString(node.name)));
        const rawValue = axValueString(node.value);
        const disabled = axNodeProperty(node, 'disabled') === true;
        const focused = axNodeProperty(node, 'focused') === true;
        const expandedRaw = axNodeProperty(node, 'expanded');
        const expanded = typeof expandedRaw === 'boolean' ? expandedRaw : undefined;
        const selectedRaw = axNodeProperty(node, 'selected');
        const selected = typeof selectedRaw === 'boolean' ? selectedRaw : undefined;
        const checked = parseCheckedProp(axNodeProperty(node, 'checked'));
        const levelRaw = axNodeProperty(node, 'level');
        const level = typeof levelRaw === 'number' && Number.isFinite(levelRaw) ? levelRaw : undefined;
        const effectiveRole = isClickableNonAria ? resolveClickableRole(metric) : role;
        const isExemptOption = (effectiveRole === 'option' || metric?.tagName === 'option') && (inSelect || metric?.tagName === 'option');
        const confirmedHidden = metric !== undefined && !metric.visible && !focused && !isExemptOption;

        if (!confirmedHidden && !(effectiveRole === 'StaticText' && rawNodeName === '')) {
          const box: CdpRefBox | undefined = metric ? { x: metric.box.x + offsetX, y: metric.box.y + offsetY, w: metric.box.w, h: metric.box.h } : undefined;
          let ref: string | undefined;
          let emittedNodeIdx = -1;
          if (backendId !== undefined && (isInteractive || effectiveRole !== 'StaticText')) {
            refCounter += 1;
            ref = `e${refCounter}`;
            emittedBackendIds.add(backendId);
            refs.set(ref, {
              ref, backendDOMNodeId: backendId, role: effectiveRole, name: rawNodeName.slice(0, 120),
              ...(frame.frameId !== undefined ? { frameId: frame.frameId } : {}),
              ...(frame.sessionId !== undefined ? { sessionId: frame.sessionId } : {}),
              ...(box !== undefined ? { box } : {}),
            });
            emittedNodeIdx = emittedNodes.length;
            emittedNodes.push({
              ref, role: effectiveRole, name: rawNodeName.slice(0, 120),
              ...(box !== undefined ? { box } : {}),
              ...(isPassword ? { value: '[password]', password: true } : rawValue !== '' ? { value: rawValue.slice(0, 120) } : {}),
              ...(disabled ? { disabled: true } : {}),
              ...(checked !== undefined ? { checked } : {}),
              ...(expanded !== undefined ? { expanded } : {}),
              ...(selected !== undefined ? { selected } : {}),
              ...(focused ? { focused: true } : {}),
              ...(level !== undefined ? { level } : {}),
              ...(frame.frameId !== undefined ? { frameId: frame.frameId } : {}),
            });
          }

          const bits: string[] = [];
          if (ref !== undefined) bits.push(`[${ref}]`);
          bits.push(level !== undefined && effectiveRole === 'heading' ? `heading(h${level})` : effectiveRole);
          if (rawNodeName !== '') bits.push(`"${escapeTreeName(rawNodeName)}"`);
          if (isPassword) bits.push('(password)');
          else if (rawValue !== '') bits.push(`value=${JSON.stringify(rawValue.slice(0, 120))}`);
          if (effectiveRole === 'combobox' || metric?.tagName === 'select') {
            const opts = collectSelectOptions(node);
            if (opts.length > 0) {
              const firstFive = opts.slice(0, 5).map((opt) => JSON.stringify(opt.slice(0, 40)));
              if (opts.length > 5) firstFive.push(`...+${opts.length - 5}`);
              bits.push(`options=[${firstFive.join(', ')}]`);
            }
          }
          if (focused) bits.push('focused');
          if (checked === true) bits.push('checked');
          else if (checked === 'mixed') bits.push('checked=mixed');
          if (expanded === true) bits.push('expanded');
          else if (expanded === false) bits.push('collapsed');
          if (selected === true) bits.push('selected');
          if (disabled) bits.push('disabled');

          if (!pushFrameLine(`${'  '.repeat(Math.min(depth, 10))}${bits.join(' ')}`)) return;
          if (isInteractive && emittedNodeIdx >= 0) {
            interactiveRecords.push({ nodeIndex: emittedNodeIdx, lineIndex: lines.length - 1, role: effectiveRole, name: rawNodeName.slice(0, 120), contextLabel: contextLabel || lastHeadingLabel });
          }
          nextDepth = depth + 1;
        }
      }

      if (Array.isArray(node.childIds)) {
        for (const childId of node.childIds) {
          const child = byId.get(childId);
          if (child) visit(child, nextDepth, nowInScope, nextContextLabel, nextInSelect);
          if (truncated) break;
        }
      }
    };

    for (const root of roots) {
      visit(root, frameIdx > 0 ? 1 : 0, false, '');
      if (truncated) break;
    }
  }

  if (!truncated && !params.rootBackendNodeIds) {
    for (const metric of domMetrics.values()) {
      if (truncated || !metric.cursorPointer || !metric.visible || emittedBackendIds.has(metric.backendDOMNodeId)) continue;
      refCounter += 1;
      const ref = `e${refCounter}`;
      const name = metric.text.slice(0, 120);
      const role = resolveClickableRole(metric);
      refs.set(ref, { ref, backendDOMNodeId: metric.backendDOMNodeId, role, name, box: metric.box });
      const nodeIndex = emittedNodes.length;
      emittedNodes.push({ ref, role, name, box: metric.box });
      if (!pushLine(`[${ref}] ${role}${name !== '' ? ` "${escapeTreeName(name)}"` : ''}`)) break;
      interactiveRecords.push({ nodeIndex, lineIndex: lines.length - 1, role, name, contextLabel: '' });
    }
  }

  const groupTotals = new Map<string, number>();
  for (const rec of interactiveRecords) {
    const key = `${rec.role}\0${rec.name.toLowerCase()}`;
    groupTotals.set(key, (groupTotals.get(key) ?? 0) + 1);
  }
  const groupSeen = new Map<string, number>();
  for (const rec of interactiveRecords) {
    const key = `${rec.role}\0${rec.name.toLowerCase()}`;
    const isUnnamed = rec.name === '';
    if (!isUnnamed && (groupTotals.get(key) ?? 0) <= 1) continue;
    const ordinal = (groupSeen.get(key) ?? 0) + 1;
    groupSeen.set(key, ordinal);
    const ctx = rec.contextLabel.trim();
    const hint = isUnnamed
      ? (ctx !== '' ? `near "${escapeTreeName(ctx)}" #${ordinal}` : `unnamed #${ordinal}`)
      : (ctx !== '' ? `in "${escapeTreeName(ctx)}" #${ordinal}` : `#${ordinal}`);
    const targetNode = emittedNodes[rec.nodeIndex];
    if (targetNode) targetNode.hint = hint;
    const suffix = ` (${hint})`;
    if (charCount + suffix.length <= maxChars) {
      lines[rec.lineIndex] = `${lines[rec.lineIndex] ?? ''}${suffix}`;
      charCount += suffix.length;
    }
  }

  return { nodes: emittedNodes, refs, tree: lines.join('\n'), truncated };
}

/** Compact AXTree snapshot builder used by remote CDP surfaces. */
export function buildCompactAxSnapshot(params: {
  nodes: readonly CdpAXNode[];
  domSnapshot: CdpDOMSnapshotResult | null;
  interactiveOnly: boolean;
  scopedBackendId?: number | null;
  viewportWidth: number;
  telemetry: CdpScrollTelemetry;
}): { text: string; refs: Map<string, CompactTrackedRef> } {
  const { metrics: domMetrics, extraDocuments } = extractDomSnapshotDetails(params.domSnapshot);
  const { telemetry } = params;
  const maxScroll = Math.max(0, telemetry.scrollHeight - telemetry.clientHeight);
  const pagesAbove = telemetry.clientHeight > 0 ? (telemetry.scrollTop / telemetry.clientHeight).toFixed(1) : '0.0';
  const pagesBelow = telemetry.clientHeight > 0 ? (Math.max(0, maxScroll - telemetry.scrollTop) / telemetry.clientHeight).toFixed(1) : '0.0';

  const { byId, roots } = indexAxNodes(params.nodes);
  let rootNodes = roots;
  if (typeof params.scopedBackendId === 'number') {
    const matched = params.nodes.find((node) => node.backendDOMNodeId === params.scopedBackendId);
    if (matched !== undefined) rootNodes = [matched];
  }

  const refs = new Map<string, CompactTrackedRef>();
  let refCounter = 0;
  const emittedBackendIds = new Set<number>();
  const lines: string[] = [
    `[page: scroll ${telemetry.scrollPercent}% (${pagesAbove}p above, ${pagesBelow}p below) | viewport ${params.viewportWidth}x${telemetry.clientHeight}]`,
  ];
  const visited = new Set<string>();

  const visit = (node: CdpAXNode, depth: number): void => {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    const rawRole = typeof node.role?.value === 'string' ? node.role.value : '';
    const metric = typeof node.backendDOMNodeId === 'number' ? domMetrics.get(node.backendDOMNodeId) : undefined;
    const isFocused = axNodeProperty(node, 'focused') === true;
    const confirmedHidden = metric !== undefined && metric.hasLayout && !metric.visible && !isFocused;
    const isClickableNonAria = !INTERACTIVE_ROLES.has(rawRole) && metric?.cursorPointer === true;
    const isRichEditable = !INTERACTIVE_ROLES.has(rawRole) && metric?.isContentEditable === true && metric.visible;
    const isScrollableContainer = !INTERACTIVE_ROLES.has(rawRole) && metric?.scrollable === true;
    const role = isRichEditable ? 'textbox' : isClickableNonAria ? resolveClickableRole(metric) : (rawRole || (isScrollableContainer ? 'region' : ''));

    const name = axValueString(node.name) || metric?.text || '';
    const rawValue = typeof node.value?.value === 'string' ? node.value.value : '';
    const isInteractive = INTERACTIVE_ROLES.has(role) || isClickableNonAria || isRichEditable || isScrollableContainer;
    const isStructural = COMPACT_STRUCTURAL_ROLES.has(role);
    const isText = role === 'StaticText' || role === 'InlineTextBox';
    const isPassword = metric?.isPassword === true || axNodeProperty(node, 'inputType') === 'password' || role === 'password'
      || ((role === 'textbox' || role === 'searchbox' || role === 'spinbutton') && matchesPasswordOrOtpFieldHint(name));

    const shouldEmit = !confirmedHidden && (!node.ignored || isClickableNonAria || isRichEditable) && (
      isInteractive || (!params.interactiveOnly && (isStructural || (isText && name !== ''))) || (params.interactiveOnly && isStructural && name !== '')
    );

    let nextDepth = depth;
    if (shouldEmit) {
      const parts: string[] = [role || 'node'];
      if (name !== '') parts.push(JSON.stringify(name));
      if (rawValue !== '') parts.push(`value=${JSON.stringify(isPassword ? '[REDACTED]' : rawValue)}`);
      if (metric?.scrollable) parts.push('scrollable');
      if (isFocused) parts.push('focused');
      if (axNodeProperty(node, 'disabled') === true) parts.push('disabled');
      const checked = parseCheckedProp(axNodeProperty(node, 'checked'));
      if (checked === true) parts.push('checked');
      else if (checked === 'mixed') parts.push('checked=mixed');
      const expanded = axNodeProperty(node, 'expanded');
      if (typeof expanded === 'boolean') parts.push(`expanded=${String(expanded)}`);
      if (isInteractive && typeof node.backendDOMNodeId === 'number') {
        refCounter += 1;
        const ref = `e${refCounter}`;
        emittedBackendIds.add(node.backendDOMNodeId);
        refs.set(ref, { backendDOMNodeId: node.backendDOMNodeId, role, name, isPassword });
        parts.push(`[ref=${ref}]`);
      }
      lines.push(`${'  '.repeat(Math.min(depth, 10))}${parts.join(' ')}`);
      nextDepth = depth + 1;
    }

    if (Array.isArray(node.childIds)) {
      for (const childId of node.childIds) {
        const child = byId.get(childId);
        if (child !== undefined) visit(child, nextDepth);
      }
    }
  };

  for (const root of rootNodes) visit(root, 0);

  if (params.scopedBackendId === null || params.scopedBackendId === undefined) {
    for (const metric of domMetrics.values()) {
      if (!metric.visible || emittedBackendIds.has(metric.backendDOMNodeId)) continue;
      if (!metric.cursorPointer && !metric.isContentEditable && !metric.scrollable) continue;
      refCounter += 1;
      const ref = `e${refCounter}`;
      emittedBackendIds.add(metric.backendDOMNodeId);
      const role = metric.isContentEditable ? 'textbox' : metric.cursorPointer ? resolveClickableRole(metric) : 'region';
      const name = metric.text.slice(0, 120);
      refs.set(ref, { backendDOMNodeId: metric.backendDOMNodeId, role, name, isPassword: metric.isPassword });
      const parts: string[] = [role];
      if (name !== '') parts.push(JSON.stringify(name));
      if (metric.scrollable) parts.push('scrollable');
      parts.push(`[ref=${ref}]`);
      lines.push(`  ${parts.join(' ')}`);
    }
  }
  if (extraDocuments > 0) lines.push(`[frames/shadow_documents=${extraDocuments}]`);
  return { text: lines.join('\n'), refs };
}

/** Strip leading `[eN] ` ref prefix after indentation so snapshot diff compares semantic anchors. */
export function stripRefPrefix(line: string): string {
  return line.replace(/^(\s*)\[e\d+\]\s+/, '$1');
}

/** Strip both leading `[eN] ` and trailing `[ref=eN]` tokens for ref-independent line diffing. */
export function stripSnapshotRefTokens(line: string): string {
  return stripRefPrefix(line).replace(/\s*\[ref=e\d+\]/g, '').trimEnd();
}

function computeLineDiffOps(prevLines: readonly string[], currLines: readonly string[], normalize: (line: string) => string): Array<{ kind: 'same' | 'add' | 'del'; line: string }> {
  const prevKeys = prevLines.map(normalize);
  const currKeys = currLines.map(normalize);
  const ops: Array<{ kind: 'same' | 'add' | 'del'; line: string }> = [];
  const m = prevLines.length;
  const n = currLines.length;

  if (m * n <= 250_000) {
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = dp[i]!;
      const nextRow = dp[i + 1]!;
      for (let j = n - 1; j >= 0; j -= 1) {
        row[j] = prevKeys[i] === currKeys[j] ? (nextRow[j + 1] ?? 0) + 1 : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (prevKeys[i] === currKeys[j]) { ops.push({ kind: 'same', line: currLines[j]! }); i += 1; j += 1; }
      else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) { ops.push({ kind: 'del', line: prevLines[i]! }); i += 1; }
      else { ops.push({ kind: 'add', line: currLines[j]! }); j += 1; }
    }
    while (i < m) ops.push({ kind: 'del', line: prevLines[i++]! });
    while (j < n) ops.push({ kind: 'add', line: currLines[j++]! });
    return ops;
  }

  const prevCounts = new Map<string, number>();
  for (const key of prevKeys) prevCounts.set(key, (prevCounts.get(key) ?? 0) + 1);
  const currCounts = new Map<string, number>();
  for (const key of currKeys) currCounts.set(key, (currCounts.get(key) ?? 0) + 1);
  for (let i = 0; i < m; i += 1) {
    const rem = currCounts.get(prevKeys[i]!) ?? 0;
    if (rem > 0) { currCounts.set(prevKeys[i]!, rem - 1); ops.push({ kind: 'same', line: prevLines[i]! }); }
    else ops.push({ kind: 'del', line: prevLines[i]! });
  }
  for (let j = 0; j < n; j += 1) {
    const rem = prevCounts.get(currKeys[j]!) ?? 0;
    if (rem > 0) prevCounts.set(currKeys[j]!, rem - 1);
    else ops.push({ kind: 'add', line: currLines[j]! });
  }
  return ops;
}

export function diffSnapshotTrees(
  previousTree: string,
  currentTree: string,
  maxChars = DEFAULT_MAX_SNAPSHOT_CHARS,
): { tree: string; truncated: boolean; added: number; removed: number; unchanged: number } {
  const prevLines = previousTree === '' ? [] : previousTree.split('\n');
  const currLines = currentTree === '' ? [] : currentTree.split('\n');
  const diffOps = computeLineDiffOps(prevLines, currLines, stripRefPrefix);

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  const changeLines: string[] = [];
  for (const op of diffOps) {
    if (op.kind === 'same') unchanged += 1;
    else if (op.kind === 'add') { added += 1; changeLines.push(`+ ${op.line}`); }
    else { removed += 1; changeLines.push(`- ${op.line}`); }
  }

  const header = `--- snapshot diff (+${added} -${removed}, ${unchanged} unchanged) ---`;
  if (changeLines.length === 0) return { tree: `${header}\n(no changes)`, truncated: false, added, removed, unchanged };

  const out: string[] = [header];
  let chars = header.length;
  let truncated = false;
  for (const line of changeLines) {
    if (chars + line.length + 1 > maxChars) { truncated = true; break; }
    out.push(line);
    chars += line.length + 1;
  }
  return { tree: out.join('\n'), truncated, added, removed, unchanged };
}

/** Compact line-level diff collapsing unchanged streaks (used by Remote CDP snapshot diff mode). */
export function diffCompactSnapshotLines(previous: string, current: string): string {
  if (previous === current) return '(no changes)';
  const diffOps = computeLineDiffOps(previous.split('\n'), current.split('\n'), stripSnapshotRefTokens);
  if (diffOps.every((op) => op.kind === 'same')) return '(no changes)';
  const out: string[] = [];
  let unchangedStreak = 0;
  const flush = (): void => {
    if (unchangedStreak > 0) { out.push(`  ... (${unchangedStreak} unchanged lines)`); unchangedStreak = 0; }
  };
  for (const op of diffOps) {
    if (op.kind === 'same') unchangedStreak += 1;
    else { flush(); out.push(op.kind === 'add' ? `+ ${op.line}` : `- ${op.line}`); }
  }
  flush();
  return out.length === 0 ? '(no changes)' : out.join('\n');
}
