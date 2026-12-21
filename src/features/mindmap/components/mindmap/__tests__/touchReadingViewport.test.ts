import type { Node } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { touchReadingViewport, TOUCH_READING_MIN_ZOOM } from '../hooks/touchReadingViewport';
import { applyCanvasSelection } from '../hooks/useCanvasNodeDrag';
import { LARGE_GRAPH_PROGRESSIVE_THRESHOLD } from '../../../constants/layout';

function node(id: string, x: number, y: number, width = 142): Node {
  return { id, position: { x, y }, width, height: 36, data: {} };
}

const root = { ...node('root', 0, 0, 160), draggable: false };
const near = node('near', 240, 30);
const far = node('far', 240, 2200);
const leaf = node('leaf', 460, 2350);
const parents = new Map([['far', 'root'], ['near', 'root'], ['leaf', 'far']]);

describe('手机首次打开导图', () => {
  it.each([[320, 680], [360, 800], [844, 390]])('在 %i × %i 完整保留根和相邻分支', (width, height) => {
    const view = touchReadingViewport([root, far, near], 'root', 'root', parents, { width, height })!;
    expect(view.zoom).toBeGreaterThanOrEqual(TOUCH_READING_MIN_ZOOM);
    expect(view.x).toBeGreaterThan(0);
    expect(view.x + 382 * view.zoom).toBeLessThan(width);
    expect(view.y).toBeGreaterThan(0);
    expect(view.y + 66 * view.zoom).toBeLessThan(height - 56);
  });

  it('根和一级分支相隔多屏时，首屏能看到分支和子节点', () => {
    const view = touchReadingViewport([root, far, leaf], 'root', 'root', parents, { width: 360, height: 800 })!;
    expect(view.y + 2200 * view.zoom).toBeGreaterThan(0);
    expect(view.y + 2386 * view.zoom).toBeLessThan(744);
    expect(view.x + 240 * view.zoom).toBeGreaterThan(0);
    expect(view.x + 602 * view.zoom).toBeLessThan(360);
  });

  it.each(['left', 'right'])('给%s侧的折叠按钮留白，窄屏仍优先保留根和正文', (side) => {
    const branch = {
      ...node('near', side === 'right' ? 240 : -222, 30),
      data: { hasChildren: true, collapsed: true, sourcePosition: side },
    };
    for (const width of [320, 360, 430]) {
      const view = touchReadingViewport([root, branch], 'root', null, parents, { width, height: 800 })!;
      expect(view.zoom).toBeGreaterThanOrEqual(TOUCH_READING_MIN_ZOOM);
      const left = view.x + branch.position.x * view.zoom;
      const right = left + 142 * view.zoom;
      expect(Math.min(left, view.x)).toBeGreaterThanOrEqual(0);
      expect(Math.max(right, view.x + 160 * view.zoom)).toBeLessThanOrEqual(width);
      if (width >= 360) {
        const room = side === 'left' ? left : width - right;
        expect(room).toBeGreaterThanOrEqual(36 * view.zoom);
      }
    }
  });

  it('第一条分支过高时选离根最近且能完整显示的一级分支和子节点', () => {
    const middle = node('middle', 240, 1600);
    const child = node('child', 460, 1880);
    const first = node('first', 240, -9000);
    const distant = node('distant', 460, -6000);
    const candidates = [root, first, distant, far, leaf, middle, child];
    const links = new Map(parents);
    links.set('first', 'root').set('distant', 'first').set('middle', 'root').set('child', 'middle');
    const view = touchReadingViewport(candidates, 'root', 'root', links, { width: 390, height: 844 })!;
    expect(view.zoom).toBeGreaterThanOrEqual(TOUCH_READING_MIN_ZOOM);
    expect(view.x + 240 * view.zoom).toBeGreaterThan(0);
    expect(view.x + 602 * view.zoom).toBeLessThan(390);
    expect(view.y + 1600 * view.zoom).toBeGreaterThan(0);
    expect(view.y + 1916 * view.zoom).toBeLessThan(788);
  });

  it('小图完整显示，有明确叶节点焦点时保留其位置', () => {
    const size = { width: 412, height: 842 };
    expect(touchReadingViewport([root, near], 'root', null, parents, size)?.zoom).toBe(1);
    const view = touchReadingViewport([root, near, far, leaf], 'root', 'leaf', parents, size)!;
    expect(view.x + (leaf.position.x + 71) * view.zoom).toBeCloseTo(size.width / 2);
    expect(touchReadingViewport([], 'root', null, parents, size)).toBeNull();
  });

  it('大图首屏按文档顺序展示完整兄弟组，平板为格式工具条留白并带上上级', () => {
    const a = node('a', 240, 430);
    const b = node('b', 240, 1140);
    const topics = Array.from({ length: 6 }, (_, i) => node('a' + i, 456, 293 + 56 * i));
    const later = Array.from({ length: LARGE_GRAPH_PROGRESSIVE_THRESHOLD }, (_, i) =>
      node('next' + i, 240, 2600 + 62 * i));
    const other = [node('b0', 456, 1100), node('b1', 456, 1160)];
    const nodes = [root, a, ...topics, b, ...other, ...later];
    const links = new Map<string, string>();
    for (const n of [a, b, ...later]) links.set(n.id, root.id);
    for (const n of topics) links.set(n.id, a.id);
    for (const n of other) links.set(n.id, b.id);
    for (const [width, height, dock] of [[390, 796, 0], [820, 1132, 56]]) {
      const view = touchReadingViewport(nodes, 'root', null, links, { width, height }, dock)!;
      expect(view.zoom).toBeGreaterThanOrEqual(TOUCH_READING_MIN_ZOOM);
      for (const n of [a, ...topics, ...(dock ? [root] : [])]) {
        expect(view.x + n.position.x * view.zoom).toBeGreaterThanOrEqual(0);
        expect(view.x + (n.position.x + n.width!) * view.zoom).toBeLessThanOrEqual(width);
        expect(view.y + n.position.y * view.zoom).toBeGreaterThanOrEqual(dock);
        expect(view.y + (n.position.y + n.height!) * view.zoom).toBeLessThanOrEqual(height - 56);
      }
    }
    const focus = later[later.length - 1];
    const focused = touchReadingViewport(nodes, 'root', focus.id, links, { width: 390, height: 796 })!;
    expect(focused.y + (focus.position.y + 18) * focused.zoom).toBeCloseTo(370);
  });

  it.each([[524, 312], [551, 327]])('矮横屏 %i × %i 保留底栏与 80%% 阅读下限，放下完整首组', (width, height) => {
    const entry = node('entry', 240, 2000);
    const links = new Map([['entry', 'root']]);
    const topics = Array.from({ length: 6 }, (_, i) => {
      const id = 'topic' + i;
      links.set(id, entry.id);
      return node(id, 460, 1866 + i * 53.4);
    });
    const later = Array.from({ length: LARGE_GRAPH_PROGRESSIVE_THRESHOLD }, (_, i) => {
      const id = 'later' + i;
      links.set(id, root.id);
      return node(id, 240, 4000 + i * 60);
    });
    const view = touchReadingViewport([root, entry, ...topics, ...later], root.id, null, links, { width, height })!;
    expect(view.zoom).toBe(TOUCH_READING_MIN_ZOOM);
    expect(view.y + topics[0].position.y * view.zoom).toBeGreaterThanOrEqual(6);
    expect(view.y + (topics[5].position.y + 36) * view.zoom).toBeLessThanOrEqual(height - 62);
  });

  it('矮横屏连整组都放不下时，仍能从可读的深层父子对起读', () => {
    const entry = node('entry', 240, 2000);
    const parent = node('parent', 460, 3600);
    const links = new Map([['entry', root.id], ['parent', entry.id]]);
    const topics = Array.from({ length: LARGE_GRAPH_PROGRESSIVE_THRESHOLD }, (_, i) => {
      const id = 'topic' + i;
      links.set(id, parent.id);
      return node(id, 680, 3600 + (i - 3) * 55);
    });
    const view = touchReadingViewport([root, entry, parent, ...topics], root.id, null, links,
      { width: 504, height: 302 })!;
    expect(view.zoom).toBeGreaterThanOrEqual(TOUCH_READING_MIN_ZOOM);
    for (const n of [parent, topics[3]]) {
      expect(view.x + n.position.x * view.zoom).toBeGreaterThanOrEqual(0);
      expect(view.x + (n.position.x + 142) * view.zoom).toBeLessThanOrEqual(504);
      expect(view.y + n.position.y * view.zoom).toBeGreaterThanOrEqual(0);
      expect(view.y + (n.position.y + 36) * view.zoom).toBeLessThanOrEqual(302 - 56);
    }
  });

  it('大图根节点旁已有多条可读主题时，不跳到远处的完整分支', () => {
    const leaves = Array.from({ length: LARGE_GRAPH_PROGRESSIVE_THRESHOLD }, (_, i) =>
      node('leaf' + i, 240, (i - 60) * 58));
    const links = new Map(leaves.map(n => [n.id, root.id]));
    links.set('first', 'leaf0').set('second', 'leaf0');
    const nodes = [root, ...leaves, node('first', 460, -3500), node('second', 460, -3440)];
    const view = touchReadingViewport(nodes, 'root', 'root', links, { width: 390, height: 796 })!;
    expect(view.x).toBeGreaterThanOrEqual(0);
    expect(view.y).toBeGreaterThan(0);
    expect(view.y).toBeLessThan(796 - 36);
  });

  it('无需缩小文字即可完整展示相邻两组时，让两组都在首屏', () => {
    const entry = node('entry', 240, 1800);
    const a = node('a', 460, 2600);
    const b = node('b', 460, 3040);
    const links = new Map([['entry', 'root'], ['a', 'entry'], ['b', 'entry']]);
    const groups = [a, b].flatMap(parent => [parent, ...[-100, 0, 100].map((dy, i) => {
      const id = parent.id + i;
      links.set(id, parent.id);
      return node(id, 660, parent.position.y + dy);
    })]);
    const later = Array.from({ length: LARGE_GRAPH_PROGRESSIVE_THRESHOLD }, (_, i) => {
      const id = 'later' + i;
      links.set(id, root.id);
      return node(id, 240, 5900 + 60 * i);
    });
    const view = touchReadingViewport([root, entry, ...groups, ...later], root.id, root.id, links,
      { width: 390, height: 796 })!;
    expect(view.zoom).toBe(1);
    expect(view.y + 2500).toBeGreaterThanOrEqual(0);
    expect(view.y + 3176).toBeLessThanOrEqual(740);
  });
});

