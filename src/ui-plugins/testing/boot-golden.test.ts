// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { observeBoot, type BootCase } from './boot-entry-harness';
import { UiKernel, BUILTIN_SLOTS } from '../../ui-kernel/kernel';
import { installOfficialUiPlugins } from '../official/install';
import { memoryRegistryAdapters } from './registries';

export const bootCases: Record<string, BootCase> = {
  normal: { entry: 'main' },
  production: { entry: 'main', production: true, tauri: true },
  'mobile-strict': { entry: 'main', width: 390, strict: true, nativeMobile: true },
  recovery: { entry: 'main', scenario: 'recovery', tauri: true },
  blocked: { entry: 'main', scenario: 'blocked', tauri: true },
  'preflight-desktop-error': { entry: 'main', scenario: 'preflight-error', tauri: true },
  'preflight-web-error': { entry: 'main', scenario: 'preflight-error' },
  'debug-conflict': { entry: 'main', scenario: 'debug:startup-conflict' },
  'debug-preflight': { entry: 'main', scenario: 'debug:startup-preflight-failure' },
  'debug-migration': { entry: 'main', scenario: 'debug:core-migration-failure' },
  pomodoro: { entry: 'main', search: '?window=pomodoro-mini' },
  assistant: { entry: 'main', search: '?window=quick-assistant' },
};

function registeredChatApps(kernel: UiKernel) {
  return ['chat', 'chat-session'].filter((id) => kernel.registries.workbenchApps.get(id)?.typeId === id);
}

describe('actual boot entry behavior before/after UI kernel wiring', () => {
  for (const [name, input] of Object.entries(bootCases)) {
    it(name, async ({ onTestFinished }) => {
      if (input.nativeMobile) {
        vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
        onTestFinished(() => { vi.unstubAllGlobals(); });
      }
      const kernels: UiKernel[] = [];
      const providers: UiKernel[] = [];
      const file = path.resolve(`src/ui-plugins/testing/__golden__/boot/${name}.json`);
      let chatAppsAtRender: string[] | undefined;
      const actual = await observeBoot(input, (kernel) => {
        kernels.push(kernel);
        onTestFinished(async () => {
          await kernel.dispose();
          expect(registeredChatApps(kernel)).toEqual([]);
        });
      }, (kernel) => {
        providers.push(kernel);
        chatAppsAtRender = registeredChatApps(kernel);
      });
      // Only the full application provides the lazy image viewer. Preserve both
      // children and their order, and keep the viewer module out of the boot trace.
      const expected = JSON.parse(fs.readFileSync(file, 'utf8'), (_key, node) => {
        if (node?.type === 'DialogControlProvider' && node.children[0]?.type === 'App') {
          node.children = [{ type: 'ImagePreviewProvider', children: node.children }];
        }
        return node;
      });
      const appIndex = expected.trace.findIndex(([kind, id]: unknown[]) => kind === 'import' && id === './App');
      expect(appIndex).toBeGreaterThanOrEqual(0);
      expected.trace.splice(appIndex + 1, 0, ['import', './dstu/editors/imagePreviewContext', false]);
      // Startup recovery now imports getErrorMessage before platform initialization.
      // Keep the legacy recorder's frozen traces intact and compare every boot step.
      const platformIndex = expected.trace.findIndex(([kind, id]: unknown[]) => kind === 'import' && id === './utils/platform');
      expect(platformIndex).toBeGreaterThanOrEqual(0);
      expected.trace.splice(platformIndex, 0, ['import', './utils/errorUtils', false]);
      expect(actual).toEqual(expected);
      const expectedKernel = !['recovery', 'blocked', 'preflight-desktop-error', 'debug-conflict', 'debug-preflight', 'debug-migration', 'pomodoro', 'assistant'].includes(name);
      expect(kernels).toHaveLength(expectedKernel ? 1 : 0);
      expect(providers).toEqual(kernels);
      if (expectedKernel) {
        if (input.nativeMobile) expect(kernels[0].platform.kind).toBe('mobile');
        const desktop = kernels[0].platform.kind === 'desktop' && import.meta.env.VITE_DS_PLATFORM !== 'mobile';
        expect(kernels[0].errors.list('dstu.ui.workbench')).toEqual([]);
        expect(chatAppsAtRender).toEqual(desktop ? ['chat', 'chat-session'] : []);
        const reference = new UiKernel(memoryRegistryAdapters());
        onTestFinished(() => reference.dispose());
        await installOfficialUiPlugins(reference);
        expect(kernels[0].list()).toEqual(reference.list());
        for (const { name } of BUILTIN_SLOTS) {
          const metadata = (kernel: UiKernel) => kernel.slots.list(name).map(({ id, key, order, owner, origin }) => ({ id, key, order, owner, origin }));
          expect(metadata(kernels[0])).toEqual(metadata(reference));
          expect(metadata(kernels[0]).every((entry) => entry.origin === 'builtin')).toBe(true);
        }
      }
    });
  }
});
