/** 画布节点拖放落点解析：二维空间网格邻域索引 + 最近邻 + 沿兄弟排列轴三分 + 可选滞回 */

import type { LayoutDirection } from '../types';

export type DropMode = 'child' | 'sibling-before' | 'sibling-after';

/**
 * 兄弟节点的排列轴：
 * - vertical：兄弟沿 Y 轴上下排列（left/right/both/radial 等水平生长布局，默认）
 * - horizontal：兄弟沿 X 轴左右排列（up/down 垂直生长布局，如组织结构图）
 *
 * sibling-before/after 沿该轴判定：vertical 用上下三分，horizontal 用左右三分。
 */
export type DropOrientation = 'vertical' | 'horizontal';

/** 由当前布局方向推导兄弟排列轴（生长轴的垂直方向） */
export function dropOrientationForDirection(
  direction: LayoutDirection | string | undefined,
): DropOrientation {
  return direction === 'up' || direction === 'down' ? 'horizontal' : 'vertical';
}

export const DROP_TARGET_RADIUS = 150;
/** 二维空间哈希桶边长（>= DROP_TARGET_RADIUS，查询仅落入最多 3x3 邻域桶） */
export const DROP_GRID_CELL_SIZE = 250;
/** 已命中目标相对新 closest 的距离余量内保持不变，减少目标跳动 */
export const DROP_CLOSEST_HYSTERESIS = 24;
/** 相对目标高度的上下带（约垂直三分） */
export const DROP_MODE_BAND_RATIO = 0.3;
/** 模式切换滞回（相对目标高度），避免在边界附近闪烁 */
export const DROP_MODE_HYSTERESIS_RATIO = 0.08;

export interface DropCandidate {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 二维空间网格索引：按 cellX -> cellY -> 桶内候选列表组织，避免字符串键分配与哈希冲突 */
export interface DropSpatialGrid {
  readonly cellSize: number;
  readonly maxHalfSize: number;
  readonly buckets: ReadonlyMap<number, ReadonlyMap<number, readonly DropCandidate[]>>;
  readonly byId: ReadonlyMap<string, DropCandidate>;
}

/** 在拖拽开始时一次性 O(N) 构建非拖拽子树节点的空间网格索引 */
export function buildDropSpatialGrid(
  candidates: readonly DropCandidate[],
  cellSize = DROP_GRID_CELL_SIZE,
): DropSpatialGrid {
  const safeCellSize = cellSize > 0 ? cellSize : DROP_GRID_CELL_SIZE;
  const buckets = new Map<number, Map<number, DropCandidate[]>>();
  const byId = new Map<string, DropCandidate>();
  let maxHalfSize = 0;

  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    maxHalfSize = Math.max(maxHalfSize, c.width / 2, c.height / 2);
    byId.set(c.id, c);
    const cx = c.x + c.width / 2;
    const cy = c.y + c.height / 2;
    const gx = Math.floor(cx / safeCellSize);
    const gy = Math.floor(cy / safeCellSize);
    let col = buckets.get(gx);
    if (!col) {
      col = new Map<number, DropCandidate[]>();
      buckets.set(gx, col);
    }
    let cell = col.get(gy);
    if (!cell) {
      cell = [];
      col.set(gy, cell);
    }
    cell.push(c);
  }

  return { cellSize: safeCellSize, maxHalfSize, buckets, byId };
}

/**
 * 直接指向节点正文时，指针优先于拖动卡片的中心。否则保留原有边缘调序和邻近吸附。
 * 例如从较高的备注卡片上沿起拖，指针到达短标题时，卡片中心可能仍在标题下方。
 */
export function findChildDropAtPointer(
  grid: DropSpatialGrid,
  x: number,
  y: number,
  orientation: DropOrientation,
): DropCandidate | undefined {
  return queryDropSpatialGrid(grid, x, y, grid.maxHalfSize).find((node) => {
    const dx = Math.abs(x - node.x - node.width / 2);
    const dy = Math.abs(y - node.y - node.height / 2);
    return dx <= node.width * (orientation === 'horizontal' ? DROP_MODE_BAND_RATIO : 0.5) &&
      dy <= node.height * (orientation === 'vertical' ? DROP_MODE_BAND_RATIO : 0.5);
  });
}

