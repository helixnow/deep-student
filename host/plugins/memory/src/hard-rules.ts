/**
 * L1 Hard Rules pure layer — Hermes `USER.md`-style bounded explicit interaction rules.
 *
 * Rules stored here are guaranteed to be injected into the session-frozen
 * `<memory_kernel>` block from Turn 1 (never relying on probabilistic search).
 * Overflowing the configured character budget raises a hard rejection on tool
 * writes so the agent consolidates or prunes obsolete rules in the same turn.
 */

export const HARD_RULES_NOTE_TITLE = '__memory_hard_rules__';
export const HARD_RULES_DEFAULT_MAX_CHARS = 1500;
export const HARD_RULES_MIN_MAX_CHARS = 800;
export const HARD_RULES_MAX_MAX_CHARS = 3000;
export const MAX_HARD_RULES = 24;
export const MAX_STORED_HARD_RULES_PER_BINDING = 128;
export const MAX_SINGLE_RULE_CHARS = 260;

export const HARD_RULES_MAX_CHARS_CONFIG_KEY = 'hard_rules_max_chars';
export const LEARNER_PROFILE_KERNEL_MAX_CHARS_CONFIG_KEY = 'learner_profile_kernel_max_chars';
export const LEARNER_PROFILE_KERNEL_DEFAULT_MAX_CHARS = 2500;
export const LEARNER_PROFILE_KERNEL_MIN_MAX_CHARS = 1500;
export const LEARNER_PROFILE_KERNEL_MAX_MAX_CHARS = 5000;

export type HardRuleOrigin = 'user_explicit' | 'chat_correction' | 'dialectic_promoted';
export type MemoryBindingKind = 'global' | 'space' | 'workspace' | 'folder' | 'mode' | 'topic';

export interface MemoryScopeBinding {
  kind: MemoryBindingKind;
  /** Opaque case-preserved ID for `space`/`workspace`/`folder`, normalized key for `mode`/`topic`. */
  id?: string | null;
  /** Learner-entered or live display label preserved verbatim. */
  label?: string | null;
}

