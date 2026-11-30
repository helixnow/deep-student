import React, { createContext, useCallback, useContext, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/utils/cn';

interface PreviewToolbarSlotContextValue {
  embeddedActionsHost: HTMLElement | null;
  setEmbeddedActionsHost: (el: HTMLElement | null) => void;
  shellTrailingHost: HTMLElement | null;
  setShellTrailingHost: (el: HTMLElement | null) => void;
}

const PreviewToolbarSlotContext = createContext<PreviewToolbarSlotContextValue | null>(null);

export const PreviewToolbarSlotProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [embeddedActionsHost, setEmbeddedActionsHostState] = useState<HTMLElement | null>(null);
  const [shellTrailingHost, setShellTrailingHostState] = useState<HTMLElement | null>(null);

  const setEmbeddedActionsHost = useCallback((el: HTMLElement | null) => {
    setEmbeddedActionsHostState((prev) => (prev === el ? prev : el));
  }, []);

  const setShellTrailingHost = useCallback((el: HTMLElement | null) => {
    setShellTrailingHostState((prev) => (prev === el ? prev : el));
  }, []);

  return (
    <PreviewToolbarSlotContext.Provider
      value={{
        embeddedActionsHost,
        setEmbeddedActionsHost,
        shellTrailingHost,
        setShellTrailingHost,
      }}
    >
      {children}
    </PreviewToolbarSlotContext.Provider>
  );
};

export function usePreviewToolbarSlots(): PreviewToolbarSlotContextValue | null {
  return useContext(PreviewToolbarSlotContext);
}

/**
 * Mounted inside a child previewer's own single top toolbar (Image, PDF, EPUB, Media, XMind)
 * so FilePreviewAppWindow can portal its shell actions (Save / Print / Reference-to-Chat)
 * into the child's single toolbar instead of stacking a second top toolbar row.
 */
export const PreviewEmbeddedToolbarActionsSlot: React.FC<{ className?: string }> = ({ className }) => {
  const ctx = useContext(PreviewToolbarSlotContext);
  if (!ctx) return null;
  return (
    <div
      ref={ctx.setEmbeddedActionsHost}
      data-preview-embedded-actions-slot=""
      className={cn('inline-flex shrink-0 items-center gap-0.5 empty:hidden', className)}
    />
  );
};

/**
 * Allows lightweight child metadata bars (such as TextFilePreview's FileMetaBar) to merge
 * into FilePreviewAppWindow's single top toolbar when hosted inside a preview window,
 * falling back to inline rendering when standalone (e.g. Classic LearningHub tabs).
 */
export function usePreviewShellTrailingHost(): HTMLElement | null {
  return useContext(PreviewToolbarSlotContext)?.shellTrailingHost ?? null;
}

export const PreviewPortal: React.FC<{
  container: HTMLElement | null;
  children: React.ReactNode;
}> = ({ container, children }) => {
  if (!container) return null;
  return createPortal(children, container);
};
