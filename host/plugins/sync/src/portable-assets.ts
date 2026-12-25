import { sanitizeAssetKey } from './asset-filenames.ts';

export interface PortableAssetOptions {
  includeSkills?: boolean;
  includePlugins?: boolean;
  mobile?: boolean;
  /** Shared by the upload, deletion and optional download legs of one pass. */
  deferredPluginManifests?: Set<string>;
}

/** An upload-only pass has no download leg to report skipped packages. */
export function deferredPluginWarning({ deferredPluginManifests }: PortableAssetOptions): string | null {
  if (!deferredPluginManifests?.size) return null;
  return `未能验证插件清单，相关文件已暂缓同步（${[...deferredPluginManifests].join('、')}）`;
}

export const ASSET_LEGACY_PREFIX = 'data_governance/assets';

export function pluginPrefix(key: string): string {
  return /^app_data\/plugins\/[^/]+\//u.exec(key)?.[0] ?? '';
}

/** A legacy object is stored under its own logical path. Never let a
 * portable entry borrow a different file's path, even on manifest prefetch. */
export function assetReferenceMatches(key: string, object: string | null | undefined): boolean {
  if (!object) return true;
  if (object.split('/').includes('.')) return false;
  if (!object.startsWith(`${ASSET_LEGACY_PREFIX}/`)) return true;
  const target = sanitizeAssetKey(object.slice(ASSET_LEGACY_PREFIX.length + 1));
  return target !== null && target === sanitizeAssetKey(key);
}

/** Some backends collapse empty and dot segments. Only normalize for GC, never for reads. */
export function assetObjectIdentity(object: string): string {
  return object.split('/').filter(part => part !== '' && part !== '.').join('/');
}

// The current plugin namespace is publisher.name. Everything in that directory
// belongs to the plugin, even files named manifest.json or index.js. Only the
// old, flat manifest layout is eligible for ordinary file synchronization.
function legacyPackage(name: string, options: PortableAssetOptions): boolean {
  return /^[a-z][a-z0-9_-]*$/u.test(name) && name !== 'releases'
    && !options.deferredPluginManifests?.has('app_data/plugins/' + name + '/manifest.json');
}

/** Prune private trees before reading their contents, encoding names or hashing files. */
export function isPortableAssetDirectory(top: string, parts: readonly string[], options: PortableAssetOptions): boolean {
  if (top === 'skills') return options.includeSkills !== false;
  // Workshop source can contain user settings, and is unusable without the local card.
  if (top === 'dstu-workshop') return false;
  if (top !== 'plugins') return true;
  return options.includePlugins !== false && (!parts.length || (parts.length === 1 && legacyPackage(parts[0]!, options)));
}

export function isPortableAssetEnabled(key: string, options: PortableAssetOptions = {}): boolean {
  if (key.startsWith('app_data/skills/')) return options.includeSkills !== false;
  if (key.startsWith('app_data/dstu-workshop/')) return false;
  if (!key.startsWith('app_data/plugins/')) return true;
  const parts = key.split('/');
  if (parts.length !== 4 || options.includePlugins === false || !legacyPackage(parts[2]!, options)) return false;
  const file = parts[3]!;
  return file === 'manifest.json' || /^[\w-]+(?:\.[\w-]+)*\.(?:[cm]?js|css|md|txt)$/u.test(file);
}

export function legacyPluginManifest(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch { return null; }
}

export function supportsMobilePlugin(manifest: Record<string, unknown>): boolean {
  return manifest.native !== true && manifest.desktopOnly !== true
    && Array.isArray(manifest.platforms) && manifest.platforms.includes('mobile');
}