export interface MemoryHardRule {
  id: string;
  /** Concrete instruction, e.g. "每次回答结束后附带 1 道变式自测题，先不给答案". */
  instruction: string;
  /** 'global' | 'space:<id>' | 'workspace:<id>' | 'folder:<id>' | 'mode:<name>' | 'subject:<topic>'. */
  scope: string;
  /** Structural scope binding preserving opaque IDs and verbatim learner labels. */
  binding?: MemoryScopeBinding;
  origin: HardRuleOrigin;
  pinned: boolean;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HardRulesDocument {
  version: number;
  updated_at: string;
  rules: MemoryHardRule[];
}

export interface HardRuleUpsertInput {
  id?: string | null;
  instruction: string;
  scope?: string | null;
  binding?: MemoryScopeBinding | null;
  origin?: HardRuleOrigin;
  pinned?: boolean;
  expiresAt?: string | number | null;
}

export function clampHardRulesMaxChars(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return HARD_RULES_DEFAULT_MAX_CHARS;
  return Math.max(HARD_RULES_MIN_MAX_CHARS, Math.min(HARD_RULES_MAX_MAX_CHARS, Math.floor(raw)));
}

export function clampLearnerProfileKernelMaxChars(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return LEARNER_PROFILE_KERNEL_DEFAULT_MAX_CHARS;
  return Math.max(LEARNER_PROFILE_KERNEL_MIN_MAX_CHARS, Math.min(LEARNER_PROFILE_KERNEL_MAX_MAX_CHARS, Math.floor(raw)));
}

export function emptyHardRules(): HardRulesDocument {
  return { version: 0, updated_at: '', rules: [] };
}

const GLOBAL_SCOPE_ALIASES = new Set([
  '',
  'global',
  'all',
  '*',
  'general',
  'default',
  'everywhere',
  'everything',
  'all subjects',
  '全局',
  '全学科',
  '通用',
  'すべて',
  'tous',
  'alle',
  'todos',
]);

/**
 * Returns true when `text` is predominantly Chinese (Han script without Japanese kana
 * or Korean hangul). Used to choose localized vs. language-neutral memory framing
 * without hardcoding to a single non-Chinese language.
 */
export function isChineseDominantText(text: string): boolean {
  const hanCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (hanCount === 0) return false;
  if (/[\u3040-\u30ff\uac00-\ud7af]/.test(text)) return false;
  const totalLetters = (text.match(/\p{L}/gu) ?? []).length;
  const nonHanLetters = Math.max(0, totalLetters - hanCount);
  // Han characters carry higher information density per codepoint than alphabetic scripts.
  return hanCount * 2.5 >= nonHanLetters;
}

export function parseScopeBinding(
  rawScope: string | null | undefined,
  explicitBinding?: MemoryScopeBinding | null,
): MemoryScopeBinding {
  if (explicitBinding && typeof explicitBinding === 'object') {
    const kind = explicitBinding.kind;
    if (kind === 'global') return { kind: 'global' };
    const rawId = typeof explicitBinding.id === 'string' ? explicitBinding.id.trim() : '';
    const rawLabel = typeof explicitBinding.label === 'string' && explicitBinding.label.trim() !== ''
      ? explicitBinding.label.trim()
      : null;
    if (kind === 'space' || kind === 'workspace' || kind === 'folder') {
      if (rawId === '') return { kind: 'global' };
      return { kind, id: rawId, ...(rawLabel !== null ? { label: rawLabel } : {}) };
    }
    if (kind === 'mode' || kind === 'topic') {
      const source = rawId || rawLabel || '';
      if (source === '' || GLOBAL_SCOPE_ALIASES.has(source.toLowerCase())) {
        return { kind: 'global' };
      }
      return {
        kind,
        id: source.toLowerCase(),
        label: rawLabel ?? source,
      };
    }
  }

  const rawTrimmed = (rawScope ?? '').trim().replaceAll('：', ':');
  const lower = rawTrimmed.toLowerCase();
  if (GLOBAL_SCOPE_ALIASES.has(lower)) {
    return { kind: 'global' };
  }

  const colon = rawTrimmed.indexOf(':');
  if (colon !== -1) {
    const prefixLower = rawTrimmed.slice(0, colon).trim().toLowerCase();
    const restExact = rawTrimmed.slice(colon + 1).trim();
    const restLower = restExact.toLowerCase();
    if (GLOBAL_SCOPE_ALIASES.has(restLower)) {
      return { kind: 'global' };
    }
    if (prefixLower === 'space' || prefixLower === '空间') {
      return { kind: 'space', id: restExact };
    }
    if (prefixLower === 'workspace' || prefixLower === '工作区') {
      return { kind: 'workspace', id: restExact };
    }
    if (prefixLower === 'folder' || prefixLower === '文件夹' || prefixLower === '目录') {
      return { kind: 'folder', id: restExact };
    }
    if (prefixLower === 'mode' || prefixLower === '模式') {
      return { kind: 'mode', id: restLower, label: restExact };
    }
    if (prefixLower === 'subject' || prefixLower === 'topic' || prefixLower === '学科' || prefixLower === '主题') {
      return { kind: 'topic', id: restLower, label: restExact };
    }
  }

  return { kind: 'topic', id: lower, label: rawTrimmed };
}

export function formatScopeBinding(binding: MemoryScopeBinding): string {
  switch (binding.kind) {
    case 'global':
      return 'global';
    case 'space':
      return binding.id ? `space:${binding.id}` : 'global';
    case 'workspace':
      return binding.id ? `workspace:${binding.id}` : 'global';
    case 'folder':
      return binding.id ? `folder:${binding.id}` : 'global';
    case 'mode':
      return binding.id ? `mode:${binding.id.toLowerCase()}` : 'global';
    case 'topic':
      return binding.id ? `subject:${binding.id.toLowerCase()}` : 'global';
  }
}

export function bindingKeyOf(binding: MemoryScopeBinding | undefined, rawScope?: string): string {
  const resolved = binding ?? parseScopeBinding(rawScope);
  if (resolved.kind === 'global') return 'global';
  if (resolved.kind === 'space' || resolved.kind === 'workspace' || resolved.kind === 'folder') {
    return `${resolved.kind}:${resolved.id ?? ''}`;
  }
  return `${resolved.kind}:${(resolved.id ?? '').toLowerCase()}`;
}

export function normalizeRuleScope(
  raw: string | null | undefined,
  explicitBinding?: MemoryScopeBinding | null,
): string {
  return formatScopeBinding(parseScopeBinding(raw, explicitBinding));
}

export function normalizeRuleInstruction(raw: string): string {
  return raw.replace(/\r\n|\r/g, '\n').replace(/\s+/g, ' ').trim();
}

export function ruleCharLength(text: string): number {
  return Array.from(text).length;
}

function isOrigin(value: unknown): value is HardRuleOrigin {
  return value === 'user_explicit' || value === 'chat_correction' || value === 'dialectic_promoted';
}

function parsePersistedBinding(raw: unknown): MemoryScopeBinding | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  if (
    kind !== 'global'
    && kind !== 'space'
    && kind !== 'workspace'
    && kind !== 'folder'
    && kind !== 'mode'
    && kind !== 'topic'
  ) {
    return null;
  }
  return parseScopeBinding(null, {
    kind,
    id: typeof obj.id === 'string' ? obj.id : null,
    label: typeof obj.label === 'string' ? obj.label : null,
  });
}

