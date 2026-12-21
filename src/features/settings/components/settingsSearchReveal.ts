import { registerEventEntries } from '@/hooks/useEventRegistry';
import { useSettingsShellStore } from '@/stores/settingsShellStore';

/** 标题类候选元素；data-settings-anchor 允许各 Tab 显式打点优先匹配 */
const CANDIDATE_SELECTOR = '[data-settings-anchor], h2, h3, h4, legend, label';

const POLL_INTERVAL_MS = 100;
const DEFAULT_TIMEOUT_MS = 3_000;
const HIGHLIGHT_DURATION_MS = 2_200;
export const SETTINGS_SEARCH_HIT_CLASS = 'settings-search-hit';
/** 内容区根节点 id（Settings.tsx renderSettingsMainContent） */
export const SETTINGS_MAIN_CONTENT_ID = 'settings-main-content';

function isVisibleTarget(element: HTMLElement): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"], .sr-only')) return false;
  // 仅在标题命中时读样式。content-visibility:auto 的离屏行没有布局盒，仍须允许定位。
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

function normalize(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 在 root 内按标题文本查找目标元素（纯 DOM 查询，可单测）。
 * 优先级：data-settings-anchor 精确值 > 标题文本全等 > 标题文本前缀。
 */
export function findSettingsRevealTarget(root: ParentNode, label: string): HTMLElement | null {
  const needle = normalize(label);
  if (!needle) return null;

  const candidates = Array.from(root.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR));
  let exactHit: HTMLElement | null = null;
  let prefixHit: HTMLElement | null = null;
  for (const el of candidates) {
    const anchor = el.getAttribute('data-settings-anchor') === needle;
    const text = normalize(el.textContent);
    const exact = text === needle || text.endsWith(` / ${needle}`);
    if (!anchor && !exact && !text.startsWith(needle)) continue;
    if (!isVisibleTarget(el)) continue;
    if (anchor) return el;
    // 同名分组标题和控制项同时存在时，定位到具体行。
    if (exact && (!exactHit || (!exactHit.closest('.group') && el.closest('.group')))) {
      exactHit = el;
    } else if (!prefixHit) {
      prefixHit = el;
    }
  }
  return exactHit ?? prefixHit;
}

/** 命中行的高亮宿主：优先所在设置行（SettingRow/SwitchRow 的 group 容器），否则元素自身 */
function resolveHighlightHost(target: HTMLElement): HTMLElement {
  return target.closest<HTMLElement>('.group') ?? target;
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

let cancelActiveReveal: (() => void) | null = null;

/**
 * 切换 tab 后调用：轮询等待目标行挂载，命中即滚动 + 高亮。
 * 同一时刻只保留一个进行中的定位（新的搜索跳转会取消上一个）。
 * 返回取消函数（组件卸载 / 测试清理用）。
 */
export function revealSettingsSection(
  label: string,
  options?: { timeoutMs?: number; expandSpecializedModels?: boolean },
): () => void {
  cancelActiveReveal?.();

  const { activeTab, dataGovernanceTabTarget } = useSettingsShellStore.getState();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();
  let intervalId: ReturnType<typeof setInterval> | null = null;
  let highlightTimerId: ReturnType<typeof setTimeout> | null = null;
  let highlighted: HTMLElement | null = null;
  let expanded = false;

  // 不在引用 DOM 的旧页上定位，也不回放到相同标签的下一次打开。
  const unsubscribe = useSettingsShellStore.subscribe((state) => {
    if (state.activeTab !== activeTab || state.dataGovernanceTabTarget !== dataGovernanceTabTarget) cleanup();
  });
  const userEvents = ['keydown', 'pointerdown', 'wheel', 'touchstart'] as const;
  const cleanup = () => {
    unsubscribe();
    unregisterEvents();
    if (intervalId != null) clearInterval(intervalId);
    intervalId = null;
    if (highlightTimerId != null) clearTimeout(highlightTimerId);
    highlightTimerId = null;
    if (highlighted) highlighted.classList.remove(SETTINGS_SEARCH_HIT_CLASS);
    highlighted = null;
    if (cancelActiveReveal === cleanup) cancelActiveReveal = null;
  };
  cancelActiveReveal = cleanup;
  const unregisterEvents = registerEventEntries(userEvents.map((type) => ({
    target: 'document' as const, type, listener: cleanup, options: { capture: true, passive: true },
  })));

  const tryReveal = (): boolean => {
    // 外层 activeTab 先变化，ShellViewSwitch 退出动画和 Suspense 之后内层 panel 才替换。
    const roots = document.querySelectorAll<HTMLElement>(`[id="${SETTINGS_MAIN_CONTENT_ID}"]`);
    const root = Array.from(roots).find((el) =>
      (!el.dataset.settingsActiveTab || el.dataset.settingsActiveTab === activeTab) && isVisibleTarget(el));
    if (!root) return false;
    const panel = root.dataset.settingsActiveTab
      ? Array.from(root.querySelectorAll<HTMLElement>('[data-settings-panel-tab]'))
        .find((el) => el.dataset.settingsPanelTab === activeTab && isVisibleTarget(el))
      : root;
    if (!panel) return false;
    const focus = document.activeElement;
    const canFocus = focus === document.body || focus === panel || focus?.matches('[data-settings-search], [data-wb-sys-drawer-handle]');
    // 直接搜索分区名时回到顶端；只有从普通目录返回才沿用上次的阅读位置。
    if (panel.dataset.settingsPanelTitle === label) {
      const viewport = panel.closest<HTMLElement>('.settings-scroll-viewport');
      if (viewport) viewport.scrollTop = 0;
      if (canFocus) panel.focus({ preventScroll: true });
      cleanup();
      return true;
    }
    if (activeTab === 'models' && options?.expandSpecializedModels && !expanded) {
      const disclosure = panel.querySelector<HTMLButtonElement>(
        'button[aria-controls="specialized-models-panel"][aria-expanded="false"]',
      );
      if (disclosure && isVisibleTarget(disclosure)) {
        expanded = true;
        disclosure.click();
        return false;
      }
    }
    const target = findSettingsRevealTarget(panel, label);
    if (!target) return false;

    if (intervalId != null) clearInterval(intervalId);
    intervalId = null;

    // 让下一次 Tab 从命中行继续，避免重新走完侧栏。若用户已在别处输入则不抢焦点。
    if (canFocus && target.matches('h2, h3, h4, legend')) {
      const temporary = !target.hasAttribute('tabindex');
      if (temporary) target.tabIndex = -1;
      target.focus({ preventScroll: true });
      if (temporary) {
        // 键盘事件或高亮超时清理得太早时，Chromium 的 Tab 会从整个页面开头重新走。
        const restore = () => {
          if (target.getAttribute('tabindex') === '-1') target.removeAttribute('tabindex');
        };
        if (target === document.activeElement) {
          registerEventEntries([{ target, type: 'blur', listener: restore, options: { once: true } }]);
        } else restore();
      }
    }
    target.scrollIntoView({
      block: 'center',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
    highlighted = resolveHighlightHost(target);
    highlighted.classList.add(SETTINGS_SEARCH_HIT_CLASS);
    highlightTimerId = setTimeout(cleanup, HIGHLIGHT_DURATION_MS);
    return true;
  };

  // 首帧先试一次（同 tab 内跳转无需等待），未命中再进入轮询
  if (!tryReveal()) {
    intervalId = setInterval(() => {
      if (Date.now() - startedAt >= timeoutMs) {
        cleanup();
        return;
      }
      tryReveal();
    }, POLL_INTERVAL_MS);
  }

  return cleanup;
}