/** 在空间网格中按半径做 O(1) 邻域查询，返回轴向包围盒落入半径内的候选列表 */
export function queryDropSpatialGrid(
  grid: DropSpatialGrid,
  dragCenterX: number,
  dragCenterY: number,
  radius = DROP_TARGET_RADIUS,
): DropCandidate[] {
  const { cellSize, buckets } = grid;
  const minGx = Math.floor((dragCenterX - radius) / cellSize);
  const maxGx = Math.floor((dragCenterX + radius) / cellSize);
  const minGy = Math.floor((dragCenterY - radius) / cellSize);
  const maxGy = Math.floor((dragCenterY + radius) / cellSize);
  const result: DropCandidate[] = [];

  for (let gx = minGx; gx <= maxGx; gx += 1) {
    const col = buckets.get(gx);
    if (!col) continue;
    for (let gy = minGy; gy <= maxGy; gy += 1) {
      const cell = col.get(gy);
      if (!cell) continue;
      for (let i = 0; i < cell.length; i += 1) {
        const c = cell[i]!;
        if (isWithinDropRadius(dragCenterX, dragCenterY, c, radius)) {
          result.push(c);
        }
      }
    }
  }

  return result;
}

export interface ResolveDropTargetInput {
  dragCenterX: number;
  dragCenterY: number;
  candidates: DropCandidate[];
  previousTargetId: string | null;
  previousMode: DropMode;
  /** 兄弟排列轴，默认 vertical（保持旧行为） */
  orientation?: DropOrientation;
  /** 当前视图根节点 ID：命中该节点时强制钳制为 child 模式，禁止生成根级兄弟落点 */
  lockedChildOnlyId?: string | null;
  radius?: number;
  closestHysteresis?: number;
  modeBandRatio?: number;
  modeHysteresisRatio?: number;
}

export interface ResolveDropTargetResult {
  targetId: string | null;
  mode: DropMode;
  dist: number;
}

function candidateDist(
  dragCenterX: number,
  dragCenterY: number,
  c: DropCandidate,
): number {
  const cx = c.x + c.width / 2;
  const cy = c.y + c.height / 2;
  return Math.hypot(dragCenterX - cx, dragCenterY - cy);
}

/** 在半径内找最近候选；若上一目标仍在半径内且距离不差于 closest+滞回，则保持上一目标 */
export function pickClosestDropTarget(
  dragCenterX: number,
  dragCenterY: number,
  candidates: DropCandidate[],
  previousTargetId: string | null,
  radius = DROP_TARGET_RADIUS,
  closestHysteresis = DROP_CLOSEST_HYSTERESIS,
): { targetId: string | null; dist: number } {
  let closestId: string | null = null;
  let closestDist = Infinity;

  for (const c of candidates) {
    const dist = candidateDist(dragCenterX, dragCenterY, c);
    if (dist < closestDist && dist < radius) {
      closestDist = dist;
      closestId = c.id;
    }
  }

  if (!closestId) {
    return { targetId: null, dist: Infinity };
  }

  if (previousTargetId && previousTargetId !== closestId) {
    const prev = candidates.find(c => c.id === previousTargetId);
    if (prev) {
      const prevDist = candidateDist(dragCenterX, dragCenterY, prev);
      if (prevDist < radius && prevDist <= closestDist + closestHysteresis) {
        return { targetId: previousTargetId, dist: prevDist };
      }
    }
  }

  return { targetId: closestId, dist: closestDist };
}

/** 沿排列轴的相对位移 -> 落点模式；对当前模式做滞回，减少边界闪烁（轴无关核心） */
function resolveDropModeAlongAxis(
  rel: number,
  extent: number,
  previousMode: DropMode,
  modeBandRatio: number,
  modeHysteresisRatio: number,
): DropMode {
  const band = extent * modeBandRatio;
  const hyst = extent * modeHysteresisRatio;

  if (previousMode === 'sibling-before') {
    if (rel < -band + hyst) return 'sibling-before';
    if (rel > band + hyst) return 'sibling-after';
    return 'child';
  }
  if (previousMode === 'sibling-after') {
    if (rel > band - hyst) return 'sibling-after';
    if (rel < -band - hyst) return 'sibling-before';
    return 'child';
  }
  // child：离开中带需越过更远一点
  if (rel < -band - hyst) return 'sibling-before';
  if (rel > band + hyst) return 'sibling-after';
  return 'child';
}

