import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MobileLayoutProvider } from '@/components/layout/MobileLayoutContext';
import { DsDialog } from '@/components/ui/DsDialog';
import { InputBarUI } from '@/features/chat/components/input-bar/InputBarUI';
import { createDefaultPanelStates } from '@/features/chat/core/types/common';
import { ContainerSizeProvider } from '../useBreakpoint';
import { getComposerDockHeight } from '../useComposerDockHeight';
import { getKeyboardHeight, getKeyboardInset } from '../useKeyboardHeight';

vi.mock('@/hooks/usePdfProcessingProgress', () => ({ usePdfProcessingProgress: vi.fn() }));
vi.mock('@/hooks/useTauriDragAndDrop', () => ({
  useTauriDragAndDrop: () => ({ isDragging: false, dropZoneProps: {} }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('style');
});

it('transfers keyboard space between the live composer and a sheet and restores the draft after dismissal', async () => {
  const vv = Object.assign(new EventTarget(), { width: 430, height: 932, offsetTop: 0, scale: 1 });
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
  vi.stubGlobal('visualViewport', vv);
  const root = document.documentElement;
  root.style.setProperty('--android-safe-area-bottom', '24px');
  const layout = vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(932);
  const draft = '请比较两种方法并保留原文。\nExplain the difference in detail.\n'.repeat(4);
  const label = '输入消息 / Message';
  const composer = render(
    <ContainerSizeProvider width={430}>
      <MobileLayoutProvider>
        <InputBarUI
          inputValue={draft}
          placeholder={label}
          canSend canAbort={false} isStreaming={false}
          attachments={[]} panelStates={createDefaultPanelStates()}
          onInputChange={vi.fn()} onSend={vi.fn()} onAbort={vi.fn()}
          onAddAttachment={vi.fn()} onUpdateAttachment={vi.fn()} onRemoveAttachment={vi.fn()}
          onClearAttachments={vi.fn()} onSetPanelState={vi.fn()}
        />
      </MobileLayoutProvider>
    </ContainerSizeProvider>,
  );
  const input = screen.getByRole('textbox', { name: label });
  const bar = screen.getByTestId('input-bar-v2-root');
  const restingGap = bar.style.paddingBottom;
  expect(restingGap).toContain('--android-safe-area-bottom');
  act(() => {
    input.focus();
    vv.height = 622;
    vv.dispatchEvent(new Event('resize'));
  });
  expect(bar.style.paddingBottom).toBe('314px');
  expect(getComposerDockHeight()).toBe(bar.style.getPropertyValue('--unified-input-docked-height'));
  const overlayHeight = parseFloat(getComposerDockHeight()!);

  const sheet = render(
    <ContainerSizeProvider width={430}>
      <DsDialog open onOpenChange={vi.fn()} aria-label="Search">
        <input aria-label="查找 / Find" />
      </DsDialog>
    </ContainerSizeProvider>,
  );
  const search = await screen.findByRole('textbox', { name: '查找 / Find' });
  act(() => search.focus());
  expect(bar.style.paddingBottom).toBe(restingGap);
  const overlay = screen.getByRole('dialog', { name: 'Search' }).closest<HTMLElement>('[data-overlay-container]')!;
  expect(overlay.style.paddingBottom).toBe('310px');
  act(() => {
    vv.offsetTop = 48;
    vv.dispatchEvent(new Event('scroll'));
  });
  expect(overlay.style.paddingBottom).toBe('262px');
  expect(search).toHaveFocus();
  sheet.unmount();
  expect(input).toHaveFocus();
  act(() => {
    vv.offsetTop = 0;
    layout.mockReturnValue(622);
    window.dispatchEvent(new Event('resize'));
  });
  expect(input).toHaveFocus();
  expect([getKeyboardHeight(), getKeyboardInset()]).toEqual([310, 0]);
  expect(bar.style.paddingBottom).toBe('4px');
  expect(overlayHeight - parseFloat(getComposerDockHeight()!)).toBe(310);
  act(() => {
    layout.mockReturnValue(932);
    vv.height = 932;
    vv.dispatchEvent(new Event('resize'));
  });
  expect(bar.style.paddingBottom).toBe(restingGap);
  expect(input).toHaveValue(draft);
  expect(screen.getByTestId('btn-send')).toBeEnabled();
  composer.unmount();
  expect(getComposerDockHeight()).toBeNull();
});