function expiryMillis(value: string | number): number {
  if (typeof value === 'number' || /^-?\d+$/.test(value.trim())) {
    const epoch = Number(value);
    return Math.abs(epoch) < 1e11 ? epoch * 1000 : epoch;
  }
  return Date.parse(value);
}

export function isHardRuleActive(rule: Pick<MemoryHardRule, 'expiresAt'>): boolean {
  return rule.expiresAt == null || expiryMillis(rule.expiresAt) > Date.now();
}

export function hardRulesFromJson(json: string): HardRulesDocument | null {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return null; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const version = typeof obj.version === 'number' && Number.isInteger(obj.version) && obj.version >= 0
    ? obj.version : 0;
  const updated_at = typeof obj.updated_at === 'string' ? obj.updated_at : '';
  const rawRules = Array.isArray(obj.rules) ? obj.rules : [];
  const rules: MemoryHardRule[] = [];
  const seenIds = new Set<string>();
  for (const item of rawRules) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const instruction = typeof rec.instruction === 'string' ? normalizeRuleInstruction(rec.instruction) : '';
    if (id === '' || instruction === '' || seenIds.has(id)) continue;
    const expiry = rec.expiresAt;
    if (expiry != null && ((typeof expiry !== 'string' && typeof expiry !== 'number')
      || !Number.isFinite(new Date(expiryMillis(expiry)).getTime()))) continue;
    seenIds.add(id);
    const persistedBinding = parsePersistedBinding(rec.binding);
    const binding = parseScopeBinding(typeof rec.scope === 'string' ? rec.scope : 'global', persistedBinding);
    const scope = formatScopeBinding(binding);
    rules.push({
      id,
      instruction,
      scope,
      binding,
      origin: isOrigin(rec.origin) ? rec.origin : 'user_explicit',
      pinned: rec.pinned === true,
      ...(expiry === undefined ? {} : { expiresAt: expiry === null ? null : new Date(expiryMillis(expiry)).toISOString() }),
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : updated_at,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : updated_at,
    });
  }
  return { version, updated_at, rules };
}

export function hardRulesToJson(doc: HardRulesDocument): string {
  return JSON.stringify(doc, null, 2);
}

/**
 * Upserts a rule by id (or case-insensitive instruction + canonical scope match).
 * Returns `{ doc, rule, changed }`.
 */