/** 相对目标垂直位置 -> 落点模式（vertical 轴便捷入口，保持既有 API） */
export function resolveDropMode(
  dragCenterY: number,
  target: DropCandidate,
  previousMode: DropMode,
  modeBandRatio = DROP_MODE_BAND_RATIO,
  modeHysteresisRatio = DROP_MODE_HYSTERESIS_RATIO,
): DropMode {
  const targetH = target.height || 36;
  const targetCenterY = target.y + targetH / 2;
  return resolveDropModeAlongAxis(
    dragCenterY - targetCenterY,
    targetH,
    previousMode,
    modeBandRatio,
    modeHysteresisRatio,
  );
}

/** 相对目标水平位置 -> 落点模式（horizontal 轴：up/down 布局的左右三分） */
export function resolveDropModeHorizontal(
  dragCenterX: number,
  target: DropCandidate,
  previousMode: DropMode,
  modeBandRatio = DROP_MODE_BAND_RATIO,
  modeHysteresisRatio = DROP_MODE_HYSTERESIS_RATIO,
): DropMode {
  const targetW = target.width || 100;
  const targetCenterX = target.x + targetW / 2;
  return resolveDropModeAlongAxis(
    dragCenterX - targetCenterX,
    targetW,
    previousMode,
    modeBandRatio,
    modeHysteresisRatio,
  );
}

export function resolveDropTarget(input: ResolveDropTargetInput): ResolveDropTargetResult {
  const {
    dragCenterX,
    dragCenterY,
    candidates,
    previousTargetId,
    previousMode,
    orientation = 'vertical',
    lockedChildOnlyId = null,
    radius = DROP_TARGET_RADIUS,
    closestHysteresis = DROP_CLOSEST_HYSTERESIS,
    modeBandRatio = DROP_MODE_BAND_RATIO,
    modeHysteresisRatio = DROP_MODE_HYSTERESIS_RATIO,
  } = input;

  const { targetId, dist } = pickClosestDropTarget(
    dragCenterX,
    dragCenterY,
    candidates,
    previousTargetId,
    radius,
    closestHysteresis,
  );

  if (!targetId) {
    return { targetId: null, mode: 'child', dist };
  }

  if (lockedChildOnlyId && targetId === lockedChildOnlyId) {
    return { targetId, mode: 'child', dist };
  }

  const target = candidates.find(c => c.id === targetId);
  if (!target) {
    return { targetId: null, mode: 'child', dist: Infinity };
  }

  // 换目标时用无滞回的三分，避免继承上一目标的 mode 粘性
  const modePrev = targetId === previousTargetId ? previousMode : 'child';
  const mode = orientation === 'horizontal'
    ? resolveDropModeHorizontal(
        dragCenterX,
        target,
        modePrev,
        modeBandRatio,
        modeHysteresisRatio,
      )
    : resolveDropMode(
        dragCenterY,
        target,
        modePrev,
        modeBandRatio,
        modeHysteresisRatio,
      );

  return { targetId, mode, dist };
}

/**
 * 候选预筛：中心距超出半径的候选永远选不中（pick 与滞回均要求 dist < radius），
 * 用轴向包围盒先剔除，避免大图拖拽时每帧为全量节点构造候选对象。
 */
export function isWithinDropRadius(
  dragCenterX: number,
  dragCenterY: number,
  c: DropCandidate,
  radius = DROP_TARGET_RADIUS,
): boolean {
  const cx = c.x + c.width / 2;
  const cy = c.y + c.height / 2;
  return Math.abs(dragCenterX - cx) <= radius && Math.abs(dragCenterY - cy) <= radius;
}
