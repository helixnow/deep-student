import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CommonTooltip } from '../../shared/CommonTooltip';
import { OverlayCoordinatorProvider } from '../../shared/OverlayCoordinator';
import { Popover, PopoverContent, PopoverTrigger, resolvePopoverPosition } from './Popover';

function captureResizes() {
  const resizeCallbacks: ResizeObserverCallback[] = [];
  class ResizeObserverMock {
    constructor(callback: ResizeObserverCallback) {
      resizeCallbacks.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverMock);
  return resizeCallbacks;
}

describe('Popover overlay coordination', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fits an opted-in composer dialog on one side of the trigger as the keyboard moves', async () => {
    const viewport = Object.assign(new EventTarget(), { width: 390, height: 406, offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    rect.mockReturnValue(new DOMRect(270, 235, 92, 44));
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(320);
    render(<Popover>
      <PopoverTrigger>Scope</PopoverTrigger>
      <PopoverContent side="top" align="end" collisionPadding={16} fitToTriggerSide>Materials</PopoverContent>
    </Popover>);
    fireEvent.click(screen.getByRole('button', { name: 'Scope' }));
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog.style.getPropertyValue('--popover-available-height')).toBe('211px'));
    expect(dialog.style.top).toBe('16px');
    expect(dialog.style.getPropertyValue('--ui-zoom-origin')).toContain('bottom');
    viewport.height = 830;
    act(() => { viewport.dispatchEvent(new Event('resize')); });
    await waitFor(() => expect(dialog.style.top).toBe('287px'));
    expect(dialog.style.getPropertyValue('--ui-zoom-origin')).toContain('top');
  });

  it('keeps touches inside the portal and closes when a different row is pressed', () => {
    render(
      <>
        <Popover>
          <PopoverTrigger>Task</PopoverTrigger>
          <PopoverContent><button>Rename</button></PopoverContent>
        </Popover>
        <button onTouchStart={event => event.stopPropagation()}>Subtask</button>
      </>,
    );
    fireEvent.click(screen.getByText('Task'));
    fireEvent.touchStart(screen.getByText('Rename'));
    expect(screen.getByRole('dialog')).toBeVisible();
    fireEvent.touchStart(screen.getByText('Subtask'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('suppresses trigger tooltips while the popover is open', () => {
    render(
      <OverlayCoordinatorProvider>
        <Popover>
          <CommonTooltip content="打开详情" delay={0}>
            <PopoverTrigger asChild>
              <button type="button">详情</button>
            </PopoverTrigger>
          </CommonTooltip>
          <PopoverContent>
            <div>详情内容</div>
          </PopoverContent>
        </Popover>
      </OverlayCoordinatorProvider>
    );

    const trigger = screen.getByRole('button', { name: '详情' });
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent('打开详情');

    fireEvent.click(trigger);

    expect(screen.getByRole('dialog')).toHaveTextContent('详情内容');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.mouseEnter(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('forwards the rendered content element ref', () => {
    const contentRef = React.createRef<HTMLDivElement>();

    render(
      <OverlayCoordinatorProvider>
        <Popover open>
          <PopoverTrigger asChild>
            <button type="button">详情</button>
          </PopoverTrigger>
          <PopoverContent ref={contentRef}>详情内容</PopoverContent>
        </Popover>
      </OverlayCoordinatorProvider>,
    );

    expect(contentRef.current).toBe(screen.getByRole('dialog'));
  });

  it('repositions an open top popover when its content height changes', async () => {
    const resizeCallbacks = captureResizes();
    let contentHeight = 100;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      if (this.getAttribute('role') === 'dialog') {
        return {
          x: 0,
          y: 0,
          top: 0,
          right: 240,
          bottom: contentHeight,
          left: 0,
          width: 240,
          height: contentHeight,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.classList.contains('relative')) {
        return {
          x: 300,
          y: 500,
          top: 500,
          right: 340,
          bottom: 540,
          left: 300,
          width: 40,
          height: 40,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        width: 0,
        height: 0,
        toJSON: () => ({}),
      } as DOMRect;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function () {
      return this.getAttribute('role') === 'dialog' ? 240 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function () {
      return this.getAttribute('role') === 'dialog' ? contentHeight : 0;
    });

    render(
      <OverlayCoordinatorProvider>
        <Popover open>
          <PopoverTrigger asChild>
            <button type="button">详情</button>
          </PopoverTrigger>
          <PopoverContent side="top">详情内容</PopoverContent>
        </Popover>
      </OverlayCoordinatorProvider>,
    );

    await waitFor(() => expect(resizeCallbacks).toHaveLength(1));
    act(() => resizeCallbacks[0]([], {} as ResizeObserver));
    expect(screen.getByRole('dialog')).toHaveStyle({ top: '392px' });

    contentHeight = 250;
    act(() => resizeCallbacks[0]([], {} as ResizeObserver));
    expect(screen.getByRole('dialog')).toHaveStyle({ top: '242px' });
  });

  it('keeps an oversized popover within the viewport when neither side fits', () => {
    const position = resolvePopoverPosition({
      triggerRect: {
        left: 180,
        right: 280,
        top: 104,
        bottom: 140,
        width: 100,
      },
      contentWidth: 320,
      contentHeight: 260,
      viewportWidth: 480,
      viewportHeight: 320,
      align: 'start',
      side: 'top',
      sideOffset: 4,
      collisionPadding: 16,
    });

    expect(position).toEqual({ left: 144, top: 16, translateX: 0 });
  });
});

describe('Popover anchored placement', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps a long menu on the roomier side while the keyboard pans and shrinks the viewport', () => {
    const viewport = Object.assign(new EventTarget(), { width: 390, height: 760, offsetLeft: 0, offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    const { unmount } = render(
      <Popover>
        <PopoverTrigger>Actions</PopoverTrigger>
        <PopoverContent role="menu" align="end"><button role="menuitem">Last</button></PopoverContent>
      </Popover>,
    );
    const trigger = screen.getByRole('button');
    trigger.getBoundingClientRect = () => new DOMRect(300, 325, 40, 32);
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    Object.defineProperties(menu, {
      offsetWidth: { value: 320 },
      offsetHeight: { get: () => parseFloat(menu.style.maxHeight) || 580 },
      scrollHeight: { value: 580 },
    });
    fireEvent.resize(window);
    expect(menu).toHaveStyle({ top: '365px', left: '20px', maxHeight: '387px', overflowY: 'auto' });
    expect(menu.style.getPropertyValue('--ui-zoom-origin')).toBe('320px top');
    const item = screen.getByRole('menuitem');
    item.focus();
    item.scrollIntoView = vi.fn();
    act(() => {
      Object.assign(viewport, { width: 260, height: 280, offsetLeft: 114, offsetTop: 128 });
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(menu).toHaveStyle({ top: '136px', left: '122px', maxWidth: '244px', maxHeight: '181px' });
    expect(menu.style.getPropertyValue('--ui-zoom-origin')).toBe('218px bottom');
    expect(item).toHaveFocus();
    expect(item.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }));
    fireEvent.scroll(menu);
    expect(item.scrollIntoView).toHaveBeenCalledTimes(1);
    act(() => {
      viewport.height = 590;
      viewport.dispatchEvent(new Event('scroll'));
    });
    // The previous cap is not the natural height of the menu.
    expect(menu).toHaveStyle({ top: '365px', maxHeight: '345px' });
    expect(menu.style.getPropertyValue('--ui-zoom-origin')).toBe('218px top');
    fireEvent.keyDown(item, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(menu.style.getPropertyValue('--ui-zoom-origin')).toBe('218px top');
    unmount();
  });

  it('releases and restores the height cap as a searchable list shrinks and grows above the keyboard', () => {
    const viewport = Object.assign(new EventTarget(), { width: 390, height: 750, offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    const resizes = captureResizes();
    const select = vi.fn();
    function Materials() {
      const [filter, setFilter] = React.useState('');
      return (
        <Popover>
          <PopoverTrigger>Materials</PopoverTrigger>
          <PopoverContent>
            <input aria-label="Find" value={filter} onChange={event => setFilter(event.target.value)} />
            <div role="group">
              {!filter && <button>First</button>}
              <button onClick={select}>Last</button>
            </div>
          </PopoverContent>
        </Popover>
      );
    }
    render(<Materials />);
    const trigger = screen.getByRole('button');
    trigger.getBoundingClientRect = () => new DOMRect(260, 8, 48, 48);
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog');
    const input = screen.getByRole('textbox');
    const list = screen.getByRole('group');
    // JSDOM has no layout. Model the measured panel before and after filtering.
    const height = () => list.childElementCount === 1 ? 134 : 438;
    Object.defineProperties(dialog, {
      offsetHeight: { get: () => Math.min(height(), parseFloat(dialog.style.maxHeight) || Infinity) },
      scrollHeight: { get: height },
    });
    input.focus();
    input.scrollIntoView = vi.fn();
    viewport.height = 285;
    act(() => { viewport.dispatchEvent(new Event('resize')); });
    expect(dialog).toHaveStyle({ top: '64px', maxHeight: '213px' });
    expect(input.scrollIntoView).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: 'Last' } });
    act(() => resizes[0]([], {} as ResizeObserver));
    expect(dialog.style.maxHeight).toBe('');
    fireEvent.change(input, { target: { value: '' } });
    act(() => resizes[0]([], {} as ResizeObserver));
    expect(dialog.style.maxHeight).toBe('213px');
    fireEvent.scroll(list);
    expect(input).toHaveFocus();
    expect(input.scrollIntoView).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Last' }));
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('fits an ordinary dialog into a zoomed viewport and follows the actual trigger inside a scroller', () => {
    const viewport = Object.assign(new EventTarget(), { width: 195, height: 380, offsetLeft: 100, offsetTop: 70 });
    vi.stubGlobal('visualViewport', viewport);
    render(
      <div data-testid="scroller">
        <Popover>
          <PopoverTrigger>Materials</PopoverTrigger>
          <PopoverContent align="start">Details</PopoverContent>
        </Popover>
      </div>,
    );
    const trigger = screen.getByRole('button');
    trigger.parentElement!.getBoundingClientRect = () => new DOMRect(105, 100, 180, 300);
    let y = 190;
    trigger.getBoundingClientRect = () => new DOMRect(240, y, 40, 32);
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog');
    Object.defineProperties(dialog, { offsetWidth: { value: 320 }, offsetHeight: { value: 580 } });
    fireEvent.resize(window);
    expect(dialog).toHaveStyle({ top: '230px', left: '108px', maxWidth: '179px', maxHeight: '212px', overflowY: 'auto' });
    expect(dialog.style.getPropertyValue('--ui-zoom-origin')).toBe('132px top');
    y = 340;
    fireEvent.scroll(screen.getByTestId('scroller'));
    expect(dialog).toHaveStyle({ top: '78px', maxHeight: '254px' });
    expect(dialog.style.getPropertyValue('--ui-zoom-origin')).toBe('132px bottom');
  });
});
