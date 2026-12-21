import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewLayerRenderer } from '@/app/components/ViewLayerRenderer';
import { MobileLayoutProvider } from '@/components/layout/MobileLayoutContext';
import { MobileHeaderProvider } from '@/components/layout/MobileHeaderContext';
import { MobileSlidingLayout } from '@/components/layout/MobileSlidingLayout';
import { DsAlertDialog, DsDialog } from '@/components/ui/DsDialog';
import {
  AppMenu, AppMenuContent, AppMenuItem, AppMenuSub, AppMenuSubContent, AppMenuSubTrigger, AppMenuTrigger,
} from '@/components/ui/app-menu/AppMenu';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/shad/Select';
import { InputBarUI } from '@/features/chat/components/input-bar/InputBarUI';
import { createDefaultPanelStates } from '@/features/chat/core/types/common';
import { useSettingsMobileShell } from '@/features/settings/components/useSettingsMobileShell';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { getKeyboardHeight } from '@/hooks/useKeyboardHeight';
import {
  BACK_PRIORITY, hasOpenRadixOverlayBesides, installAndroidBackBridge, registerBackHandler,
  registerVisibilityGuardedBackHandler,
} from '../androidBackCoordinator';

vi.mock('@/hooks/usePdfProcessingProgress', () => ({ usePdfProcessingProgress: vi.fn() }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false, dropZoneProps: {} }),
}));

const page = vi.fn(() => true);
const disposers: Array<() => void> = [];
const back = () => act(() => { expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true); });
const viewport = Object.assign(new EventTarget(), { width: 360, height: 800, offsetTop: 0, scale: 1 });

beforeEach(() => {
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), { media, matches: false }));
  viewport.height = 800;
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800);
  // jsdom has no layout. Keep the real view, window, inert and popup state checks.
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
    return this.parentElement;
  });
  installAndroidBackBridge();
  disposers.push(registerBackHandler(page, BACK_PRIORITY.navigation));
});