export function upsertHardRule(
  current: HardRulesDocument,
  input: HardRuleUpsertInput,
  nowRfc3339: string,
  generateId: () => string,
): { doc: HardRulesDocument; rule: MemoryHardRule; changed: boolean } {
  const instruction = normalizeRuleInstruction(input.instruction);
  if (instruction === '') {
    throw new Error('Invalid hard rule: instruction must not be empty');
  }
  if (ruleCharLength(instruction) > MAX_SINGLE_RULE_CHARS) {
    throw new Error(`Invalid hard rule: single rule exceeds ${MAX_SINGLE_RULE_CHARS} chars`);
  }
  let expiresAt: string | null | undefined;
  if (input.expiresAt != null) {
    const date = new Date(expiryMillis(input.expiresAt));
    if (!Number.isFinite(date.getTime())) throw new Error('Invalid hard rule expiry');
    expiresAt = date.toISOString();
  } else {
    expiresAt = input.expiresAt;
  }
  const binding = parseScopeBinding(input.scope, input.binding);
  const scope = formatScopeBinding(binding);
  const origin: HardRuleOrigin = input.origin ?? 'user_explicit';
  const rules = current.rules.map(r => ({ ...r, ...(r.binding ? { binding: { ...r.binding } } : {}) }));

  const targetId = input.id?.trim() || null;
  let existingIndex = targetId !== null ? rules.findIndex(r => r.id === targetId) : -1;
  if (existingIndex === -1) {
    const lower = instruction.toLowerCase();
    existingIndex = rules.findIndex(r => r.scope === scope && r.instruction.toLowerCase() === lower);
  }

  if (existingIndex !== -1) {
    const prev = rules[existingIndex]!;
    const nextPinned = input.pinned !== undefined ? input.pinned : prev.pinned;
    const nextOrigin = input.origin !== undefined ? input.origin : prev.origin;
    const mergedBinding: MemoryScopeBinding = {
      ...binding,
      label: binding.label ?? prev.binding?.label ?? undefined,
    };
    const same = prev.instruction === instruction
      && prev.scope === scope
      && (prev.binding?.label ?? null) === (mergedBinding.label ?? null)
      && prev.pinned === nextPinned
      && prev.origin === nextOrigin
      && (expiresAt === undefined || (prev.expiresAt ?? null) === expiresAt);
    if (same) {
      return { doc: current, rule: prev, changed: false };
    }
    const updated: MemoryHardRule = {
      ...prev,
      instruction,
      scope,
      binding: mergedBinding,
      origin: nextOrigin,
      pinned: nextPinned,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      updatedAt: nowRfc3339,
    };
    rules[existingIndex] = updated;
    return {
      doc: { version: current.version + 1, updated_at: nowRfc3339, rules },
      rule: updated,
      changed: true,
    };
  }

  const created: MemoryHardRule = {
    id: targetId ?? generateId(),
    instruction,
    scope,
    binding,
    origin,
    pinned: input.pinned ?? (origin === 'user_explicit'),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    createdAt: nowRfc3339,
    updatedAt: nowRfc3339,
  };
  rules.push(created);
  return {
    doc: { version: current.version + 1, updated_at: nowRfc3339, rules },
    rule: created,
    changed: true,
  };
}

export function removeHardRule(
  current: HardRulesDocument,
  idOrInstruction: string,
  nowRfc3339: string,
): { doc: HardRulesDocument; removed: MemoryHardRule | null } {
  const needle = idOrInstruction.trim();
  if (needle === '') return { doc: current, removed: null };
  const lower = needle.toLowerCase();
  const idx = current.rules.findIndex(r => r.id === needle || r.instruction.toLowerCase() === lower);
  if (idx === -1) return { doc: current, removed: null };
  const rules = current.rules.map(r => ({ ...r }));
  const [removed] = rules.splice(idx, 1);
  return {
    doc: { version: current.version + 1, updated_at: nowRfc3339, rules },
    removed: removed ?? null,
  };
}

export interface HardRuleSelectionContext {
  spaceId?: string | null;
  workspaceId?: string | null;
  folderIds?: readonly string[] | null;
  mode?: string | null;
  subject?: string | null;
  contextLabel?: string | null;
  /** When true, treat all rules in `rules` as already owned by the active Space namespace. */
  ownedByActiveSpace?: boolean;
}

