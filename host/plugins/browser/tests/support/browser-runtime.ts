import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SettingsStore } from '../../../../platform/settings/api.ts';
import type {
  AgentNavigationPolicy, BrowserSurfaceCreateOptions, BrowserSurfaceHost, SurfaceEventCallbacks,
} from '../../api.ts';
import { BrowserRuntimeService } from '../../src/browser-service.ts';
import type { JsonValue } from '../../src/command-result.ts';
import type { BrowserDatabase } from '../../src/database.ts';
import type { IpAddress } from '../../src/policy.ts';
import { loadF3Flags } from './f3-feature-flags.ts';

export const WORKBENCH_BROWSER_ENABLED = 'desktop.workbenchBrowserEnabled';

export class MemorySettings {
  private readonly values = new Map<string, string>();

  get(key: string): string | null { return this.values.get(key) ?? null; }
  save(key: string, value: string): void { this.values.set(key, value); }
  delete(key: string): boolean { return this.values.delete(key); }
  listByPrefix(prefix: string): { key: string; value: string; updatedAt: string }[] {
    return [...this.values.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value, updatedAt: '2026-11-03T00:00:00.000+00:00' }));
  }
  deleteByPrefix(prefix: string): number {
    let count = 0;
    for (const key of [...this.values.keys()]) {
      if (key.startsWith(prefix)) { this.values.delete(key); count += 1; }
    }
    return count;
  }
  async saveSecret(key: string, value: string): Promise<void> { this.save(key, value); }
  async getSecret(key: string): Promise<string | null> { return this.get(key); }
  async deleteSecret(key: string): Promise<boolean> { return this.delete(key); }
}

export class FakeSurface implements BrowserSurfaceHost {
  present = false;
  created: BrowserSurfaceCreateOptions | null = null;
  navigations: string[] = [];
  bounds: { x: number; y: number; width: number; height: number }[] = [];
  occlusions: { x: number; y: number; width: number; height: number }[][] = [];
  visibility: { visible: boolean; focus: boolean }[] = [];
  focusCount = 0;
  releaseCount = 0;
  callbacks: SurfaceEventCallbacks | null = null;
  policies: AgentNavigationPolicy[] = [];
  resolutions: string[] = [];
  resolveAnswer: IpAddress[] | string | null = null;

  hostMode(): string { return 'embedded'; }
  async setAgentNavigationPolicy(policy: AgentNavigationPolicy): Promise<void> { this.policies.push({ ...policy }); }
  hasContentWindow(): boolean { return this.present; }

  async createContentWindow(options: BrowserSurfaceCreateOptions): Promise<void> {
    this.created = options;
    this.present = true;
  }
  async destroyContentWindow(): Promise<boolean> { this.present = false; return true; }
  async navigate(url: string): Promise<void> { this.navigations.push(url); }
  async goBack(): Promise<void> { this.navigations.push('back'); }
  async goForward(): Promise<void> { this.navigations.push('forward'); }
  async reload(): Promise<void> { this.navigations.push('reload'); }
  async focusContentWindow(): Promise<void> { this.focusCount += 1; }
  async releaseContentFocus(): Promise<void> { this.releaseCount += 1; }
  async mainViewportSize(): Promise<{ width: number; height: number }> {
    return { width: 2_000, height: 1_000 };
  }
  async setContentBounds(bounds: { x: number; y: number; width: number; height: number }): Promise<void> {
    this.bounds.push(bounds);
  }
  async setContentOcclusions(
    occlusions: readonly { x: number; y: number; width: number; height: number }[],
  ): Promise<void> {
    this.occlusions.push([...occlusions]);
  }
  async setContentVisibility(visible: boolean, focus: boolean): Promise<void> {
    this.visibility.push({ visible, focus });
  }
  async snapshot(): Promise<JsonValue> { return { text: 'snapshot text' }; }
  async click(ref: string): Promise<JsonValue> { return { ok: true, ref }; }
  async typeText(ref: string, text: string): Promise<JsonValue> { return { ok: true, ref, text }; }
  async setInputFiles(ref: string, files: JsonValue): Promise<JsonValue> {
    return { ok: true, ref, files };
  }
  async scroll(options: { direction: string | null; amount: number | null; ref: string | null }): Promise<JsonValue> {
    return { ok: true, ...options };
  }
  subscribe(callbacks: SurfaceEventCallbacks): () => void {
    this.callbacks = callbacks;
    return () => { this.callbacks = null; };
  }
}

function fakeDatabase(activeDir = join(tmpdir(), 'browser-service-test')): BrowserDatabase {
  return {
    ensureOpen(): void {},
    isOpen(): boolean { return false; },
    activeDir(): string { return activeDir; },
    dbPath(): string { return join(activeDir, 'browser.db'); },
    getConn(): never { throw new Error('unused test database'); },
    tryGetConn(): never { throw new Error('unused test database'); },
    getSchemaVersion(): number { return 0; },
    close(): void {},
    dispose(): void {},
  } as unknown as BrowserDatabase;
}

interface Harness {
  service: BrowserRuntimeService;
  surface: FakeSurface;
  settings: MemorySettings;
  events: { event: string; payload: unknown }[];
}

export function harness(options: {
  db?: BrowserDatabase;
  withoutSurface?: boolean;
  debug?: boolean; artifactRoot?: (chatSessionId: string) => Promise<string>; activeDir?: string; shellResolver?: boolean;
} = {}): Harness {
  const settings = new MemorySettings();
  settings.save(WORKBENCH_BROWSER_ENABLED, 'true');
  const surface = new FakeSurface();
  if (options.shellResolver === true) {
    Object.assign(surface, {
      resolveAgentHost: async (host: string, port: number): Promise<IpAddress[] | string> => {
        surface.resolutions.push(`${host}:${port}`);
        return surface.resolveAnswer ?? 'DNS resolution failed: no answer configured';
      },
    });
  }
  const events: { event: string; payload: unknown }[] = [];
  const service = new BrowserRuntimeService({
    db: options.db ?? fakeDatabase(options.activeDir),
    settings: settings as unknown as SettingsStore,
    surface: options.withoutSurface ? null : surface,
    platform: 'darwin',
    featureFlags: {
      isEnabled: name => loadF3Flags(settings, options.debug ?? true).isFeatureEnabled(name),
    },
    emit: (event, payload) => { events.push({ event, payload }); },
    artifactRoot: options.artifactRoot ?? null,
    now: () => new Date('2026-11-03T00:00:00.000Z'),
  });
  return { service, surface, settings, events };
}
