/**
 * Persistent & ephemeral Electron browser session lifecycle, Chromium permission hardening,
 * and unified native Chrome User-Agent configuration.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { session as electronSession, type Session, type WebContents } from 'electron';
import type { AgentNavigationGuard } from '../browser-agent-guard.ts';
import type { ShellPlatform } from '../tauri-config.ts';
import { messageOf } from './bridge-protocol.ts';
import { buildNativeChromeUserAgent, isBrowserPermissionAllowed } from './browser-policy.ts';
import type { BrowserDownloadController } from './download-controller.ts';

export interface BrowserSessionManagerDeps {
  platform: ShellPlatform;
  agentGuard: AgentNavigationGuard;
  downloads: BrowserDownloadController;
  log(message: string): void;
}

export class BrowserSessionManager {
  private readonly deps: BrowserSessionManagerDeps;
  private readonly managedSessions = new WeakSet<Session>();
  private readonly permissionSessions = new WeakSet<Session>();
  private activeEphemeralPartition: string | null = null;
  private activeEphemeralSession: Session | null = null;

  constructor(deps: BrowserSessionManagerDeps) {
    this.deps = deps;
  }

  isManagedSession(browserSession: Session): boolean {
    return this.managedSessions.has(browserSession);
  }

  beginWindowSession(options: { ephemeral?: boolean; profileDir: string }): void {
    if (options.ephemeral === true) {
      this.activeEphemeralPartition = `dstu-browser-ephemeral-${randomUUID()}`;
      this.activeEphemeralSession = null;
      return;
    }
    this.activeEphemeralPartition = null;
    this.activeEphemeralSession = null;
    try {
      mkdirSync(options.profileDir, { recursive: true });
    } catch (error) {
      throw new Error(`failed to create browser profile dir ${options.profileDir}: ${messageOf(error)}`);
    }
  }

  prepareSession(profileDir: string, contextLabel: string, ephemeral = false): Session {
    try {
      let browserSession: Session;
      if (ephemeral) {
        const partition = this.activeEphemeralPartition ?? `dstu-browser-ephemeral-${randomUUID()}`;
        this.activeEphemeralPartition = partition;
        // Partition names without a `persist:` prefix create an isolated in-memory Electron session.
        browserSession = electronSession.fromPartition(partition);
        this.activeEphemeralSession = browserSession;
      } else {
        browserSession = electronSession.fromPath(profileDir);
      }
      this.managedSessions.add(browserSession);
      this.deps.agentGuard.installSession(browserSession);
      this.installPermissionGuard(browserSession);
      this.deps.downloads.installOnSession(browserSession);
      return browserSession;
    } catch (error) {
      throw new Error(`failed to create ${contextLabel}: ${messageOf(error)}`);
    }
  }

  applyNativeChromeUserAgent(contents: WebContents): void {
    if (contents.isDestroyed()) return;
    const rawUa = typeof contents.getUserAgent === 'function' ? contents.getUserAgent() : '';
    const nativeUa = buildNativeChromeUserAgent(this.deps.platform, process.versions?.chrome, rawUa);
    contents.setUserAgent(nativeUa);
  }

  clearEphemeralSession(): void {
    const ephemeralSession = this.activeEphemeralSession;
    this.activeEphemeralPartition = null;
    this.activeEphemeralSession = null;
    if (ephemeralSession !== null) {
      void ephemeralSession.clearStorageData?.().catch((error: unknown) => {
        this.deps.log(`[browser] failed to clear ephemeral browser session storage: ${messageOf(error)}`);
      });
    }
  }

  private installPermissionGuard(browserSession: Session): void {
    if (this.permissionSessions.has(browserSession)) return;
    this.permissionSessions.add(browserSession);
    browserSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
      const allowed = isBrowserPermissionAllowed(permission, this.deps.agentGuard.enabled);
      if (!allowed) {
        this.deps.log(
          `[browser] denied permission request ${permission} (agent=${String(this.deps.agentGuard.enabled)}) from ${details.requestingUrl ?? ''}`,
        );
      }
      callback(allowed);
    });
    browserSession.setPermissionCheckHandler((_contents, permission) =>
      isBrowserPermissionAllowed(permission, this.deps.agentGuard.enabled),
    );
  }
}
