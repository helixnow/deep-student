import { useEffect, useRef, useState } from 'react';
import i18n from 'i18next';
import type { AttachmentMeta } from '../../core/types/common';
import { INPUT_BAR_CONFIG, getFileExtension } from './inputBarConfig';
import {
  SessionDraftLruStore as BaseSessionDraftLruStore,
  type SaveSessionDraftInput,
  type SessionDraftLruStoreOptions,
  type SessionDraftRecord,
  type SessionDraftTripletKeyInput,
} from './composerOpenChamberEnhancements';
import { registerSessionDraftLruClearer } from './useInputBarV2';
import { filterPersistableDraftAttachments } from './attachmentUploadValidation';

export const MOBILE_DOCK_CLEARANCE_CSS_EXPR =
  'max(var(--wb-mobile-dock-clearance, 0px), var(--mobile-dock-height, 0px), var(--wb-dock-clearance, 0px))';
export const MOBILE_DOCK_REVEALED_FALLBACK_PX = 76;

export interface MobileDockClearanceSnapshot {
  revealed: boolean;
  clearancePx: number;
}

function parseCssPx(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : 0;
}

export function readMobileDockClearanceSnapshot(
  anchorEl?: HTMLElement | null,
): MobileDockClearanceSnapshot {
  if (typeof document === 'undefined') {
    return { revealed: false, clearancePx: 0 };
  }
  const targets: HTMLElement[] = [document.documentElement];
  const wbDesktop = anchorEl?.closest<HTMLElement>('[data-wb-desktop]');
  const wbRoot = anchorEl?.closest<HTMLElement>('[data-wb-workbench-root]');
  if (wbDesktop && wbDesktop !== document.documentElement) targets.push(wbDesktop);
  if (wbRoot && wbRoot !== document.documentElement && wbRoot !== wbDesktop) targets.push(wbRoot);

  let revealed = false;
  let clearancePx = 0;

  for (const el of targets) {
    if (el.getAttribute('data-wb-dock-revealed') === 'true') {
      revealed = true;
    }
    const inlineVars = [
      el.style.getPropertyValue('--wb-mobile-dock-clearance'),
      el.style.getPropertyValue('--mobile-dock-height'),
      el.style.getPropertyValue('--wb-dock-clearance'),
    ];
    for (const raw of inlineVars) {
      const px = parseCssPx(raw);
      if (px > clearancePx) clearancePx = px;
    }
    if (clearancePx === 0 && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const computed = window.getComputedStyle(el);
      const computedVars = [
        computed.getPropertyValue('--wb-mobile-dock-clearance'),
        computed.getPropertyValue('--mobile-dock-height'),
        computed.getPropertyValue('--wb-dock-clearance'),
      ];
      for (const raw of computedVars) {
        const px = parseCssPx(raw);
        if (px > clearancePx) clearancePx = px;
      }
    }
  }

  if (revealed && clearancePx === 0) {
    clearancePx = MOBILE_DOCK_REVEALED_FALLBACK_PX;
  }
  return { revealed: revealed || clearancePx > 0, clearancePx };
}

const CAMERA_IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'heic',
  'heif',
  'gif',
]);

export function isCameraImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  if (file.type && file.type.startsWith('image/')) return true;
  const ext = getFileExtension(file.name);
  return CAMERA_IMAGE_EXTENSIONS.has(ext);
}

export function scheduleIdle(callback: () => void, timeout = INPUT_BAR_CONFIG.delays.idle): () => void {
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(callback, { timeout });
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(callback, timeout);
  return () => clearTimeout(id);
}

export const LARGE_PASTE_PILL_CHAR_THRESHOLD = 1000;
export const LARGE_PASTE_PILL_LINE_THRESHOLD = 20;
export const MAX_PASTED_PILLS = 10;

export interface PastedTextPill {
  id: string;
  content: string;
  charCount: number;
  lineCount: number;
  summaryLabel: string;
  createdAtMs: number;
}

