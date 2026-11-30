/**
 * Inline Interactive SVG Image Occlusion Card Builder Host.
 *
 * Entry points:
 * 1. Global `'ds:open-image-occlusion-builder'` CustomEvent (e.g. from PDF region capture
 *    or Flashcards TodayScreen mobile header), guarded by a singleton owner stack so
 *    split-pane hosts always route to the active visible host.
 * 2. Optional `onInlineOpenRequest` hook so FlashcardsApp routes directly into LibraryScreen's
 *    inline card composer (`draftMode === 'occlusion'`).
 * 3. Controlled `open` / `onOpenChange` props for standalone inline panels and unit tests.
 */
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import {
  ImageOcclusionBuilderPanel,
  MIN_OCCLUSION_DRAW_PX,
  type EditableOcclusionBox,
  type ImageOcclusionBuilderPanelProps,
  type ImageOcclusionBuilderSaveBridge,
  type OpenImageOcclusionBuilderDetail,
} from './ImageOcclusionBuilderPanel';

export {
  ImageOcclusionBuilderPanel,
  MIN_OCCLUSION_DRAW_PX,
  type EditableOcclusionBox,
  type ImageOcclusionBuilderPanelProps,
  type ImageOcclusionBuilderSaveBridge,
  type OpenImageOcclusionBuilderDetail,
};

export const OPEN_IMAGE_OCCLUSION_BUILDER_EVENT = 'ds:open-image-occlusion-builder';

export function openImageOcclusionBuilder(detail: OpenImageOcclusionBuilderDetail = {}): void {
  dispatchTypedEvent(OPEN_IMAGE_OCCLUSION_BUILDER_EVENT, detail);
}

// Module-level singleton owner registry so mounting <ImageOcclusionBuilderModal /> in
// NotesCrepeEditor, EnhancedPdfViewer, and FlashcardsApp never opens duplicate panels,
// while always routing events to the currently visible & focused/active host window.
interface MountedBuilderOwner {
  ownerId: string;
  getIsActive: () => boolean | undefined;
  getAnchor: () => HTMLElement | null;
}

const mountedBuilderOwners: MountedBuilderOwner[] = [];

function registerBuilderOwner(owner: MountedBuilderOwner): () => void {
  const existingIdx = mountedBuilderOwners.findIndex((item) => item.ownerId === owner.ownerId);
  if (existingIdx >= 0) {
    mountedBuilderOwners[existingIdx] = owner;
  } else {
    mountedBuilderOwners.push(owner);
  }
  return () => {
    const idx = mountedBuilderOwners.findIndex((item) => item.ownerId === owner.ownerId);
    if (idx >= 0) {
      mountedBuilderOwners.splice(idx, 1);
    }
  };
}

function isOwnerHostHidden(anchor: HTMLElement | null): boolean {
  if (!anchor || !anchor.isConnected) return true;
  if (anchor.parentElement?.closest('[hidden], [inert], [aria-hidden="true"]')) return true;

  const canReadStyle = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';
  let current: HTMLElement | null = anchor.parentElement;
  while (current && current !== document.documentElement) {
    if ((current as HTMLElement & { inert?: boolean }).inert === true) return true;
    if (
      current.getAttribute('data-window-minimized') === 'true'
      || current.getAttribute('data-occluded') === 'true'
    ) {
      return true;
    }
    if (canReadStyle) {
      const style = window.getComputedStyle(current);
      if (
        style.display === 'none'
        || style.visibility === 'hidden'
        || style.visibility === 'collapse'
        || (style.opacity === '0' && style.pointerEvents === 'none')
      ) {
        return true;
      }
    }
    current = current.parentElement;
  }

  const bodyRect = typeof document !== 'undefined' ? document.body?.getBoundingClientRect() : null;
  const hasRealLayout = Boolean(bodyRect && (bodyRect.width > 0 || bodyRect.height > 0));
  if (hasRealLayout && anchor.offsetParent === null) {
    return true;
  }

  return false;
}

function scoreBuilderOwner(owner: MountedBuilderOwner): number {
  const anchor = owner.getAnchor();
  const hidden = isOwnerHostHidden(anchor);
  const explicitActive = owner.getIsActive();

  let score = hidden ? -1000 : 0;
  if (explicitActive === true) score += 100;
  else if (explicitActive === false) score -= 200;

  if (!hidden && anchor) {
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const hostContainer = anchor.closest('[data-wb-window], [data-flashcards-app], [role="tabpanel"], main');
    if (hostContainer && activeEl && activeEl !== document.body && hostContainer.contains(activeEl)) {
      score += 500;
    } else if (
      anchor.closest('[data-wb-window][data-focused="true"], [data-wb-window][data-active="true"]')
    ) {
      score += 250;
    }
  }

  return score;
}

