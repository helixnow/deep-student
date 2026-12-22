import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import learningHub from '@/locales/en-US/learningHub.json';
import { handleBackWithinView } from '@/platform/navigation/backHandlers';
import type { OfficeClient, OfficeFrame, OfficeInfo, OfficePresentationControl } from '../officeClient';
import { OfficeParts } from '../OfficeParts';
import { OfficePresentation } from '../OfficePresentation';

// The project's default test alias has no provider and only serves Chinese.
vi.mock('react-i18next', () => vi.importActual<typeof import('react-i18next')>(
  process.cwd() + '/node_modules/react-i18next/dist/es/index.js',
));

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { learningHub } }, interpolation: { escapeValue: false } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const info: OfficeInfo = {
  documentType: 'presentation', width: 1600, height: 900, rectangles: '', part: 0,
  parts: [{ index: 0, name: 'Introduction' }, { index: 1, name: 'Results' }],
};

function setup() {
  let part = 0;
  const frame = vi.fn(async (): Promise<OfficeFrame> => ({ png: 'AQID', part, width: 640, height: 360 }));
  const presentation = vi.fn(async (control: OfficePresentationControl) => {
    if (control.action === 'start' || control.action === 'goto') part = control.part;
  });
  const paint = vi.fn(async () => ({ png: 'AQID', width: 220, height: 124 }));
  const client = { frame, presentation, render: paint } as unknown as OfficeClient;
  const onSelect = vi.fn();
  function mount(component: React.ReactNode) {
    return render(<I18nextProvider i18n={i18n}>{component}</I18nextProvider>);
  }
  return { frame, presentation, paint, client, onSelect, mount };
}

describe('Office part navigation', () => {
  it('uses page rectangles in a continuous Writer surface and returns a zero-based page', async () => {
    const { client, onSelect, mount } = setup();
    const writer: OfficeInfo = {
      ...info, documentType: 'text', parts: [{ index: 0, name: '' }], rectangles: '0,0,600,900; 0,950,600,900;',
    };
    mount(<OfficeParts client={client} info={writer} current={0} onSelect={onSelect} refresh={0} />);
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Page 1 of 2' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Page 2 of 2' }));
    expect(onSelect).toHaveBeenCalledWith(1);
  });

  it('keeps the full sheet name available and switches sheets without painting thumbnails', async () => {
    const { client, paint, onSelect, mount } = setup();
    const sheet = 'July observations with supplementary measurements';
    const workbook: OfficeInfo = {
      ...info, documentType: 'spreadsheet', parts: [{ index: 0, name: sheet }, { index: 1, name: 'Results' }],
    };
    mount(<OfficeParts client={client} info={workbook} current={0} onSelect={onSelect} refresh={0} />);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(sheet) }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Results' }));
    expect(onSelect).toHaveBeenCalledWith(1);
    expect(paint).not.toHaveBeenCalled();
  });

  it('opens near the current page in a long document and jumps directly by page number', async () => {
    const { client, onSelect, mount } = setup();
    const writer: OfficeInfo = {
      ...info, documentType: 'text', rectangles: '0,0,600,900;'.repeat(10000),
    };
    mount(<OfficeParts client={client} info={writer} current={5400} onSelect={onSelect} refresh={0} />);
    fireEvent.click(screen.getByRole('button', { name: 'Page 5401 of 10000' }));
    expect(await screen.findByRole('menuitem', { name: 'Page 5401 of 10000' })).toHaveAttribute('aria-current');
    expect(screen.getAllByRole('menuitem').length).toBeLessThan(50);
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: '10000' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(9999);
  });

  it('supports paging, searching by sheet name and recovering from an empty search', async () => {
    const { client, onSelect, mount } = setup();
    const workbook: OfficeInfo = {
      ...info, documentType: 'spreadsheet',
      parts: Array.from({ length: 1000 }, (_, index) => ({ index, name: 'Ferry times_' + (index + 1) })),
    };
    mount(<OfficeParts client={client} info={workbook} current={0} onSelect={onSelect} refresh={0} />);
    fireEvent.click(screen.getByRole('button', { name: /Ferry times_1/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Show items 41–80' }));
    expect(screen.getByRole('menuitem', { name: 'Ferry times_41' })).toHaveFocus();
    expect(onSelect).not.toHaveBeenCalled();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'No such sheet' } });
    expect(screen.getByRole('status')).toHaveTextContent('No matches');
    fireEvent.change(search, { target: { value: 'TIMES_987' } });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Ferry times_987' }));
    expect(onSelect).toHaveBeenCalledWith(986);
  });

  it('drops queued thumbnails that scroll away and releases offscreen image data', async () => {
    const { client, paint, mount, onSelect } = setup();
    let fire!: (target: Element, visible: boolean) => void;
    let resolve!: (result: OfficeFrame) => void;
    paint.mockImplementationOnce(() => new Promise<OfficeFrame>(done => { resolve = done; }));
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: IntersectionObserverCallback) {
        fire = (target, isIntersecting) => cb([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    });
    mount(<OfficeParts client={client} info={info} current={0} onSelect={onSelect} refresh={0} />);
    fireEvent.click(screen.getByRole('button', { name: 'Slide 1 / 2' }));
    const a = (await screen.findByRole('menuitem', { name: /Introduction/ })).querySelector('img')!;
    const b = screen.getByRole('menuitem', { name: /Results/ }).querySelector('img')!;
    fire(a, true);
    fire(b, true);
    fire(b, false);
    await act(async () => resolve({ png: 'AQID', width: 220, height: 124 }));
    expect(paint).toHaveBeenCalledTimes(1);
    expect(a.src).toContain('AQID');
    fire(a, false);
    expect(a).not.toHaveAttribute('src');
    await act(async () => fire(b, true));
    expect(b.src).toContain('AQID');
  });

  it('renders only visible thumbnails through background part paints and permits direct jumps', async () => {
    const { client, paint, onSelect, mount } = setup();
    let reveal!: (target: Element) => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: IntersectionObserverCallback) {
        reveal = target => cb([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    mount(<OfficeParts client={client} info={info} current={0} onSelect={onSelect} refresh={0} />);
    fireEvent.click(screen.getByRole('button', { name: 'Slide 1 / 2' }));
    const second = await screen.findByRole('menuitem', { name: /Results/ });
    expect(paint).not.toHaveBeenCalled();
    const image = second.querySelector('img')!;
    await act(async () => reveal(image));
    expect(paint).toHaveBeenCalledTimes(1);
    expect(paint).toHaveBeenCalledWith({ part: 1, x: 0, y: 0, width: 1600, height: 900 }, 220, 124);
    expect(image.src).toBe('data:image/png;base64,AQID');
    fireEvent.click(second);
    expect(onSelect).toHaveBeenCalledWith(1);
  });
});

