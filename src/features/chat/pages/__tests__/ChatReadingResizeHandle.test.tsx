import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ChatReadingResizeHandle, getChatReadingWidth, getChatSecondaryWidth } from '../ChatReadingResizeHandle';

describe('Chat window layout', () => {
  it.each([
    // Window, navigation, remaining thread, secondary panel.
    [1080, 245, 401, 434],
    [1080, 0, 518, 562],
    [1480, 245, 593, 642],
    [965, 245, 360, 360],
    [1920, 245, 955, 720],
  ])('splits a %dpx window after reserving %dpx for navigation', (width, nav, thread, panel) => {
    const available = width - nav;
    expect(getChatSecondaryWidth(available)).toBe(panel);
    expect(available - getChatSecondaryWidth(available)).toBe(thread);
  });

  it('lets the canvas grow while keeping both panes usable', () => {
    const onResize = vi.fn();
    const { getByRole } = render(
      <ChatReadingResizeHandle
        label="画布分栏"
        layout="canvas"
        totalWidth={835}
        rightWidth={434}
        onResize={onResize}
      />,
    );
    const divider = getByRole('separator', { name: '画布分栏' });
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenLastCalledWith(458);
    fireEvent.keyDown(divider, { key: 'Home' });
    expect(onResize).toHaveBeenLastCalledWith(475);
    expect(getChatSecondaryWidth(765, 475)).toBe(405);
    fireEvent.keyDown(divider, { key: 'End' });
    expect(onResize).toHaveBeenLastCalledWith(360);
  });

  it('keeps a user-sized reading column independent of the standard split', () => {
    const onResize = vi.fn();
    const { getByRole } = render(
      <ChatReadingResizeHandle
        label="阅读分栏"
        totalWidth={1080}
        layout="reading"
        rightWidth={getChatReadingWidth(1080, 435)}
        onResize={onResize}
      />,
    );
    const divider = getByRole('separator', { name: '阅读分栏' });
    expect(divider.getAttribute('aria-valuenow')).toBe('435');
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenLastCalledWith(459);
    fireEvent.keyDown(divider, { key: 'End' });
    expect(onResize).toHaveBeenLastCalledWith(320);
  });
});