export function shouldCollapsePasteAsPill(text: string): boolean {
  if (!text || text.trim().length === 0) return false;
  if (text.length > LARGE_PASTE_PILL_CHAR_THRESHOLD) return true;
  return text.split(/\r\n|\r|\n/).length > LARGE_PASTE_PILL_LINE_THRESHOLD;
}

let pastedTextPillSeq = 0;

export function formatPastedTextPillSummary(charCount: number, lineCount: number): string {
  return i18n.t('chatV2:inputBar.pastedSnippetSummary', {
    charCount,
    lineCount,
    defaultValue: '已粘贴 {{charCount}} 字符 · {{lineCount}} 行',
  });
}

export function createPastedTextPill(content: string): PastedTextPill {
  pastedTextPillSeq += 1;
  const charCount = content.length;
  const lineCount = content.split(/\r\n|\r|\n/).length;
  return {
    id: `paste-pill-${Date.now()}-${pastedTextPillSeq}`,
    content,
    charCount,
    lineCount,
    summaryLabel: formatPastedTextPillSummary(charCount, lineCount),
    createdAtMs: Date.now(),
  };
}

export function expandInputWithPills(
  inputValue: string,
  pills: readonly PastedTextPill[],
): string {
  if (pills.length === 0) return inputValue;
  const pillsBlock = pills.map((pill) => pill.content).join('\n\n');
  if (!inputValue || inputValue.trim().length === 0) {
    return inputValue ? `${pillsBlock}\n\n${inputValue}` : pillsBlock;
  }
  return `${pillsBlock}\n\n${inputValue}`;
}

export interface FloatingPreemptControlState {
  isStreaming: boolean;
  hasDraftText: boolean;
  isExecutingCommand?: boolean;
}

export function shouldShowFloatingPreemptControl({
  isStreaming,
  hasDraftText,
  isExecutingCommand = false,
}: FloatingPreemptControlState): boolean {
  return Boolean(isStreaming && hasDraftText && !isExecutingCommand);
}

export interface ComposerDraftInput extends SaveSessionDraftInput {
  attachments?: AttachmentMeta[];
  pastedPills?: readonly PastedTextPill[];
}

export interface ComposerDraftRecord extends SessionDraftRecord {
  attachments: AttachmentMeta[];
  pastedPills: PastedTextPill[];
}

const INTERNAL_DRAFT_PILL_SENTINEL = '__composer_pill__:';
const INTERNAL_DRAFT_ATTACHMENT_SENTINEL = '__composer_att__:';

export class SessionDraftLruStore extends BaseSessionDraftLruStore {
  private readonly extraByCompositeKey = new Map<
    string,
    { attachments: AttachmentMeta[]; pastedPills: PastedTextPill[] }
  >();

  constructor(optionsOrMaxEntries: number | SessionDraftLruStoreOptions = 16) {
    super(
      typeof optionsOrMaxEntries === 'number'
        ? { maxEntries: optionsOrMaxEntries }
        : optionsOrMaxEntries,
    );
  }

  private pruneEvictedExtras(): void {
    const activeKeys = new Set(super.listDrafts().map((item) => item.compositeKey));
    for (const key of this.extraByCompositeKey.keys()) {
      if (!activeKeys.has(key)) {
        this.extraByCompositeKey.delete(key);
      }
    }
  }

