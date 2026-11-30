import { useEffect, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import i18n from 'i18next';

export type RichCodeRendererKind =
  | 'vega-lite'
  | 'dot'
  | 'abc'
  | 'wavedrom'
  | 'molecule-2d'
  | 'molecule-3d'
  | 'geojson';

interface RichCodeRendererProps {
  kind: RichCodeRendererKind;
  source: string;
}

/** chatV2:renderer.rich.* 文案；i18n 未就绪（测试/极早期）时回落中文原文 */
const richText = (key: string, fallback: string): string => {
  const translated = i18n.t(`chatV2:renderer.rich.${key}`, { defaultValue: fallback });
  return typeof translated === 'string' && translated ? translated : fallback;
};

const sanitizeSvg = (svg: string) => DOMPurify.sanitize(svg, {
  USE_PROFILES: { svg: true, svgFilters: true },
  ADD_TAGS: ['style'],
  FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'embed', 'object'],
  FORBID_ATTR: ['xlink:href'],
});

function rejectRemoteValue(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(rejectRemoteValue);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'url' && typeof child === 'string') {
      throw new Error(richText('remoteUrlNotAllowed', '该渲染器只接受内嵌数据，不允许远程 URL。'));
    }
    rejectRemoteValue(child);
  }
}

function geoJsonSvg(source: string): string {
  const input = JSON.parse(source) as any;
  const geometries: Array<{ type: string; coordinates: any }> = [];
  const add = (item: any) => {
    if (!item) return;
    if (item.type === 'FeatureCollection') item.features?.forEach(add);
    else if (item.type === 'Feature') add(item.geometry);
    else if (item.type === 'GeometryCollection') item.geometries?.forEach(add);
    else if (item.type && item.coordinates) geometries.push(item);
  };
  add(input);
  if (!geometries.length) throw new Error(richText('geoJsonEmpty', 'GeoJSON 中没有可显示的几何对象。'));

  const points: Array<[number, number]> = [];
  const collect = (coords: any) => {
    if (typeof coords?.[0] === 'number' && typeof coords?.[1] === 'number') points.push(coords);
    else if (Array.isArray(coords)) coords.forEach(collect);
  };
  geometries.forEach((geometry) => collect(geometry.coordinates));
  if (!points.length) throw new Error(richText('geoJsonInvalidCoordinates', 'GeoJSON 坐标无效。'));
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const minX = Math.min(...xs); const maxX = Math.max(...xs);
  const minY = Math.min(...ys); const maxY = Math.max(...ys);
  const width = 520; const height = 300; const padding = 18;
  const xScale = (x: number) => padding + ((x - minX) / (maxX - minX || 1)) * (width - padding * 2);
  const yScale = (y: number) => height - padding - ((y - minY) / (maxY - minY || 1)) * (height - padding * 2);
  const path = (coords: Array<[number, number]>, close = false) => coords
    .map(([x, y], index) => `${index ? 'L' : 'M'}${xScale(x).toFixed(2)} ${yScale(y).toFixed(2)}`)
    .join(' ') + (close ? ' Z' : '');
  const elements: string[] = [];
  const draw = (geometry: any) => {
    const { type, coordinates } = geometry;
    if (type === 'Point') elements.push(`<circle cx="${xScale(coordinates[0])}" cy="${yScale(coordinates[1])}" r="4" />`);
    else if (type === 'MultiPoint') coordinates.forEach((point: [number, number]) => draw({ type: 'Point', coordinates: point }));
    else if (type === 'LineString') elements.push(`<path d="${path(coordinates)}" />`);
    else if (type === 'MultiLineString') coordinates.forEach((line: Array<[number, number]>) => draw({ type: 'LineString', coordinates: line }));
    else if (type === 'Polygon') coordinates.forEach((ring: Array<[number, number]>) => elements.push(`<path class="geojson-area" d="${path(ring, true)}" />`));
    else if (type === 'MultiPolygon') coordinates.forEach((polygon: Array<Array<[number, number]>>) => draw({ type: 'Polygon', coordinates: polygon }));
  };
  geometries.forEach(draw);
  return `<svg class="geojson-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="GeoJSON map"><rect width="100%" height="100%" rx="8" /><g>${elements.join('')}</g></svg>`;
}