describe('触屏拖动需要明确选中一个可移动节点', () => {
  const nodes = [root, near, far];

  it('焦点、全图浏览和多选均不启动单节点拖动', () => {
    expect(applyCanvasSelection(nodes, [], 'near', true)[1]?.draggable).toBeUndefined();
    expect(applyCanvasSelection(nodes, ['near'], 'near', false)[1]?.draggable).toBeUndefined();
    expect(applyCanvasSelection(nodes, ['near', 'far'], 'far', true)[1]?.draggable).toBeUndefined();
    expect(applyCanvasSelection(nodes, ['root'], 'root', true)[0]?.draggable).toBe(false);
  });

  it('仅覆盖选中的分支，其余节点继承画布拖动设置并复用对象', () => {
    const result = applyCanvasSelection(nodes, ['near'], 'near', true);
    expect(result[1]).toMatchObject({ selected: true, draggable: true });
    expect(result[2]).toBe(far);
    expect(near.draggable).toBeUndefined();
    expect(applyCanvasSelection(nodes, [], null, false)).toBe(nodes);
  });

  it('进入多选后可从任一选中分支起拖，根和未选节点仍可用于平移', () => {
    const selected = ['far', 'near'];
    const group = applyCanvasSelection([...nodes, leaf], selected, null, true, true);
    expect(group.map(n => n.draggable)).toEqual([false, true, true, undefined]);
    expect(group[3]).toBe(leaf);
    const pending = applyCanvasSelection(nodes, selected, null, false, true);
    expect(pending.some(n => n.draggable)).toBe(false);
    expect(pending.filter(n => n.selected).map(n => n.id)).toEqual(['near', 'far']);
  });
});
