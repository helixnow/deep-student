import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { fireEvent } from '@testing-library/react';
import { createWikilinkViewPlugin } from '../view';
import { WIKILINK_EVENTS } from '../types';
import { scheduleWikilinkPreview } from '../hoverPreview';

vi.mock('@milkdown/kit/utils', () => ({
  $view: (_schema: unknown, make: () => unknown) => make(),
}));
vi.mock('../schema', () => ({ wikilinkSchema: { node: {} }, WIKILINK_NODE_NAME: 'wikilink' }));
vi.mock('../hoverPreview', () => ({
  scheduleWikilinkPreview: vi.fn(), cancelWikilinkPreview: vi.fn(), hideWikilinkPreviewNow: vi.fn(),
}));
vi.mock('../createConfirm', () => ({ closeWikilinkCreateConfirmFor: vi.fn() }));
vi.mock('../candidatePicker', () => ({ closeWikilinkCandidatePickerFor: vi.fn() }));

const open = vi.fn();
let destroy: (() => void) | undefined;

function pressLink() {
  vi.useFakeTimers();
  const create = createWikilinkViewPlugin() as unknown as
    (node: { attrs: { target: string } }) => { dom: HTMLElement; destroy: () => void };
  const view = create({ attrs: { target: 'Algebra' } });
  const stop = registerEventEntries([{ target: 'window', type: WIKILINK_EVENTS.OPEN_NOTE, listener: open }]);
  destroy = () => { view.destroy(); stop(); };
  const dom = view.dom;
  document.body.appendChild(dom);
  const point = (x = 100, identifier = 1) => ({ identifier, clientX: x, clientY: 10 });
  const end = (x = 100) => fireEvent.touchEnd(dom, { touches: [], changedTouches: [point(x)] });
  fireEvent.touchStart(dom, { touches: [point()] });
  return { dom, point, end };
}

afterEach(() => {
  destroy?.();
  destroy = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('wikilink touch gestures', () => {
  it.each(['cancel', 'drag', 'second finger', 'destroy'])('cancels the whole gesture on %s', (reason) => {
    const { dom, end, point } = pressLink();
    if (reason === 'cancel') fireEvent.touchCancel(dom);
    if (reason === 'drag') fireEvent.touchMove(dom, { touches: [point(124)] });
    if (reason === 'second finger') fireEvent.touchStart(document.body, { touches: [point(), point(155, 2)] });
    if (reason === 'destroy') { destroy?.(); destroy = undefined; }
    vi.advanceTimersByTime(460);
    end(102);
    fireEvent.click(dom, { detail: 1 });
    expect(scheduleWikilinkPreview).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('opens once on a tap and allows the next keyboard activation after a long press', () => {
    const { dom, point, end } = pressLink();
    end(101);
    fireEvent.click(dom, { detail: 1 });
    expect(open).toHaveBeenCalledOnce();
    fireEvent.touchStart(dom, { touches: [point()] });
    vi.advanceTimersByTime(420);
    end();
    fireEvent.click(dom, { detail: 1 });
    expect(scheduleWikilinkPreview).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    fireEvent.keyDown(dom, { key: 'Enter' });
    expect(open).toHaveBeenCalledTimes(2);
  });
});