  override setDraft(
    identityOrCompositeKey: string | SessionDraftTripletKeyInput,
    input: ComposerDraftInput,
  ): ComposerDraftRecord | null {
    const attachments = filterPersistableDraftAttachments(input.attachments);
    const pastedPills = input.pastedPills
      ? input.pastedPills.map((pill) => ({ ...pill }))
      : [];
    const userPastedSessionIds = (input.pastedSessionIds ?? []).filter(
      (id) =>
        !id.startsWith(INTERNAL_DRAFT_PILL_SENTINEL) &&
        !id.startsWith(INTERNAL_DRAFT_ATTACHMENT_SENTINEL),
    );
    const sentinelIds = [
      ...userPastedSessionIds,
      ...pastedPills.map((pill) => `${INTERNAL_DRAFT_PILL_SENTINEL}${pill.id}`),
      ...(attachments.length > 0
        ? [`${INTERNAL_DRAFT_ATTACHMENT_SENTINEL}${attachments.length}`]
        : []),
    ];

    const base = super.setDraft(identityOrCompositeKey, {
      ...input,
      pastedSessionIds: sentinelIds,
    });

    if (!base) {
      this.pruneEvictedExtras();
      return null;
    }

    this.extraByCompositeKey.set(base.compositeKey, {
      attachments,
      pastedPills,
    });
    this.pruneEvictedExtras();
    return this.getDraft(base.compositeKey);
  }

  override saveDraft(
    identityOrCompositeKey: string | SessionDraftTripletKeyInput,
    input: ComposerDraftInput,
  ): ComposerDraftRecord | null {
    return this.setDraft(identityOrCompositeKey, input);
  }

  override getDraft(
    identityOrCompositeKey: string | SessionDraftTripletKeyInput,
  ): ComposerDraftRecord | null {
    const base = super.getDraft(identityOrCompositeKey);
    if (!base) {
      return null;
    }
    const extra = this.extraByCompositeKey.get(base.compositeKey);
    return {
      ...base,
      pastedSessionIds: base.pastedSessionIds.filter(
        (id) =>
          !id.startsWith(INTERNAL_DRAFT_PILL_SENTINEL) &&
          !id.startsWith(INTERNAL_DRAFT_ATTACHMENT_SENTINEL),
      ),
      attachments: filterPersistableDraftAttachments(extra?.attachments),
      pastedPills: extra?.pastedPills
        ? extra.pastedPills.map((pill) => ({ ...pill }))
        : [],
    };
  }

  override deleteDraft(
    identityOrCompositeKey: string | SessionDraftTripletKeyInput,
  ): boolean {
    const existing = super.getDraft(identityOrCompositeKey);
    if (existing) {
      this.extraByCompositeKey.delete(existing.compositeKey);
    }
    return super.deleteDraft(identityOrCompositeKey);
  }

  override clear(): void {
    this.extraByCompositeKey.clear();
    super.clear();
  }
}

export const globalSessionDraftLru = new SessionDraftLruStore(16);

if (typeof registerSessionDraftLruClearer === 'function') {
  registerSessionDraftLruClearer((sid: string) => {
    globalSessionDraftLru.deleteDraft(sid);
  });
}

export type FloatingPanelMotion = 'closed' | 'opening' | 'open' | 'closing';
export type DeferredPanelState = { shouldRender: boolean; motionState: FloatingPanelMotion };

export const useDeferredOpen = (open: boolean, delay = 220): DeferredPanelState => {
  const [shouldRender, setShouldRender] = useState(open);
  const [motionState, setMotionState] = useState<FloatingPanelMotion>(
    open ? 'open' : 'closed'
  );
  const renderRef = useRef(shouldRender);

  useEffect(() => {
    renderRef.current = shouldRender;
  }, [shouldRender]);

  useEffect(() => {
    let frame1: number | null = null;
    let frame2: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    if (open) {
      setShouldRender(true);
      setMotionState('opening');
      frame1 = requestAnimationFrame(() => {
        frame2 = requestAnimationFrame(() => setMotionState('open'));
      });
    } else if (renderRef.current) {
      setMotionState('closing');
      timer = setTimeout(() => {
        setMotionState('closed');
        setShouldRender(false);
      }, delay);
    } else {
      setMotionState('closed');
    }

    return () => {
      if (frame1 !== null) cancelAnimationFrame(frame1);
      if (frame2 !== null) cancelAnimationFrame(frame2);
      if (timer) clearTimeout(timer);
    };
  }, [open, delay]);

  return { shouldRender, motionState };
};