function ruleBindingRank(rule: MemoryHardRule): number {
  const b = rule.binding ?? parseScopeBinding(rule.scope);
  switch (b.kind) {
    case 'folder':
      return 0;
    case 'space':
      return 1;
    case 'workspace':
      return 2;
    case 'mode':
      return 3;
    case 'topic':
      return 4;
    case 'global':
      return 5;
  }
}

/**
 * Selects and ranks L1 HardRules matching `filter`.
 * Unbound queries include ONLY `global` (and matching `mode`/`workspace`/`folder` when supplied),
 * never leaking unrelated `space:*` or unrelated `subject:*` scopes.
 * Exact structural bindings rank ahead of `global`.
 */
export function filterHardRulesForScope(
  rules: readonly MemoryHardRule[],
  filter?: HardRuleSelectionContext,
): MemoryHardRule[] {
  const spaceId = filter?.spaceId?.trim() || null;
  const workspaceId = filter?.workspaceId?.trim() || null;
  const folderSet = filter?.folderIds && filter.folderIds.length > 0
    ? new Set(filter.folderIds)
    : null;
  const modeLower = filter?.mode?.trim() ? filter.mode.trim().toLowerCase() : null;
  const topicCandidates = new Set<string>();
  if (filter?.subject?.trim()) topicCandidates.add(filter.subject.trim().toLowerCase());
  if (filter?.contextLabel?.trim()) topicCandidates.add(filter.contextLabel.trim().toLowerCase());

  const matched = rules.filter((r) => {
    if (!isHardRuleActive(r)) return false;
    const b = r.binding ?? parseScopeBinding(r.scope);
    switch (b.kind) {
      case 'global':
        return true;
      case 'space':
        return (spaceId !== null && b.id === spaceId) || (filter?.ownedByActiveSpace === true && !b.id);
      case 'workspace':
        return workspaceId !== null && b.id === workspaceId;
      case 'folder':
        return folderSet !== null && Boolean(b.id && folderSet.has(b.id));
      case 'mode':
        return modeLower !== null && (b.id ?? '').toLowerCase() === modeLower;
      case 'topic':
        return topicCandidates.size > 0 && topicCandidates.has((b.id ?? '').toLowerCase());
    }
  });

  return matched.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const bDiff = ruleBindingRank(a) - ruleBindingRank(b);
    if (bDiff !== 0) return bDiff;
    const rank = (origin: HardRuleOrigin) => (origin === 'user_explicit' ? 0 : origin === 'chat_correction' ? 1 : 2);
    const rDiff = rank(a.origin) - rank(b.origin);
    if (rDiff !== 0) return rDiff;
    const tDiff = b.updatedAt.localeCompare(a.updatedAt);
    if (tDiff !== 0) return tDiff;
    return a.id.localeCompare(b.id);
  });
}

function subjectScopeInstruction(chinese: boolean): string {
  return chinese
    ? '作用域标签仅适用于对应学习场景，不得遗漏任何子问题'
    : 'scope tags apply to matching context; never omit any sub-question';
}

function displayScopeBadge(rule: MemoryHardRule): string {
  const b = rule.binding ?? parseScopeBinding(rule.scope);
  if (b.kind === 'global') return '';
  if (b.kind === 'space') return b.label ? `[space:${b.label}] ` : `[${rule.scope}] `;
  if (b.kind === 'workspace') return b.label ? `[workspace:${b.label}] ` : `[${rule.scope}] `;
  if (b.kind === 'folder') return b.label ? `[folder:${b.label}] ` : `[${rule.scope}] `;
  return `[${rule.scope}] `;
}