describe('native slide show', () => {
  it('follows reported slides, forwards animation steps and waits for stop before returning to the viewer', async () => {
    const { client, paint, presentation, onSelect, mount } = setup();
    mount(<React.StrictMode><OfficePresentation client={client} info={info} current={1} onExit={onSelect} /></React.StrictMode>);
    const dialog = screen.getByRole('dialog');
    const menu = await screen.findByRole('button', { name: 'Slide 2 / 2' });
    expect(presentation).toHaveBeenCalledTimes(1);
    expect(presentation).toHaveBeenCalledWith(expect.objectContaining({ action: 'start', part: 1 }));
    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    expect(presentation).toHaveBeenLastCalledWith({ action: 'previous' });
    expect(menu).toHaveTextContent('2 / 2');
    fireEvent.click(menu);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Introduction/ }));
    expect(presentation).toHaveBeenLastCalledWith({ action: 'goto', part: 0 });
    await screen.findByRole('button', { name: 'Slide 1 / 2' });
    expect(paint).not.toHaveBeenCalled();
    fireEvent.keyDown(dialog, { key: 'p' });
    expect(presentation).toHaveBeenLastCalledWith({ action: 'pause', paused: true });
    fireEvent.click(screen.getByRole('button', { name: 'Resume slide show' }));
    expect(presentation).toHaveBeenLastCalledWith({ action: 'pause', paused: false });
    let stopped!: () => void;
    presentation.mockImplementationOnce(() => new Promise<void>(resolve => { stopped = resolve; }));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(presentation).toHaveBeenLastCalledWith({ action: 'stop' });
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => stopped());
    expect(onSelect).toHaveBeenCalledWith(0);
  });

  it('advances by clicking the stage and stops when the OS exits fullscreen', async () => {
    const { client, presentation, onSelect, mount } = setup();
    mount(<OfficePresentation client={client} info={info} current={0} onExit={onSelect} />);
    const dialog = screen.getByRole('dialog');
    const enter = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: dialog });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    Object.defineProperty(dialog, 'requestFullscreen', { value: enter });
    try {
      await screen.findByRole('button', { name: 'Slide 1 / 2' });
      expect(enter).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole('button', { name: 'Click slide to advance' }));
      expect(presentation).toHaveBeenLastCalledWith({ action: 'next' });
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      fireEvent(document, new Event('fullscreenchange'));
    }
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(0));
    expect(presentation).toHaveBeenLastCalledWith({ action: 'stop' });
  });

  it('consumes back in the visible slide show and unregisters on close', async () => {
    const { client, presentation, onSelect, mount } = setup();
    const view = mount(<OfficePresentation client={client} info={info} current={1} onExit={onSelect} />);
    const dialog = screen.getByRole('dialog');
    Object.defineProperty(dialog, 'getClientRects', { value: () => [dialog.getBoundingClientRect()] });
    await screen.findByRole('button', { name: 'Slide 2 / 2' });
    expect(handleBackWithinView()).toBe(true);
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(1));
    expect(presentation).toHaveBeenLastCalledWith({ action: 'stop' });
    view.unmount();
    expect(handleBackWithinView()).toBe(false);
  });

  it('reports playback failure without trapping the viewer or continuing to pull frames', async () => {
    const { client, presentation, frame, onSelect, mount } = setup();
    frame.mockRejectedValueOnce(new Error('Renderer unavailable'));
    mount(<OfficePresentation client={client} info={info} current={1} onExit={onSelect} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(learningHub.officeSlides.failed);
    fireEvent.click(screen.getByRole('button', { name: 'End slide show' }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(1));
    expect(presentation).toHaveBeenLastCalledWith({ action: 'stop' });
    expect(frame).toHaveBeenCalledTimes(1);
  });

  it('retains an explicit pause after navigating back to slide one and hiding the tab', async () => {
    const { client, presentation, onSelect, mount } = setup();
    let hidden = false;
    const visibility = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    try {
      mount(<OfficePresentation client={client} info={info} current={1} onExit={onSelect} />);
      const dialog = screen.getByRole('dialog');
      await screen.findByRole('button', { name: 'Slide 2 / 2' });
      fireEvent.keyDown(dialog, { key: 'Home' });
      await screen.findByRole('button', { name: 'Slide 1 / 2' });
      fireEvent.click(screen.getByRole('button', { name: 'Pause slide show' }));
      hidden = true;
      fireEvent(document, new Event('visibilitychange'));
      fireEvent(document, new Event('fullscreenchange'));
      hidden = false;
      fireEvent(document, new Event('visibilitychange'));
      expect(screen.getByRole('button', { name: 'Resume slide show' })).toBeInTheDocument();
      expect(presentation.mock.calls.map(([control]) => control.action)).toEqual(['start', 'goto', 'pause']);
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      visibility.mockRestore();
    }
  });

  it('suspends playback in a background tab and stops when its workbench view is deactivated', async () => {
    const { client, presentation, onSelect, mount } = setup();
    const component = (isActive: boolean) =>
      <OfficePresentation client={client} info={info} current={1} onExit={onSelect} isActive={isActive} />;
    const view = mount(component(true));
    await screen.findByRole('button', { name: 'Slide 2 / 2' });
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      fireEvent(document, new Event('visibilitychange'));
      expect(presentation).toHaveBeenLastCalledWith({ action: 'pause', paused: true });
      visibility.mockReturnValue(false);
      fireEvent(document, new Event('visibilitychange'));
      expect(presentation).toHaveBeenLastCalledWith({ action: 'pause', paused: false });
    } finally {
      visibility.mockRestore();
    }
    view.rerender(<I18nextProvider i18n={i18n}>{component(false)}</I18nextProvider>);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(1));
    expect(presentation).toHaveBeenLastCalledWith({ action: 'stop' });
  });

  it('returns to the final visible slide on native end and does not stop twice on unmount', async () => {
    const { client, frame, presentation, onSelect, mount } = setup();
    frame.mockResolvedValueOnce({ png: '', width: 640, height: 360, part: 1, ended: true });
    const view = mount(<OfficePresentation client={client} info={info} current={0} onExit={onSelect} />);
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(1));
    view.unmount();
    expect(presentation.mock.calls.map(([control]) => control.action)).toEqual(['start', 'stop']);
  });

  it('keeps one frame in flight and discards a late result after closing the document', async () => {
    const { client, frame, presentation, onSelect, mount } = setup();
    let finish!: (value: OfficeFrame) => void;
    frame.mockImplementationOnce(() => new Promise<OfficeFrame>(resolve => { finish = resolve; }));
    const view = mount(<OfficePresentation client={client} info={info} current={0} onExit={onSelect} />);
    await waitFor(() => expect(frame).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => finish({ png: 'AQID', width: 320, height: 180, part: 1, ended: true }));
    expect(frame).toHaveBeenCalledTimes(1);
    expect(presentation).toHaveBeenLastCalledWith({ action: 'stop' });
    expect(onSelect).not.toHaveBeenCalled();
  });
});
