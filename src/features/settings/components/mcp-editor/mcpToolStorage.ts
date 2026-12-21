import { invoke } from '@tauri-apps/api/core';
import { BUILTIN_SERVER_ID } from '@/mcp/searchEngineAvailability';
import { isTauriRuntime } from '@/utils/shared';
import type { McpToolConfig, UseMcpEditorSectionDeps } from '../hookDepsTypes';
import { preferencesKey, readBrowserPreferences } from '../browserPreferences';
import { normalizeMcpToolList } from '../mcpUtils';

type Context = Pick<UseMcpEditorSectionDeps, 'config' | 'setConfig' | 't'>;
type Change = { original?: McpToolConfig; updated: McpToolConfig } |
  { original: McpToolConfig; updated?: never };

const listKey = 'mcp.tools.list';

// Browser-only display cache. Never copy auth, headers, arguments, environment
// values, or the extensible server JSON into ordinary preferences.
function publicUrl(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.username || url.password || url.search || url.hash ? undefined : value;
  } catch {
    return undefined;
  }
}

export function settingsToolList(tools: McpToolConfig[]) {
  if (isTauriRuntime) return tools;
  return tools.map(({ id, name, enabled, transportType, url, endpoint, fetch, env }) => ({
    id, name, enabled, transportType,
    url: publicUrl(url), endpoint: publicUrl(endpoint),
    fetch: fetch && publicUrl(fetch.url) ? { type: fetch.type, url: fetch.url } : undefined,
    env: env && !Object.keys(env).length ? {} : undefined,
  }));
}

// The editor and the runtime share the full browser list. Before its first
// save, an older browser profile may have only the combined configuration.
export function browserToolList(): McpToolConfig[] | undefined {
  if (isTauriRuntime) return;
  try {
    const raw = localStorage.getItem(listKey);
    if (raw != null) return normalizeMcpToolList(JSON.parse(raw));
  } catch {
    // A display fallback is never used as the write baseline.
  }
}

function saveBrowserTools(previous: string | null, value: string, prefs: Record<string, unknown>, tools: McpToolConfig[]) {
  const { mcpServers: _legacy, ...other } = prefs;
  const combined = JSON.stringify({ ...other, mcpTools: settingsToolList(tools) });
  localStorage.setItem(listKey, value);
  try {
    localStorage.setItem(preferencesKey, combined);
  } catch (error) {
    if (previous == null) localStorage.removeItem(listKey);
    else localStorage.setItem(listKey, previous);
    throw error;
  }
}

// Both settings views write whole lists. Serialize the read + check + write
// across same-origin windows, or within this renderer on older WebViews.
let pending = Promise.resolve();
export function saveMcpToolChange(ctx: Context, change: Change): Promise<void> {
  const commit = () => commitChange(ctx, change);
  if (navigator.locks) return navigator.locks.request(isTauriRuntime ? listKey : preferencesKey, commit);
  const run = pending.then(commit);
  pending = run.catch(() => {});
  return run;
}

async function commitChange({ t, config, setConfig }: Context, { original, updated }: Change) {
  const prefs = isTauriRuntime ? undefined : readBrowserPreferences(t);
  // getSetting falls back to localStorage on IPC errors. A mutation must
  // never replace the secure list with that fallback or with a stale UI copy.
  let raw: string | null;
  let stored: unknown;
  try {
    raw = isTauriRuntime
      ? await invoke<string | null>('get_setting', { key: listKey })
      : localStorage.getItem(listKey);
    stored = raw == null ? normalizeMcpToolList(prefs?.mcpTools ?? prefs?.mcpServers) : JSON.parse(raw);
  } catch {
    throw new Error(t('settings:mcp_errors.local_config_invalid'));
  }
  if (!Array.isArray(stored) || stored.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error(t('settings:mcp_errors.local_config_invalid'));
  }
  const latest: McpToolConfig[] = normalizeMcpToolList(stored);
  if (new Set(latest.map(row => row.id)).size !== latest.length) {
    throw new Error(t('settings:mcp_errors.duplicate_id'));
  }
  const publish = (tools: McpToolConfig[]) => {
    const mcpTools = settingsToolList(tools);
    setConfig(prev => {
      // A queued operation may have observed an earlier commit from this
      // window. Never replace a newer event that arrived after that read.
      if (prev.mcpTools !== config.mcpTools &&
          JSON.stringify(prev.mcpTools) !== JSON.stringify(settingsToolList(latest))) return prev;
      return { ...prev, mcpTools };
    });
  };
  const index = original ? latest.findIndex(row => row.id === original.id) : -1;
  if (original && (index < 0 || JSON.stringify(latest[index]) !== JSON.stringify(original))) {
    publish(latest);
    throw new Error(t(index < 0 ? 'settings:mcp_descriptions.server_not_found' : 'settings:mcp_errors.server_changed'));
  }
  if (updated && (updated.id === BUILTIN_SERVER_ID || latest.some((row, i) => i !== index && row.id === updated.id))) {
    publish(latest);
    throw new Error(t('settings:mcp_errors.duplicate_id'));
  }

  // Splice the original stored rows, not a normalized copy of every sibling.
  if (!updated) stored.splice(index, 1);
  else if (index < 0) stored.push(updated);
  else stored[index] = updated;
  const value = JSON.stringify(stored);
  const next = normalizeMcpToolList(stored);
  if (prefs) {
    saveBrowserTools(raw, value, prefs, next);
  } else {
    // Do not log or display a native exception containing part of a server
    // configuration. The public IPC returns true only after saveSecret.
    try {
      await invoke('save_setting', { key: listKey, value });
    } catch {
      throw new Error(t('common:messages.error.save_failed_retry'));
    }
  }
  publish(next);
}