export function renderHardRules(storedRules: readonly MemoryHardRule[]): string {
  const rules = storedRules.filter(isHardRuleActive);
  if (rules.length === 0) return '';
  const chinese = isChineseDominantText(rules.map(r => `${r.instruction} ${r.scope} ${r.binding?.label ?? ''}`).join(' '));
  const lines = rules.map(rule => {
    const scopeTag = displayScopeBadge(rule);
    const pinTag = rule.pinned ? (chinese ? '[必遵] ' : '[REQUIRED] ') : '';
    return `- ${pinTag}${scopeTag}${rule.instruction} (id:${rule.id})`;
  });
  const hasScopedRules = rules.some(rule => rule.scope !== 'global');
  const heading = chinese
    ? `## 互动硬性规则（${hasScopedRules ? subjectScopeInstruction(true) : '规范格式与语气，不得遗漏任何子问题'}）`
    : `## Hard Interaction Rules (${hasScopedRules ? subjectScopeInstruction(false) : 'govern format/tone per part; never omit any sub-question'})`;
  return `${heading}\n${lines.join('\n')}`;
}

export function renderedHardRulesCharCount(doc: HardRulesDocument): number {
  return ruleCharLength(renderHardRules(doc.rules));
}

/**
 * Fits whole rules within `maxChars` without EVER truncating a rule mid-sentence
 * or silently evicting an applicable explicit pin (`pinned === true` fits first).
 */
export function fitHardRulesWithinBudget(
  orderedRules: readonly MemoryHardRule[],
  maxChars: number,
): { selected: MemoryHardRule[]; omitted: MemoryHardRule[]; rendered: string } {
  orderedRules = orderedRules.filter(isHardRuleActive);
  if (orderedRules.length === 0) {
    return { selected: [], omitted: [], rendered: '' };
  }
  const pinned = orderedRules.filter(r => r.pinned);
  const unpinned = orderedRules.filter(r => !r.pinned);

  const selected: MemoryHardRule[] = [];
  const omitted: MemoryHardRule[] = [];

  for (const pin of pinned) {
    const next = [...selected, pin];
    if (ruleCharLength(renderHardRules(next)) <= maxChars || selected.length === 0) {
      selected.push(pin);
    } else {
      omitted.push(pin);
    }
  }
  for (const rule of unpinned) {
    const next = [...selected, rule];
    if (ruleCharLength(renderHardRules(next)) <= maxChars) {
      selected.push(rule);
    } else {
      omitted.push(rule);
    }
  }
  return {
    selected,
    omitted,
    rendered: renderHardRules(selected),
  };
}

/**
 * Enforces per-binding storage capacity (`MAX_STORED_HARD_RULES_PER_BINDING = 128`)
 * without ever evicting an existing `pinned` rule.
 */
export function enforceHardRulesStorageCapacity(
  doc: HardRulesDocument,
  maxPerBinding = MAX_STORED_HARD_RULES_PER_BINDING,
): HardRulesDocument {
  const rules = [...doc.rules];
  const byBinding = new Map<string, number[]>();
  rules.forEach((rule, idx) => {
    const key = bindingKeyOf(rule.binding, rule.scope);
    const list = byBinding.get(key) ?? [];
    list.push(idx);
    byBinding.set(key, list);
  });

  const droppedIndices = new Set<number>();
  for (const indices of byBinding.values()) {
    if (indices.length <= maxPerBinding) continue;
    let excess = indices.length - maxPerBinding;
    // Drop oldest unpinned rules in this binding first; NEVER drop a pinned rule silently.
    const unpinnedByOldest = indices
      .filter(i => !rules[i]!.pinned)
      .sort((i, j) => rules[i]!.updatedAt.localeCompare(rules[j]!.updatedAt));
    for (const victim of unpinnedByOldest) {
      if (excess <= 0) break;
      droppedIndices.add(victim);
      excess -= 1;
    }
    if (excess > 0) {
      throw new Error(
        `Invalid argument 'hard_rules': Pinned hard rules in binding exceed ${maxPerBinding} capacity; unpin or remove an existing pinned rule first.`,
      );
    }
  }
  if (droppedIndices.size === 0) return doc;
  return {
    ...doc,
    rules: rules.filter((_, idx) => !droppedIndices.has(idx)),
  };
}

