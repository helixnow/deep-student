// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { build, type Plugin } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';

// Production bundles (not the dev server) run Vite's dynamic-import analysis and
// `__vitePreload` rewriting, which is where the shortcut initialization broke.
// Build window.ts the way `vite build` does, with Tauri modules stubbed, and run the output.
const ROOT = path.resolve(__dirname, '../../..');
const STUBS: Record<string, string> = {
  '@tauri-apps/api/core': 'export const invoke = (...a) => globalThis.__qa.invoke(...a);',
  '@tauri-apps/api/event': 'export const emitTo = async () => {}; export const listen = async (name, fn) => { globalThis.__qa[name] = fn; return () => {}; };',
  '@tauri-apps/api/window': 'export const getCurrentWindow = () => ({});',
  '@tauri-apps/plugin-global-shortcut': [
    'export const register = (...a) => globalThis.__qa.register(...a);',
    'export const unregister = async () => {};',
    'export const isRegistered = async () => false;',
  ].join('\n'),
  '@/utils/platform': 'export const isMobilePlatform = () => false;',
};

function stubs(): Plugin {
  return {
    name: 'qa-stubs',
    enforce: 'pre',
    resolveId: (id) => (id in STUBS ? `\0stub:${id}` : null),
    load: (id) => (id.startsWith('\0stub:') ? STUBS[id.slice('\0stub:'.length)] : null),
  };
}

// Runs the bundle in a plain Node process so it executes exactly as built.
const RUNNER = `
const calls = { invoke: [], register: [], navigation: [] };
globalThis.__qa = {
  invoke: async (cmd, args) => { calls.invoke.push([cmd, args]); return cmd === 'get_setting' ? 'true' : null; },
  register: async (shortcut) => { calls.register.push(shortcut); },
};
globalThis.window = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: {} });
for (const type of ['NAVIGATE_TO_VIEW', 'navigate-to-session']) {
  window.addEventListener(type, event => calls.navigation.push([type, event.detail]));
}
const mod = await import('./window.mjs');
const dispose = await mod.initializeQuickAssistantGlobalShortcut();
dispose();
const unlisten = await mod.initializeQuickAssistantMainBridge();
globalThis.__qa['quick-assistant://open-target']({
  payload: { kind: 'session', id: 'sess_1', target: { messageId: 'msg_2', query: '光合作用' } },
});
unlisten();
process.stdout.write(JSON.stringify(calls));
`;
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-window-build-'));
afterAll(() => fs.rmSync(outDir, { recursive: true, force: true }));

describe('RF-W09-quick-assistant-build-import: quick assistant shortcut init survives the production build', () => {
  it('registers the shortcut and routes a session target without loading chat plugins', async () => {
    await build({
      root: ROOT,
      configFile: false,
      envDir: false,
      // Resolve the real shared navigation bridge, keeping the chat feature out of this entry.
      resolve: { alias: { '@/shared': path.join(ROOT, 'src/shared') } },
      logLevel: 'silent',
      plugins: [stubs()],
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        target: 'esnext',
        rollupOptions: {
          input: path.join(ROOT, 'src/quick-assistant/window.ts'),
          preserveEntrySignatures: 'strict',
          output: { entryFileNames: 'window.mjs', chunkFileNames: '[name]-[hash].mjs' },
        },
      },
    });

    fs.writeFileSync(path.join(outDir, 'run.mjs'), RUNNER);
    const calls = JSON.parse(execFileSync(process.execPath, [path.join(outDir, 'run.mjs')], { encoding: 'utf8' })) as {
      invoke: [string, unknown][];
      register: string[];
      navigation: [string, unknown][];
    };
    expect(calls.navigation).toEqual([
      ['NAVIGATE_TO_VIEW', { view: 'chat-v2' }],
      ['navigate-to-session', { sessionId: 'sess_1', target: { messageId: 'msg_2', query: '光合作用' } }],
    ]);
    expect(calls.invoke.map(([cmd]) => cmd)).toContain('get_setting');
    expect(calls.register).toEqual(['CommandOrControl+Shift+Space']);
    expect(calls.invoke).toContainEqual(['quick_assistant_apply_enabled', { enabled: true }]);
  }, 60_000);
});
