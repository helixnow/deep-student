import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { registerContentDirtyChecker } from '@/shared/content/contentDirtyRegistry';
import { useChatReaderTabs } from '../useChatReaderTabs';
import { useChatReaderOutlet } from '../useChatReaderOutlet';

function setup(initialMobile: boolean) {
  const closed = vi.fn();
  const keys = vi.fn();
  const touches = vi.fn();
  let reader!: ReturnType<typeof useChatReaderTabs>;
  let panels!: ReturnType<typeof useChatReaderOutlet>;

  function Editor() {
    useEffect(() => () => { closed(); }, []);
    return <input aria-label="Document" defaultValue="Sheet 1" />;
  }
  function Shell({ mobile }: { mobile: boolean }) {
    reader = useChatReaderTabs();
    panels = useChatReaderOutlet(mobile, !!reader.openApp);
    const active = mobile ? panels.mobileResourcePanelOpen : panels.attachmentPreviewOpen || panels.canvasSidebarOpen;
    const track = useRef<HTMLDivElement>(null);
    useEffect(() => {
      const element = track.current;
      element?.addEventListener('touchstart', touches);
      return () => element?.removeEventListener('touchstart', touches);
    }, [mobile]);
    const slot = <div ref={panels.attach} hidden={!active || !reader.openApp} />;
    return (
      <main onKeyDown={keys}>
        {mobile ? <div ref={track} data-testid="mobile">{slot}</div> : null}
        {!mobile && <section data-testid="desktop">{slot}</section>}
        {panels.host && reader.mountedTabs.length > 0 && createPortal(
          reader.mountedTabs.map(tab => <Editor key={tab.tabId} />), panels.host,
        )}
      </main>
    );
  }
  const view = render(<Shell mobile={initialMobile} />);
  const rotate = (mobile: boolean) => view.rerender(<Shell mobile={mobile} />);
  const open = (mobile: boolean) => act(() => {
    reader.setOpenApp({ type: 'note', id: 'draft', title: 'Draft', sourceSessionId: 'chat_a', sourceMessageId: 'origin' });
    if (mobile) panels.setMobileResourcePanelOpen(true);
    else panels.setAttachmentPreviewOpen(true);
  });
  open(initialMobile);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '说明' } });
  return { input, rotate, closed, keys, touches, panels: () => panels, reader: () => reader, view };
}

describe('reader across the chat shell breakpoint', () => {
  it('moves a single live editor between phone and desktop layouts without losing input or events', () => {
    const { input, rotate, closed, keys, touches, view } = setup(true);
    rotate(false);
    expect(screen.getByTestId('desktop')).toContainElement(input);
    expect(screen.getByRole('textbox')).toBe(input);
    expect(input).toHaveValue('说明');
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(keys).toHaveBeenCalledOnce();
    rotate(true);
    expect(screen.getByTestId('mobile')).toContainElement(input);
    expect(screen.getByRole('textbox')).toBe(input);
    fireEvent.touchStart(input);
    expect(touches).toHaveBeenCalledOnce();
    expect(closed).not.toHaveBeenCalled();
    view.unmount();
    expect(closed).toHaveBeenCalledOnce();
    expect(input.isConnected).toBe(false);
  });

  it('keeps a collapsed document closed, including a file originally opened in the library', () => {
    const { panels, input, rotate, closed } = setup(false);
    act(() => {
      panels().setCanvasSidebarOpen(true);
      panels().setAttachmentPreviewOpen(false);
    });
    rotate(true);
    expect(screen.getByRole('textbox')).toBe(input);
    act(() => panels().setMobileResourcePanelOpen(false));
    rotate(false);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(panels().canvasSidebarOpen).toBe(false);
    act(() => panels().setAttachmentPreviewOpen(true));
    expect(screen.getByRole('textbox')).toBe(input);
    expect(closed).not.toHaveBeenCalled();
  });

  it('detaches the previous conversation while retaining its hidden unsaved editor', () => {
    const unregister = registerContentDirtyChecker('note', 'draft', () => true);
    try {
      const { panels, input, rotate, reader, closed } = setup(false);
      act(() => {
        reader().resetReader();
        panels().setAttachmentPreviewOpen(false);
        panels().setMobileResourcePanelOpen(false);
      });
      rotate(true);
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(reader().openApp).toBeNull();
      expect(reader().tabs).toHaveLength(0);
      expect(closed).not.toHaveBeenCalled();
      act(() => {
        reader().setOpenApp({ type: 'note', id: 'draft', title: 'Draft' });
        panels().setMobileResourcePanelOpen(true);
      });
      expect(screen.getByRole('textbox')).toBe(input);
      expect(input).toHaveValue('说明');
      expect(reader().openApp?.sourceSessionId).toBeUndefined();
      expect(reader().openApp?.sourceMessageId).toBeUndefined();
    } finally {
      unregister();
    }
  });

  it('unmounts a clean file on session reset and leaves no reader in the new session', () => {
    const { input, reader, rotate, closed } = setup(true);
    act(() => reader().resetReader());
    rotate(false);
    expect(input.isConnected).toBe(false);
    expect(closed).toHaveBeenCalledOnce();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
