import * as React from 'react';

// ============ Root Menu Context ============

export interface AppMenuContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: React.RefObject<HTMLDivElement>;
  contentRef: React.RefObject<HTMLDivElement>;
  menuId: string;
  mode: 'dropdown' | 'context';
  position: { x: number; y: number };
  setPosition: (pos: { x: number; y: number }) => void;
  /** ArrowUp enters at the end. Pointer open keeps focus on the menu shell. */
  openIntentRef: React.MutableRefObject<'keyboard' | 'last' | 'pointer'>;
  openerRef: React.RefObject<HTMLElement>;
  /** 浮层归属 ownerId：非 null 时菜单打开会向 OverlayCoordinator 登记归属。 */
  overlayOwnerId: string | null;
}

export const AppMenuContext = React.createContext<AppMenuContextValue | null>(null);

// ============ Overlay Owner Context ============
// 面板级 overlayOwnerId 供给：面板（owner）用 Provider 包住内容后，其中所有
// AppMenu 打开时自动向 OverlayCoordinator 登记浮层归属，无需逐个调用点传 prop。
// 默认 null（不登记），既有调用点行为不变；AppMenu 的 overlayOwnerId prop
// 优先于该 context（就近覆盖）。

export const AppMenuOverlayOwnerContext = React.createContext<string | null>(null);

export interface AppMenuOverlayOwnerProviderProps {
  /** 面板自定的稳定 ownerId（如 'input-bar-composer'）；null 表示不登记。 */
  ownerId: string | null;
  children: React.ReactNode;
}

export function AppMenuOverlayOwnerProvider({ ownerId, children }: AppMenuOverlayOwnerProviderProps) {
  return (
    <AppMenuOverlayOwnerContext.Provider value={ownerId}>
      {children}
    </AppMenuOverlayOwnerContext.Provider>
  );
}

// ============ Sub 同级互斥协调 Context ============
// 同一层级（同一个 Content / SubContent 下）的多个 AppMenuSub 互斥：
// 打开一个时其余自动关闭。openOnClick 模式没有 mouseleave 收合路径，
// 没有协调器时多个飞出层会同时叠加显示。

export interface AppMenuSubLevelContextValue {
  activeSubId: string | null;
  hoverDelay: number;
  openingPoint?: React.MutableRefObject<AppMenuContextValue['position'] | undefined>;
  protectUntil: React.MutableRefObject<number>;
  setActiveSubId: React.Dispatch<React.SetStateAction<string | null>>;
}

export const AppMenuSubLevelContext = React.createContext<AppMenuSubLevelContextValue | null>(null);

/** Share sibling selection inside an existing menu shell. Click and keyboard never wait. */
export function AppMenuSubLevelProvider({
  children,
  hoverDelay = 0,
  contextPoint,
}: {
  children: React.ReactNode;
  hoverDelay?: number;
  /** A fitted context menu can appear under its own stationary pointer. */
  contextPoint?: AppMenuContextValue['position'];
}) {
  const [activeSubId, setActiveSubId] = React.useState<string | null>(null);
  const protectUntil = React.useRef(0);
  const openingPoint = React.useRef(contextPoint);
  React.useLayoutEffect(() => {
    openingPoint.current = contextPoint;
  }, [contextPoint]);
  const value = React.useMemo(
    () => ({ activeSubId, setActiveSubId, hoverDelay, protectUntil, openingPoint: contextPoint && openingPoint }),
    [activeSubId, contextPoint, hoverDelay],
  );
  return (
    <AppMenuSubLevelContext.Provider value={value}>
      {children}
    </AppMenuSubLevelContext.Provider>
  );
}

// ============ SubMenu Context ============

export interface AppMenuSubContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: React.RefObject<HTMLDivElement>;
  contentRef: React.RefObject<HTMLDivElement>;
  openOnClick: boolean;
  focusRequest: { intent: 'keyboard' | 'pointer' } | null;
  openSub: () => void;
  hoverSub: () => void;
  openWithFocus: (intent: 'keyboard' | 'pointer') => void;
  closeSub: () => void;
  scheduleClose: () => void;
}

export const AppMenuSubContext = React.createContext<AppMenuSubContextValue | null>(null);