const readIsDarkTheme = (): boolean =>
  typeof document !== 'undefined' &&
  (document.documentElement.classList.contains('dark') ||
    document.documentElement.getAttribute('data-theme') === 'dark' ||
    Boolean(document.body?.classList.contains('dark')));

type DarkThemeListener = (isDark: boolean) => void;

const darkThemeListeners = new Set<DarkThemeListener>();
let sharedThemeObserver: MutationObserver | null = null;
let sharedLastIsDark = false;

/**
 * Shared single document-level theme subscriber (`class` / `data-theme` on `<html>`).
 * Prevents N per-diagram `MutationObserver` instances from firing synchronously on
 * theme toggle and only notifies listeners when dark/light mode actually flips.
 */
export function subscribeDocumentDarkMode(listener: DarkThemeListener): () => void {
  if (typeof MutationObserver !== 'function' || typeof document === 'undefined') {
    return () => {};
  }

  if (darkThemeListeners.size === 0) {
    sharedLastIsDark = readIsDarkTheme();
    sharedThemeObserver = new MutationObserver(() => {
      const nextIsDark = readIsDarkTheme();
      if (nextIsDark === sharedLastIsDark) return;
      sharedLastIsDark = nextIsDark;
      for (const cb of Array.from(darkThemeListeners)) {
        cb(nextIsDark);
      }
    });
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme'],
    });
  }

  darkThemeListeners.add(listener);

  return () => {
    darkThemeListeners.delete(listener);
    if (darkThemeListeners.size === 0 && sharedThemeObserver) {
      sharedThemeObserver.disconnect();
      sharedThemeObserver = null;
    }
  };
}

const THEME_SENSITIVE_RICH_KINDS = new Set<RichCodeRendererKind>(['vega-lite', 'molecule-3d']);

/**
 * 所有模型驱动的块级可视化在用户主动点击“运行”后才懒加载：无外链、无脚本执行。
 */
