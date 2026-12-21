import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSubtreeSpatialIndex } from '../../../utils/layout/subtreeCulling';
import { TouchLocationBar } from '../TouchLocationBar';

const { camera, getViewport, setCenter } = vi.hoisted(() => {
  const camera = { viewport: { x: 0, y: 0, zoom: 1 }, end: () => {} };
  return { camera, getViewport: vi.fn(() => camera.viewport), setCenter: vi.fn() };
});

vi.mock('@xyflow/react', () => ({
  useReactFlow: () => ({ getViewport, setCenter }),
  useViewportStore: (select: (state: object) => unknown) => select({ width: 320, height: 600 }),
  useOnViewportChange: ({ onEnd }: { onEnd: () => void }) => { camera.end = onEnd; },
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, args?: { title: string }) => args?.title ?? key }),
}));

const leaf = { id: 'leaf', text: '例题', children: [] };
const peer = { id: 'peer', text: '练习', children: [] };
const chapter = { id: 'chapter', text: '章节', children: [leaf, peer] };
const part = { id: 'part', text: '单元', children: [chapter] };
const root = { id: 'root', text: '课程', children: [part] };
const layout = [root, part, chapter, leaf, peer].map(({ id, text }, i) => ({
  id, data: { label: text }, width: 100, height: 40,
  position: { x: 110, y: 280 + (i - 3) * 180 },
}));
const props = {
  nodes: new Map(layout.map(n => [n.id, n])),
  index: buildSubtreeSpatialIndex(root, layout),
  parents: new Map([['part', 'root'], ['chapter', 'part'], ['leaf', 'chapter'], ['peer', 'chapter']]),
  onLocate: vi.fn(),
};
const labels = () => screen.getAllByRole('button').map(button => button.textContent);

describe('touch location bar', () => {
  afterEach(() => {
    cleanup();
    camera.viewport = { x: 0, y: 0, zoom: 1 };
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('offers the nearest two ancestors and directs a tap to the matching layout node', () => {
    const { rerender } = render(<TouchLocationBar {...props} />);
    expect(labels()).toEqual(['单元', '章节', '例题']);
    fireEvent.click(screen.getByRole('button', { name: '章节' }));
    expect(props.onLocate).toHaveBeenCalledWith(props.nodes.get('chapter'));
    expect(setCenter).toHaveBeenCalledWith(160, 120, { zoom: 1, duration: 0 });
    rerender(<TouchLocationBar {...props} selectedId="peer" />);
    expect(labels()).toEqual(['单元', '章节', '练习']);
    expect(screen.getByRole('button', { name: '练习' })).toHaveAttribute('aria-current', 'location');
  });

  it('resolves once after momentum ends and follows a visible topic when selection has left the screen', () => {
    vi.useFakeTimers();
    const { unmount } = render(<TouchLocationBar {...props} selectedId="peer" />);
    getViewport.mockClear();
    act(() => {
      for (let i = 1; i <= 12; i++) {
        camera.viewport.y = i * 30;
        camera.end();
        vi.advanceTimersByTime(16);
      }
    });
    expect(getViewport).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(150); });
    expect(getViewport).toHaveBeenCalledTimes(1);
    expect(labels()).toEqual(['课程', '单元']);
    camera.end();
    unmount();
    act(() => { vi.advanceTimersByTime(150); });
    expect(getViewport).toHaveBeenCalledTimes(1);
  });

  it('keeps a root destination in overview or empty space', () => {
    camera.viewport.zoom = 0.2;
    const { rerender } = render(<TouchLocationBar {...props} />);
    expect(labels()).toEqual(['课程']);
    camera.viewport = { x: 800, y: 0, zoom: 1 };
    rerender(<TouchLocationBar {...props} selectedId="chapter" />);
    expect(labels()).toEqual(['课程']);
  });
});
