import { useLayoutEffect, useState } from 'react';

/** Resolve the controls inside this window only, including when the shell mounts late. */
export function useChatTitlebarSlot(windowId: string) {
  const [titlebarTarget, setTitlebarTarget] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const escapedWindowId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(windowId) : windowId;
    const shell = document.querySelector<HTMLElement>(`[data-wb-window-id="${escapedWindowId}"]`);
    // slot 在窗口壳内时查询范围收窄到壳节点；仅测试等无壳环境回退全文档
    const queryRoot: ParentNode = shell ?? document;
    let currentTarget: HTMLElement | null = null;
    let observer: MutationObserver | null = null;
    const findTarget = () => {
      const target = Array.from(queryRoot.querySelectorAll<HTMLElement>('[data-wb-titlebar-slot]'))
        .find((element) => element.dataset.windowId === windowId) ?? null;
      if (!target) return;
      currentTarget = target;
      setTitlebarTarget((current) => current === target ? current : target);
      // titlebar slot 与窗口同生命周期；命中后无需继续观察聊天流中的高频 DOM 变更。
      observer?.disconnect();
      observer = null;
    };
    findTarget();
    if (!currentTarget) {
      observer = new MutationObserver(findTarget);
      observer.observe(shell ?? document.body, { childList: true, subtree: true });
    }
    return () => observer?.disconnect();
  }, [windowId]);

  return titlebarTarget;
}