afterEach(() => {
  cleanup();
  disposers.splice(0).forEach(dispose => dispose());
  delete window.__DEEP_STUDENT_HANDLE_BACK__;
  page.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Actions() {
  return (
    <AppMenu>
      <AppMenuTrigger asChild><button type="button">Actions</button></AppMenuTrigger>
      <AppMenuContent>
        <AppMenuSub openOnClick>
          <AppMenuSubTrigger>More</AppMenuSubTrigger>
          <AppMenuSubContent><AppMenuItem>Copy</AppMenuItem></AppMenuSubContent>
        </AppMenuSub>
      </AppMenuContent>
    </AppMenu>
  );
}

function Chat() {
  const [panels, setPanels] = useState(() => ({ ...createDefaultPanelStates(), attachment: true }));
  return (
    <ContainerSizeProvider width={360}>
      <MobileLayoutProvider>
        <Actions />
        <InputBarUI
          inputValue="待发消息 / draft" placeholder="Message" canSend canAbort={false} isStreaming={false}
          attachments={[]} panelStates={panels} onInputChange={vi.fn()} onSend={vi.fn()}
          onAbort={vi.fn()} onAddAttachment={vi.fn()} onUpdateAttachment={vi.fn()}
          onRemoveAttachment={vi.fn()} onClearAttachments={vi.fn()}
          onSetPanelState={(panel, open) => setPanels(prev => ({ ...prev, [panel]: open }))}
        />
        <output>{panels.attachment ? 'expanded' : 'collapsed'}</output>
      </MobileLayoutProvider>
    </ContainerSizeProvider>
  );
}

describe('system back through the installed native bridge', () => {
  it('backs out of a submenu, its menu, then the chat panel, restoring keyboard focus', async () => {
    render(<Chat />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    fireEvent.click(trigger);
    const more = screen.getByRole('menuitem', { name: 'More' });
    fireEvent.keyDown(more, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Copy' })).toHaveFocus());
    back();
    expect(more).toHaveFocus();
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    back();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('expanded')).toBeInTheDocument();
    back();
    expect(screen.getByText('collapsed')).toBeInTheDocument();
    expect(page).not.toHaveBeenCalled();
    back();
    expect(page).toHaveBeenCalledOnce();
  });

  it('dismisses only a shown IME, even with adjustResize and a zero keyboard inset', () => {
    render(<Chat />);
    const input = screen.getByRole('textbox', { name: 'Message' });
    act(() => {
      input.focus();
      viewport.height = 510;
      vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(510);
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(getKeyboardHeight()).toBe(290);
    back();
    expect(input).not.toHaveFocus();
    expect(input).toHaveValue('待发消息 / draft');
    expect(screen.getByText('expanded')).toBeInTheDocument();
    back();
    expect(screen.getByText('collapsed')).toBeInTheDocument();
    expect(page).not.toHaveBeenCalled();
  });

  it('skips a menu whose trigger is in a cached, still painted backdrop', () => {
    const view = (active: boolean) => (
      <ViewLayerRenderer view="chat-v2" currentView={active ? 'chat-v2' : 'settings'}
        visitedViews={{ has: () => true }} isBackdrop={!active}>
        <Actions />
      </ViewLayerRenderer>
    );
    const app = render(view(true));
    const trigger = screen.getByRole('button', { name: 'Actions' });
    fireEvent.click(trigger);
    app.rerender(view(false));
    back();
    expect(page).toHaveBeenCalledOnce();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    app.rerender(view(true));
    back();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('ignores an inert editor, a background window, and a layer transitioning out', () => {
    const close = vi.fn(() => true);
    const view = (active: boolean, focused: boolean) => (
      <ViewLayerRenderer view="learning-hub" currentView={active ? 'learning-hub' : 'chat-v2'}
        visitedViews={{ has: () => true }}>
        <div data-wb-window="" data-focused={focused || undefined}><div data-testid="editor" /></div>
      </ViewLayerRenderer>
    );
    const app = render(view(true, true));
    const editor = screen.getByTestId('editor');
    editor.getClientRects = () => [editor.getBoundingClientRect()] as unknown as DOMRectList;
    disposers.push(registerVisibilityGuardedBackHandler({ current: editor }, close));
    editor.parentElement!.setAttribute('inert', '');
    back();
    editor.parentElement!.removeAttribute('inert');
    app.rerender(view(true, false));
    back();
    app.rerender(view(false, true));
    back();
    expect(close).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(3);
    app.rerender(view(true, true));
    back();
    expect(close).toHaveBeenCalledOnce();
  });

  it('does not synthesize Escape for hidden or closing poppers or a static listbox', () => {
    render(<>
      <div hidden><div role="dialog" data-state="open" /></div>
      <div aria-hidden="true"><div role="alertdialog" data-state="open" /></div>
      <div style={{ display: 'none' }}><div role="dialog" data-state="open" /></div>
      <div data-radix-popper-content-wrapper=""><div role="dialog" data-state="closed" /></div>
      <div role="listbox" />
    </>);
    expect(hasOpenRadixOverlayBesides(null)).toBe(false);
    back();
    expect(page).toHaveBeenCalledOnce();
  });

  it('delivers Escape to the popup when focus still belongs to the underlying editor', () => {
    const editor = vi.fn();
    const popup = vi.fn();
    render(<><textarea aria-label="draft" onKeyDown={editor} /><div role="dialog" data-state="open" onKeyDown={popup} /></>);
    screen.getByRole('textbox').focus();
    back();
    expect(editor).not.toHaveBeenCalled();
    expect(popup).toHaveBeenCalledOnce();
    expect(page).not.toHaveBeenCalled();
  });
});

function SettingsPanel() {
  const shell = useSettingsMobileShell({
    activeTab: 'apis', isSmallScreen: true, isActive: true, handleSave: vi.fn(),
    configLoadedRef: React.useRef(true), loading: false, onBack: vi.fn(),
  });
  return (
    <ContainerSizeProvider width={430}>
      <MobileLayoutProvider>
        <MobileHeaderProvider>
          <MobileSlidingLayout
            sidebar={null} showSidebarAppNavigation={false}
            rightPanel={
              <Select>
                <SelectTrigger aria-label="Provider" />
                <SelectContent>
                  <SelectItem value="a">First</SelectItem>
                  <SelectItem value="b">Second</SelectItem>
                </SelectContent>
              </Select>
            }
            screenPosition={shell.screenPosition} onScreenPositionChange={shell.setScreenPosition}
          >
            <button type="button" onClick={() => {
              shell.setMobileNavView('content');
              shell.setMobileVendorDetailOpen(true);
              shell.setScreenPosition('right');
            }}>Edit</button>
          </MobileSlidingLayout>
          <output>{shell.screenPosition}/{shell.mobileNavView}/{String(shell.mobileVendorDetailOpen)}</output>
        </MobileHeaderProvider>
      </MobileLayoutProvider>
    </ContainerSizeProvider>
  );
}

it('closes a Radix selector before its settings right panel, provider detail, section and page', async () => {
  render(<SettingsPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const trigger = screen.getByRole('combobox', { name: 'Provider' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  await screen.findByRole('listbox');
  back();
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(screen.getByText('right/content/true')).toBeInTheDocument();
  back();
  expect(screen.getByText('center/content/true')).toBeInTheDocument();
  back();
  expect(screen.getByText('center/content/false')).toBeInTheDocument();
  back();
  expect(screen.getByText('center/sections/false')).toBeInTheDocument();
  expect(page).not.toHaveBeenCalled();
  back();
  expect(page).toHaveBeenCalledOnce();
});

it('does not drop the second back when React batches two native calls in the same task', () => {
  const cancel = vi.fn();
  const discard = vi.fn();
  const close = vi.fn();
  function Form() {
    const [dirtyPrompt, show] = useState(false);
    return (
      <DsDialog open onOpenChange={close} aria-label="Editor">
        <button type="button" onClick={() => show(true)}>Leave</button>
        <DsAlertDialog open={dirtyPrompt} onOpenChange={show} title="Discard changes?"
          onCancel={cancel} onConfirm={discard} />
      </DsDialog>
    );
  }
  render(<Form />);
  fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
  expect(screen.getByRole('alertdialog', { name: 'Discard changes?' })).toBeInTheDocument();
  act(() => {
    expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true);
    expect(window.__DEEP_STUDENT_HANDLE_BACK__?.()).toBe(true);
  });
  expect(discard).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
  expect(page).not.toHaveBeenCalled();
});

it('aborts the pending swipe even when the IME owns this back', () => {
  const change = vi.fn();
  const { container } = render(
    <ContainerSizeProvider width={360}>
      <MobileLayoutProvider>
        <MobileHeaderProvider>
          <MobileSlidingLayout sidebar={<div>Files</div>} sidebarOpen={false}
            onSidebarOpenChange={change} showSidebarAppNavigation={false}>
            <Chat />
          </MobileSlidingLayout>
        </MobileHeaderProvider>
      </MobileLayoutProvider>
    </ContainerSizeProvider>,
  );
  const input = screen.getByRole('textbox', { name: 'Message' });
  const layout = container.firstElementChild as HTMLElement;
  Object.defineProperty(layout, 'clientWidth', { value: 360 });
  fireEvent(window, new Event('resize'));
  act(() => {
    input.focus();
    viewport.height = 510;
    viewport.dispatchEvent(new Event('resize'));
  });
  expect(getKeyboardHeight()).toBe(290);
  fireEvent.touchStart(layout, { touches: [{ clientX: 2, clientY: 40 }] });
  fireEvent.touchMove(layout, { touches: [{ clientX: 210, clientY: 40 }] });
  back();
  fireEvent.touchEnd(layout, { touches: [] });
  expect(input).not.toHaveFocus();
  expect(change).not.toHaveBeenCalled();
  expect(screen.getByText('expanded')).toBeInTheDocument();
  expect(page).not.toHaveBeenCalled();
});

it('uses the committed shell when switching a cached drawer before MutationObserver runs', () => {
  const close = vi.fn();
  const view = (active: boolean) => (
    <ContainerSizeProvider width={360}>
      <MobileLayoutProvider>
        <MobileHeaderProvider>
          <ViewLayerRenderer view="learning-hub" currentView={active ? 'learning-hub' : 'settings'}
            visitedViews={{ has: () => true }} isBackdrop={!active}>
            <MobileSlidingLayout sidebar={<div>资料</div>} sidebarOpen onSidebarOpenChange={close}
              showSidebarAppNavigation={false}>
              <div>Learn</div>
            </MobileSlidingLayout>
          </ViewLayerRenderer>
        </MobileHeaderProvider>
      </MobileLayoutProvider>
    </ContainerSizeProvider>
  );
  const app = render(view(true));
  app.rerender(view(false));
  back();
  expect(close).not.toHaveBeenCalled();
  expect(page).toHaveBeenCalledOnce();
  app.rerender(view(true));
  back();
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
});
