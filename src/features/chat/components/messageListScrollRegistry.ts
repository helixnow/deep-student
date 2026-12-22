/**
 * A45-5（docs/dev/acr/ACR-4.5.md）— Chat 消息列表程序化滚动注册表
 *
 * 背景：workbench chat 的 scrollToMessage 旧实现靠 querySelector 找
 * role="log" 的子节点，虚拟化长会话（>80 条）时目标行未渲染、DOM 里根本
 * 不存在，定位必然失败（chat/register.ts 已知遗留）。
 *
 * 方案：MessageList 挂载期把「按 messageId 程序化滚动」的 handle 注册到
 * 这里（key = sessionId），内部按渲染模式分派——虚拟化模式走
 * @tanstack/react-virtual 的行偏移，直渲模式先补齐尾部窗口再按
 * DOM 定位；滚动后等目标行真实挂载才报成功。消费方（workbench
 * chat/register.ts）只依赖本注册表，不感知列表内部实现。
 *
 * 本模块保持零 React 依赖（纯 Map 注册表），workbench 侧可安全动态 import。
 */

/** 定位结果状态 */
export type ChatMessageScrollStatus =
  /** 已滚动且目标行已挂载 */
  | 'scrolled'
  /** messageId 不在该会话的 messageOrder 中 */
  | 'message_not_found'
  /** 视口/虚拟化未就绪，或等待挂载超时 */
  | 'view_not_ready';

export interface ChatMessageScrollResult {
  status: ChatMessageScrollStatus;
  /** status === 'scrolled' 时的目标消息行元素（供 flash/选中演出使用） */
  element?: HTMLElement | null;
}

export interface ChatMessageListScrollHandle {
  /** 工作台独立窗口和主窗可以同时展示同一会话，经典版无窗口 ID。 */
  windowId?: string;
  /** 聚焦状态在查询时读取。同一会话的主窗和独立窗可同时保持挂载。 */
  isFocused?: () => boolean;
  /** 滚动到指定消息并等待目标行挂载；对不可达情况诚实返回失败状态 */
  scrollToMessage: (messageId: string, signal?: AbortSignal) => Promise<ChatMessageScrollResult>;
  openSearch?: (query: string) => void;
}

// 用注册项区分同一 handle 的多次挂载，保证迟到或重复的注销只清理自己。
const handles = new Map<string, Array<{ handle: ChatMessageListScrollHandle }>>();
const readyListeners = new Set<(id: string, handle: ChatMessageListScrollHandle) => void>();

/** 冷启动时等待目标会话的消息列表挂载，换会话立即取消等待。 */
export function whenChatMessageListReady(
  sessionId: string,
  onReady: (handle: ChatMessageListScrollHandle) => void,
  windowId?: string,
): () => void {
  const handle = getChatMessageListScrollHandle(sessionId, windowId);
  if (handle) {
    onReady(handle);
    return () => {};
  }
  const listener = (id: string, next: ChatMessageListScrollHandle) => {
    if (id !== sessionId || (windowId && next.windowId !== windowId)) return;
    readyListeners.delete(listener);
    onReady(next);
  };
  readyListeners.add(listener);
  return () => { readyListeners.delete(listener); };
}

/**
 * 注册会话的滚动 handle；返回注销函数。
 * 每次注册只清理自己的列表，独立窗口关闭后主窗仍可用于定位。
 */
export function registerChatMessageListScrollHandle(
  sessionId: string,
  handle: ChatMessageListScrollHandle,
): () => void {
  const mounted = handles.get(sessionId) ?? [];
  const entry = { handle };
  mounted.unshift(entry);
  handles.set(sessionId, mounted);
  readyListeners.forEach((listener) => listener(sessionId, handle));
  return () => {
    const index = mounted.indexOf(entry);
    if (index < 0) return;
    mounted.splice(index, 1);
    if (!mounted.length) handles.delete(sessionId);
  };
}

export function getChatMessageListScrollHandle(
  sessionId: string,
  windowId?: string,
): ChatMessageListScrollHandle | null {
  const mounted = handles.get(sessionId);
  if (!mounted?.length) return null;
  // 指定了窗口就等它自己挂载，不能把定位交给碰巧已经就绪的另一个副本。
  // 同窗新旧列表短暂重叠时，指定窗口、当前焦点与默认回退均优先最近挂载的列表。
  if (windowId) return mounted.find(({ handle }) => handle.windowId === windowId)?.handle ?? null;
  return mounted.find(({ handle }) => handle.isFocused?.())?.handle ?? mounted[0].handle;
}