export function RichCodeRenderer({ kind, source }: RichCodeRendererProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const themeSensitive = THEME_SENSITIVE_RICH_KINDS.has(kind);
  const [isDark, setIsDark] = useState<boolean>(readIsDarkTheme);
  const isVisibleRef = useRef<boolean>(true);
  const appliedDarkRef = useRef<boolean>(isDark);
  appliedDarkRef.current = isDark;

  useEffect(() => {
    if (!themeSensitive) return;
    isVisibleRef.current = true;

    const syncThemeIfVisible = () => {
      if (!isVisibleRef.current) return;
      const nextIsDark = readIsDarkTheme();
      if (nextIsDark !== appliedDarkRef.current) {
        setIsDark(nextIsDark);
      }
    };

    const unsubscribeTheme = subscribeDocumentDarkMode(() => {
      syncThemeIfVisible();
    });

    const container = containerRef.current;
    let observer: IntersectionObserver | null = null;
    if (container && typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(
        (entries) => {
          const latest = entries[entries.length - 1];
          if (!latest) return;
          isVisibleRef.current = latest.isIntersecting;
          if (latest.isIntersecting) {
            syncThemeIfVisible();
          }
        },
        { rootMargin: '100px 0px' },
      );
      observer.observe(container);
    }

    return () => {
      unsubscribeTheme();
      observer?.disconnect();
    };
  }, [themeSensitive]);

  const effectiveIsDark = themeSensitive ? isDark : false;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;
    host.replaceChildren();
    setError(null);

    const render = async () => {
      try {
        if (kind === 'vega-lite') {
          const spec = JSON.parse(source);
          rejectRemoteValue(spec);
          const [embedModule, { expressionInterpreter }] = await Promise.all([
            import('vega-embed'),
            import('vega-interpreter'),
          ]);
          if (disposed) return;
          const embed: any = (embedModule as any).default ?? embedModule;
          // Release builds enforce CSP `script-src 'self'` (no 'unsafe-eval'). Vega's default
          // expression codegen uses `new Function`, so use the CSP-safe AST interpreter instead.
          const result = await embed(host, spec, {
            actions: false,
            renderer: 'svg',
            defaultStyle: false,
            ...(effectiveIsDark ? { theme: 'dark' } : {}),
            ast: true,
            expr: expressionInterpreter,
          });
          cleanup = () => result.finalize?.();
        } else if (kind === 'dot') {
          if (/\b(?:image|href|URL)\s*=/i.test(source)) throw new Error(richText('dotExternalResource', 'DOT 图不允许引用外部资源。'));
          const { instance } = await import('@viz-js/viz');
          const viz = await instance();
          if (disposed) return;
          host.replaceChildren(viz.renderSVGElement(source));
        } else if (kind === 'abc') {
          // Direct SVG engraver entrypoint skips abcjs's MIDI/WebAudio synth (~252 KiB raw) & editor.
          const abcModule: any = await import('abcjs/src/api/abc_tunebook_svg.js');
          if (disposed) return;
          const renderAbc = abcModule.default ?? abcModule;
          renderAbc(host, source, { responsive: 'resize', add_classes: false });
          // abcjs natively uses fill="currentColor" and stroke="currentColor" on <svg>.
          // Explicitly bind foreground token color and disable dark-mode CSS filter inversion
          // so light-on-dark currentColor glyphs are not inverted back to dark-on-dark.
          host.querySelectorAll('svg').forEach((svgEl) => {
            svgEl.setAttribute('fill', 'currentColor');
            svgEl.setAttribute('stroke', 'currentColor');
            svgEl.style.color = 'hsl(var(--foreground))';
            svgEl.style.filter = 'none';
          });
        } else if (kind === 'wavedrom') {
          const waveJson = JSON.parse(source);
          const waveModule: any = await import('wavedrom');
          if (disposed) return;
          const wave = waveModule.default ?? waveModule;
          wave.renderWaveElement(0, waveJson, host, wave.waveSkin);
        } else if (kind === 'molecule-2d') {
          const firstRecord = source.split(/^\s*\$\$\$\$\s*$/m)[0];
          const ocl: any = await import('openchemlib');
          if (disposed) return;
          const molecule = ocl.Molecule.fromMolfile(firstRecord);
          host.innerHTML = sanitizeSvg(molecule.toSVG(460, 280));
        } else if (kind === 'molecule-3d') {
          const module: any = await import('3dmol/build/3Dmol-min.js');
          if (disposed) return;
          const mol3d = module.default ?? module;
          const viewer = mol3d.createViewer(host, { backgroundColor: effectiveIsDark ? '#1c1f26' : 'white' });
          viewer.addModel(source, 'pdb');
          viewer.setStyle({}, { stick: {}, cartoon: { opacity: 0.82 } });
          viewer.zoomTo();
          viewer.render();
          cleanup = () => viewer.clear?.();
        } else {
          host.innerHTML = sanitizeSvg(geoJsonSvg(source));
        }
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : richText('renderFailed', '渲染失败。'));
      }
    };
    void render();
    return () => { disposed = true; cleanup?.(); };
  }, [kind, source, effectiveIsDark]);

  const abcClassName = kind === 'abc'
    ? ' text-foreground [&_svg]:text-foreground [&_svg]:![filter:none] [&_path:not([fill="none"])]:fill-current [&_text]:fill-current'
    : '';

  return (
    <div ref={containerRef} className={`rich-code-renderer rich-code-renderer--${kind}${abcClassName}`} data-no-screen-swipe>
      {error ? <div className="rich-code-renderer-error">{error}</div> : <div ref={hostRef} className="rich-code-renderer-host" />}
    </div>
  );
}
