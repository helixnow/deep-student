import { isAndroid, isMobilePlatform, isWebUiShell } from '@/utils/platform';

export interface SlowFrontendSpan {
  kind: 'longtask' | 'event' | 'frame';
  name: string;
  targetTag: string | null;
  durationMs: number;
  atIso: string;
}

const MAX_SLOW_SPANS = 50;
const SLOW_FRAME_THRESHOLD_MS = 80;

const slowSpans: SlowFrontendSpan[] = [];
let installed = false;

function pushSlowSpan(span: SlowFrontendSpan): void {
  if (slowSpans.length >= MAX_SLOW_SPANS) {
    slowSpans.shift();
  }
  slowSpans.push(span);
}

function safeTargetTag(target: EventTarget | null | undefined): string | null {
  if (!target || typeof (target as Element).tagName !== 'string') return null;
  const el = target as Element;
  const tag = el.tagName.toLowerCase();
  const testId = el.getAttribute?.('data-testid');
  return testId ? `${tag}[data-testid="${testId.slice(0, 64)}"]` : tag;
}

/**
 * Installs a lightweight, zero-PII passive collector for main-thread Long Tasks (>50ms)
 * and slow interaction frames (>=80ms) so exported diagnostic bundles carry actionable
 * UI responsiveness context without recording any user text or document content.
 */
export function installFrontendDiagnosticsCollector(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  if (typeof PerformanceObserver === 'function') {
    const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
      ? PerformanceObserver.supportedEntryTypes
      : [];
    if (supported.includes('longtask')) {
      try {
        const longTaskObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            pushSlowSpan({
              kind: 'longtask',
              name: entry.name || 'self',
              targetTag: null,
              durationMs: Math.round(entry.duration * 10) / 10,
              atIso: new Date().toISOString(),
            });
          }
        });
        longTaskObserver.observe({ type: 'longtask', buffered: true });
      } catch (err) {
        console.warn('[diagnostics] longtask observer unavailable:', err);
      }
    }
    if (supported.includes('event')) {
      try {
        const eventObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration < SLOW_FRAME_THRESHOLD_MS) continue;
            const evtEntry = entry as PerformanceEntry & { target?: EventTarget | null };
            pushSlowSpan({
              kind: 'event',
              name: entry.name || 'interaction',
              targetTag: safeTargetTag(evtEntry.target),
              durationMs: Math.round(entry.duration * 10) / 10,
              atIso: new Date().toISOString(),
            });
          }
        });
        eventObserver.observe({
          type: 'event',
          durationThreshold: SLOW_FRAME_THRESHOLD_MS,
          buffered: true,
        } as PerformanceObserverInit);
      } catch (err) {
        console.warn('[diagnostics] event timing observer unavailable:', err);
      }
    }
  }

  if (typeof window.addEventListener === 'function' && typeof requestAnimationFrame === 'function') {
    const trackFrameLatency = (kindName: string) => (ev: Event) => {
      const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const targetTag = safeTargetTag(ev.target);
      requestAnimationFrame(() => {
        const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const delta = end - start;
        if (delta >= SLOW_FRAME_THRESHOLD_MS) {
          pushSlowSpan({
            kind: 'frame',
            name: kindName,
            targetTag,
            durationMs: Math.round(delta * 10) / 10,
            atIso: new Date().toISOString(),
          });
        }
      });
    };
    const eventTarget: EventTarget = globalThis;
    eventTarget.addEventListener('keydown', trackFrameLatency('keydown->raf'), { passive: true, capture: true });
    eventTarget.addEventListener('pointerdown', trackFrameLatency('pointerdown->raf'), { passive: true, capture: true });
  }
}

export function recordSlowFrontendSpanForTest(span: SlowFrontendSpan): void {
  pushSlowSpan(span);
}

export function clearSlowFrontendSpansForTest(): void {
  slowSpans.length = 0;
}

export function captureFrontendDiagnosticsContextJson(): string {
  const nav = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { deviceMemory?: number })
    : undefined;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const maxDurationMs = slowSpans.reduce((max, item) => Math.max(max, item.durationMs), 0);
  const shell = isAndroid()
    ? 'android'
    : isMobilePlatform()
      ? 'mobile'
      : isWebUiShell()
        ? 'web'
        : 'desktop';

  const snapshot = {
    schema_version: 1,
    captured_at: new Date().toISOString(),
    frontend_runtime: {
      shell,
      language: nav?.language ?? null,
      user_agent: nav?.userAgent ?? null,
      hardware_concurrency: typeof nav?.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : null,
      device_memory_gb: typeof nav?.deviceMemory === 'number' ? nav.deviceMemory : null,
      viewport: typeof window !== 'undefined'
        ? {
            inner_width: window.innerWidth,
            inner_height: window.innerHeight,
            device_pixel_ratio: window.devicePixelRatio ?? 1,
          }
        : null,
      material_tier: docEl?.getAttribute?.('data-wb-material') ?? null,
      theme_class: docEl?.classList?.contains('dark') ? 'dark' : 'light',
      route_pathname: typeof window !== 'undefined' ? window.location?.pathname ?? '/' : null,
    },
    ui_responsiveness: {
      slow_threshold_ms: SLOW_FRAME_THRESHOLD_MS,
      recorded_count: slowSpans.length,
      max_duration_ms: maxDurationMs,
      recent_spans: [...slowSpans],
    },
  };

  return JSON.stringify(snapshot, null, 2);
}
