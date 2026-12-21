import { describe, expect, it } from 'vitest';
import type { MindMapNode } from '../../types';
import { exportToPureVectorSvg } from '../sotaIoFormats';

function render(root: MindMapNode) {
  const svg = exportToPureVectorSvg({
    version: '1.0',
    root,
    meta: { createdAt: '2026-12-07T00:00:00Z' },
  });
  const xml = new DOMParser().parseFromString(svg, 'image/svg+xml');
  expect(xml.querySelector('parsererror')).toBeNull();
  return { svg, xml };
}

describe('SVG title decorations', () => {
  it('positions the task, priority, progress, icon and link around a centered title without exposing the URL', () => {
    const { svg, xml } = render({
      id: 'root', text: '计划', children: [{
        id: 'task', text: '复习', note: '明天', children: [], completed: true,
        priority: 2, progress: 75, style: { icon: '⏳' }, href: 'https://private.example/token',
      }],
    });
    const task = xml.querySelector('[data-node-id="task"]')!;
    const box = task.querySelector('rect')!;
    const center = Number(box.getAttribute('x')) + Number(box.getAttribute('width')) / 2;
    const title = task.querySelector('tspan')!;
    expect(title.textContent).toBe('复习');
    expect(Number(title.getAttribute('x'))).toBeCloseTo(center + (24 + 19 + 18 + 24 - 24) / 2, 0);
    expect(title.parentElement?.getAttribute('text-anchor')).toBe('middle');
    expect(task.querySelector('rect[width="14"]')).not.toBeNull();
    expect(task.querySelectorAll('path')).toHaveLength(2);
    expect(task.querySelector('circle[r="7.5"]')).not.toBeNull();
    expect(task.textContent).toContain('2⏳复习明天');
    const dash = task.querySelector('circle[stroke-dasharray]')!.getAttribute('stroke-dasharray')!;
    expect(Number(dash.split(' ')[0])).toBeCloseTo(2 * Math.PI * 5 * 0.75);
    expect(svg).not.toContain('private.example');
    expect(xml.querySelector('[href], a')).toBeNull();
  });

  it('honors root and branch checkbox rules, explicit hiding and zero progress', () => {
    const { xml } = render({
      id: 'root', text: '根', completed: true, children: [
        { id: 'todo', text: '待办', completed: false, progress: 0, children: [] },
        { id: 'hidden', text: '隐藏', completed: true, style: { showCheckbox: false }, children: [] },
      ],
    });
    expect(xml.querySelectorAll('rect[width="14"]')).toHaveLength(1);
    const todo = xml.querySelector('[data-node-id="todo"]')!;
    expect(todo.querySelector('rect[width="14"]')?.getAttribute('fill')).toBe('none');
    expect(todo.querySelectorAll('circle[r="5"]')).toHaveLength(1);
    expect(todo.querySelector('path')).toBeNull();
  });

  it('escapes icon text, including invalid XML control characters', () => {
    const { svg, xml } = render({
      id: 'root', text: '任务', children: [],
      style: { showCheckbox: true, icon: '🚀\u0000</text><script>bad()</script>' },
    });
    expect(xml.querySelector('rect[width="14"]')).not.toBeNull();
    expect(svg).toContain('🚀&lt;/text&gt;&lt;script&gt;bad()&lt;/script&gt;');
    expect(xml.querySelector('script')).toBeNull();
  });
});