/** Drops lowest-priority unpinned rules when `limitPolicy === 'enforce'` exceeds budget, never evicting pins silently. */
export function enforceHardRulesCharLimit(doc: HardRulesDocument, maxChars: number): HardRulesDocument {
  const capped = enforceHardRulesStorageCapacity(doc);
  const rules = [...capped.rules];
  const dropUnpinned = (): boolean => {
    let victimIdx = -1;
    for (let i = 0; i < rules.length; i += 1) {
      if (!rules[i]!.pinned) {
        if (victimIdx === -1 || rules[i]!.updatedAt < rules[victimIdx]!.updatedAt) {
          victimIdx = i;
        }
      }
    }
    if (victimIdx === -1) return false;
    rules.splice(victimIdx, 1);
    return true;
  };
  while (rules.length > MAX_STORED_HARD_RULES_PER_BINDING && dropUnpinned()) {
    // continue dropping unpinned
  }
  while (rules.length > 0 && ruleCharLength(renderHardRules(rules)) > maxChars) {
    if (!dropUnpinned()) break;
  }
  return { ...capped, rules };
}

export interface FrozenRuleSnapshotRef {
  id: string;
  instruction: string;
  scope?: string;
}

/**
 * Computes a compact mid-session `<memory_delta>` for rules modified after the
 * session snapshot was frozen, so additions, edits, and explicit revocations
 * take effect immediately without mutating the frozen `stableSystem` prefix.
 */
export function buildHardRulesDelta(
  currentRules: readonly MemoryHardRule[],
  frozenRuleIds: readonly string[],
  frozenAt: string,
  frozenRules?: readonly FrozenRuleSnapshotRef[],
): string | null {
  currentRules = currentRules.filter(isHardRuleActive);
  const frozenSet = new Set(frozenRuleIds);
  const currentSet = new Set(currentRules.map(r => r.id));
  const frozenById = new Map<string, FrozenRuleSnapshotRef>();
  for (const r of frozenRules ?? []) {
    frozenById.set(r.id, r);
  }
  const addedOrUpdated = currentRules.filter(rule => {
    if (!frozenSet.has(rule.id)) return true;
    const frozen = frozenById.get(rule.id);
    return (frozen !== undefined && (frozen.instruction !== rule.instruction
      || (frozen.scope !== undefined && normalizeRuleScope(frozen.scope) !== rule.scope)))
      || (frozenAt !== '' && rule.updatedAt > frozenAt);
  });
  const removedIds = frozenRuleIds.filter(id => !currentSet.has(id));
  if (addedOrUpdated.length === 0 && removedIds.length === 0) return null;

  const sampleText = [
    ...addedOrUpdated.map(r => `${r.instruction} ${r.scope}`),
    ...removedIds.map(id => frozenById.get(id)?.instruction ?? ''),
    ...currentRules.map(r => r.instruction),
  ].join(' ');
  const chinese = isChineseDominantText(sampleText);

  const lines: string[] = [];
  for (const r of addedOrUpdated) {
    const scopeTag = r.scope === 'global' ? '' : `[${r.scope}] `;
    lines.push(chinese
      ? `+ 新增/更新规则：${scopeTag}${r.instruction} (id:${r.id})`
      : `+ Added/updated rule: ${scopeTag}${r.instruction} (id:${r.id})`);
  }
  for (const id of removedIds) {
    const prev = frozenById.get(id);
    if (prev?.instruction) {
      const scopeTag = prev.scope && prev.scope !== 'global' ? `[${prev.scope}] ` : '';
      const prevChinese = isChineseDominantText(prev.instruction);
      lines.push(prevChinese
        ? `- 【已作废/撤回，立即停止执行】已失效规则「${scopeTag}${prev.instruction}」(id:${id})，从本轮起严禁再套用。`
        : `- [REVOKED - STOP IMMEDIATELY] Rule no longer applies: "${scopeTag}${prev.instruction}" (id:${id}); stop applying it from this turn onward.`);
    } else {
      lines.push(chinese
        ? `- 【已作废/撤回，立即停止执行】已移除旧规则 id：${id}`
        : `- [REVOKED - STOP IMMEDIATELY] Removed rule id: ${id}`);
    }
  }
  return addedOrUpdated.some(rule => rule.scope.startsWith('subject:'))
    ? `${subjectScopeInstruction(chinese)}\n${lines.join('\n')}`
    : lines.join('\n');
}
