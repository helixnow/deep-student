import { useCallback, useState } from 'react';

/**
 * A phone rotation can change the entire shell (sliding screens vs. split pane).
 * Move one reader host between those shells without remounting its live editors.
 * The two toolbars and the library/sandbox keep their existing layout owners.
 */
export function useChatReaderOutlet(mobile: boolean, hasDocument: boolean) {
  const [host] = useState(() => {
    if (typeof document === 'undefined') return null;
    const element = document.createElement('div');
    element.className = 'h-full min-h-0 min-w-0';
    return element;
  });
  const attach = useCallback((slot: HTMLDivElement | null) => {
    if (!host) return;
    if (slot) slot.appendChild(host);
    else host.remove();
  }, [host]);

  const [attachmentPreviewOpen, setAttachmentPreviewOpen] = useState(false);
  const [mobileResourcePanelOpen, setMobileResourcePanelOpen] = useState(false);
  const [canvasSidebarOpen, setCanvasSidebarOpen] = useState(false);
  const [previousMobile, setPreviousMobile] = useState(mobile);

  // Transfer visibility before the next child commit. A transient inactive
  // render would stop playback, and a closed document must stay closed.
  if (previousMobile !== mobile) {
    setPreviousMobile(mobile);
    if (hasDocument) {
      if (mobile) {
        setMobileResourcePanelOpen(attachmentPreviewOpen || canvasSidebarOpen);
        setAttachmentPreviewOpen(false);
      } else {
        setAttachmentPreviewOpen(mobileResourcePanelOpen);
        setMobileResourcePanelOpen(false);
        if (!mobileResourcePanelOpen) setCanvasSidebarOpen(false);
      }
    }
  }

  return {
    host, attach, attachmentPreviewOpen, setAttachmentPreviewOpen,
    mobileResourcePanelOpen, setMobileResourcePanelOpen, canvasSidebarOpen, setCanvasSidebarOpen,
  };
}