function isPrimaryBuilderOwner(ownerId: string): boolean {
  if (mountedBuilderOwners.length <= 1) return true;
  let bestOwner: MountedBuilderOwner = mountedBuilderOwners[0]!;
  let bestScore = scoreBuilderOwner(bestOwner);
  for (let i = 1; i < mountedBuilderOwners.length; i += 1) {
    const candidate = mountedBuilderOwners[i]!;
    const score = scoreBuilderOwner(candidate);
    if (score >= bestScore) {
      bestOwner = candidate;
      bestScore = score;
    }
  }
  return bestOwner.ownerId === ownerId;
}

export interface ImageOcclusionBuilderModalProps {
  /** Optional controlled open state (defaults to global event-driven singleton mode). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  initialDetail?: OpenImageOcclusionBuilderDetail;
  defaultDeckName?: string;
  /** Whether the surrounding host window/tab is currently active/visible. */
  isActive?: boolean;
  /** Optional callback invoked when cards are saved. */
  onSaved?: (count: number) => void;
  /**
   * Optional interceptor allowing a host (such as FlashcardsApp) to route open requests
   * directly into its own inline composer instead of rendering a standalone docked panel.
   */
  onInlineOpenRequest?: (detail: OpenImageOcclusionBuilderDetail) => boolean;
}

export const ImageOcclusionBuilderModal: React.FC<ImageOcclusionBuilderModalProps> = ({
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  initialDetail,
  defaultDeckName,
  isActive,
  onSaved,
  onInlineOpenRequest,
}) => {
  const ownerId = useId();
  const titleId = useId();
  const hostAnchorRef = useRef<HTMLSpanElement | null>(null);
  const isActiveRef = useRef<boolean | undefined>(isActive);
  isActiveRef.current = isActive;
  const onInlineOpenRequestRef = useRef(onInlineOpenRequest);
  onInlineOpenRequestRef.current = onInlineOpenRequest;

  const isControlled = controlledOpen !== undefined;
  const [internalOpen, setInternalOpen] = useState(false);
  const [eventDetail, setEventDetail] = useState<OpenImageOcclusionBuilderDetail | undefined>(initialDetail);
  const [sessionKey, setSessionKey] = useState(0);
  const open = isControlled ? controlledOpen : internalOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setInternalOpen(next);
      }
      controlledOnOpenChange?.(next);
    },
    [isControlled, controlledOnOpenChange],
  );

  useEffect(() => {
    if (isControlled) return;
    const unregister = registerBuilderOwner({
      ownerId,
      getIsActive: () => isActiveRef.current,
      getAnchor: () => hostAnchorRef.current,
    });
    const handleOpenEvent = (detail: OpenImageOcclusionBuilderDetail) => {
      if (!isPrimaryBuilderOwner(ownerId)) return;
      if (onInlineOpenRequestRef.current?.(detail)) {
        return;
      }
      setEventDetail(detail);
      setSessionKey((seq) => seq + 1);
      setInternalOpen(true);
    };
    const unlisten = addTypedEventListener(OPEN_IMAGE_OCCLUSION_BUILDER_EVENT, handleOpenEvent);
    return () => {
      unlisten();
      unregister();
    };
  }, [isControlled, ownerId]);

  const prevControlledOpenRef = useRef(false);
  useEffect(() => {
    if (isControlled && controlledOpen && !prevControlledOpenRef.current) {
      setSessionKey((seq) => seq + 1);
    }
    prevControlledOpenRef.current = Boolean(controlledOpen);
  }, [isControlled, controlledOpen]);

  const effectiveDetail = isControlled ? initialDetail : eventDetail;

  return (
    <>
      <span
        ref={hostAnchorRef}
        aria-hidden="true"
        data-occlusion-builder-host=""
        style={{
          position: 'absolute',
          width: 0,
          height: 0,
          overflow: 'hidden',
          pointerEvents: 'none',
        }}
      />
      {open ? (
        <section
          role="region"
          aria-labelledby={titleId}
          className="w-full shrink-0 border-t border-border/60 bg-card px-4 pb-3 text-foreground"
          data-testid="image-occlusion-builder-modal"
        >
          <ImageOcclusionBuilderPanel
            key={sessionKey}
            titleId={titleId}
            initialDetail={effectiveDetail}
            defaultDeckName={defaultDeckName}
            onCancel={() => setOpen(false)}
            onSaved={(count) => {
              onSaved?.(count);
              setOpen(false);
            }}
          />
        </section>
      ) : null}
    </>
  );
};

export default ImageOcclusionBuilderModal;
