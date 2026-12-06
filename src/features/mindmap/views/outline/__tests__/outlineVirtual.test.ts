import { describe, expect, it } from 'vitest';

import type { MindMapNode } from '../../../types';
import type { OutlineFlatNode } from '../../../utils/searchFilter';
import {
  OUTLINE_ESTIMATED_ROW_HEIGHT,
  OUTLINE_VIRTUALIZATION_THRESHOLD,
  computeOutlineWindow,
  createOutlineHeightIndex,
  estimateFlatNodeHeight,
  estimateScrollTopForIndex,
  shouldVirtualizeOutline,
} from '../outlineVirtual';

function makeFlatNode(
  index: number,
  overrides?: Partial<MindMapNode>,
  level = index === 0 ? 0 : 1,
): OutlineFlatNode {
  const id = index === 0 ? 'root' : `n_${index}`;
  return {
    id,
    level,
    parentId: index === 0 ? null : 'root',
    indexInParent: index === 0 ? 0 : index - 1,
    node: {
      id,
      text: `Node ${index}`,
      children: [],
      ...overrides,
    },
  };
}

describe('outlineVirtual threshold & fixed-height fallback', () => {
  it('enables virtualization at threshold = 100', () => {
    expect(OUTLINE_VIRTUALIZATION_THRESHOLD).toBe(100);
    expect(shouldVirtualizeOutline(99)).toBe(false);
    expect(shouldVirtualizeOutline(100)).toBe(true);
    expect(shouldVirtualizeOutline(3000)).toBe(true);
  });

  it('returns empty blocks for zero items', () => {
    expect(
      computeOutlineWindow({ totalCount: 0, scrollTop: 0, viewportHeight: 600 }),
    ).toEqual({
      startIndex: 0,
      endIndex: 0,
      blocks: [],
    });
  });

  it('supports multiple pinnedIndices (focused row + active dragged row) simultaneously', () => {
    const result = computeOutlineWindow({
      totalCount: 3000,
      scrollTop: 1500 * OUTLINE_ESTIMATED_ROW_HEIGHT,
      viewportHeight: 360,
      overscan: 5,
      pinnedIndices: [3, 2990, 4],
    });

    // Main window is centered near 1500
    expect(result.startIndex).toBe(1495);
    expect(result.endIndex).toBe(1516);

    // Adjacent pinned indices [3, 4] coalesce into a single rows block [3, 5)
    expect(result.blocks).toEqual([
      { type: 'spacer', key: 'spacer-0', height: 3 * 36 },
      { type: 'rows', key: 'rows-3', startIndex: 3, endIndex: 5 },
      { type: 'spacer', key: 'spacer-5', height: (1495 - 5) * 36 },
      { type: 'rows', key: 'rows-1495', startIndex: 1495, endIndex: 1516 },
      { type: 'spacer', key: 'spacer-1516', height: (2990 - 1516) * 36 },
      { type: 'rows', key: 'rows-2990', startIndex: 2990, endIndex: 2991 },
      { type: 'spacer', key: 'spacer-2991', height: (3000 - 2991) * 36 },
    ]);
  });
});

describe('estimateFlatNodeHeight & 64-row block prefix-sum OutlineHeightIndex', () => {
  it('estimates richer heights for root, coarse pointer, multi-line notes, images, and compound excerpts', () => {
    const rootRow = makeFlatNode(0);
    const plainDesktop = makeFlatNode(1);
    const plainCoarse = makeFlatNode(2);
    const richCard = makeFlatNode(3, {
      note: 'Line 1\nLine 2\nLine 3',
      images: [{ src: 'data:image/png;base64,AA==' }],
      excerpts: [
        {
          id: 's1',
          kind: 'text',
          text: 'Quote A',
          anchor: { kind: 'pdf', resourceId: 'p1', page: 12 },
        },
        {
          id: 's2',
          kind: 'text',
          text: 'Quote B',
          anchor: { kind: 'pdf', resourceId: 'p1', page: 18 },
        },
      ],
      cardNote: 'Synthesis note',
      isFlashcard: true,
    });

    expect(estimateFlatNodeHeight(rootRow)).toBe(60);
    expect(estimateFlatNodeHeight(plainDesktop, { isCoarsePointer: false })).toBe(28);
    expect(estimateFlatNodeHeight(plainCoarse, { isCoarsePointer: true })).toBe(44);
    expect(
      estimateFlatNodeHeight(richCard, { descriptionPreview: 'full' }),
    ).toBeGreaterThan(estimateFlatNodeHeight(plainDesktop) + 200);
    // First-line preview clamps note height
    expect(
      estimateFlatNodeHeight(richCard, { descriptionPreview: 'first-line' }),
    ).toBeLessThan(estimateFlatNodeHeight(richCard, { descriptionPreview: 'full' }));
  });

  it('maintains exact prefix offsets, range sums, and inverse offset lookup across multiple 64-row blocks', () => {
    const count = 260; // Spans 5 blocks (64 * 4 + 4)
    const nodes = Array.from({ length: count }, (_, i) => makeFlatNode(i));
    const measuredMap = new Map<string, number>();
    const index = createOutlineHeightIndex(measuredMap);
    index.syncNodes(nodes, { isCoarsePointer: false, descriptionPreview: 'full' });

    // Root (60) + 259 * 28 = 7312
    expect(index.getCount()).toBe(260);
    expect(index.getTotalHeight()).toBe(60 + 259 * 28);
    expect(index.getOffsetBefore(0)).toBe(0);
    expect(index.getOffsetBefore(1)).toBe(60);
    expect(index.getOffsetBefore(65)).toBe(60 + 64 * 28);

    // Update row 70 (in block 1) from 28px -> 228px (+200px)
    const delta = index.updateMeasuredHeight('n_70', 228);
    expect(delta).toEqual({ index: 70, delta: 200 });
    expect(index.getTotalHeight()).toBe(60 + 259 * 28 + 200);

    // Sub-0.5px jitter is ignored without churn
    expect(index.updateMeasuredHeight('n_70', 228.2)).toBeNull();

    const offset70 = index.getOffsetBefore(70);
    const offset71 = index.getOffsetBefore(71);
    expect(offset71 - offset70).toBe(228);
    expect(index.getRangeHeight(60, 80)).toBe(index.getOffsetBefore(80) - index.getOffsetBefore(60));

    // Inverse lookup hits row 70 across its entire [offset70, offset71) span
    expect(index.findIndexAtOffset(offset70)).toBe(70);
    expect(index.findIndexAtOffset(offset70 + 180)).toBe(70);
    expect(index.findIndexAtOffset(offset71)).toBe(71);

    // Window computation with variable height lookup keeps total height invariant
    const win = computeOutlineWindow({
      totalCount: count,
      scrollTop: offset70 - 50,
      viewportHeight: 400,
      overscan: 4,
      pinnedIndices: [2],
      heightLookup: index,
    });

    const renderedAndSpacerTotal = win.blocks.reduce((sum, block) => {
      if (block.type === 'spacer') return sum + block.height;
      return sum + index.getRangeHeight(block.startIndex, block.endIndex);
    }, 0);
    expect(renderedAndSpacerTotal).toBe(index.getTotalHeight());

    // Exact scrollTop centering uses measured prefix offset
    expect(estimateScrollTopForIndex(70, 400, 36, index)).toBe(
      offset70 - 200 + 228 / 2,
    );
  });
});
