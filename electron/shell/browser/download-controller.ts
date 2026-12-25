/**
 * Electron browser session download policy enforcement, quarantine staging,
 * executable-extension blocking, streaming size-cap aborts, and active-download cancellation.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { DownloadItem, Session, WebContents } from 'electron';
import { messageOf } from './bridge-protocol.ts';
import { isBlockedExecutableFilename, sanitizeDownloadFilename } from './browser-policy.ts';
import {
  DOWNLOAD_FINISHED_EVENT,
  DOWNLOAD_STARTED_EVENT,
  type BrowserDownloadPolicy,
} from './protocol-types.ts';

export const MAX_ELECTRON_DOWNLOAD_BYTES = 64 * 1024 * 1024;

interface TrackedDownload {
  item: DownloadItem;
  url: string;
  filename: string;
  targetPath: string | null;
  cleanupQuarantine: () => void;
}

export interface BrowserDownloadControllerDeps {
  hasActiveTabs(): boolean;
  ownsWebContents(contents: WebContents): boolean;
  eventWindowLabel(): string;
  emitNativeEvent?: (windowLabel: string, event: string, payload: Record<string, unknown>) => void;
  log(message: string): void;
}

export class BrowserDownloadController {
  private readonly deps: BrowserDownloadControllerDeps;
  private readonly activeDownloads = new Set<TrackedDownload>();
  private readonly installedSessions = new WeakSet<Session>();
  private policy: BrowserDownloadPolicy = { agentOwned: false, artifactDir: null };
  private downloadSequence = 0;

  constructor(deps: BrowserDownloadControllerDeps) {
    this.deps = deps;
  }

  setPolicy(policy: BrowserDownloadPolicy): void {
    this.policy = {
      agentOwned: policy.agentOwned === true,
      artifactDir:
        typeof policy.artifactDir === 'string' && policy.artifactDir.trim() !== ''
          ? policy.artifactDir
          : null,
    };
  }

  cancel(options: { url?: string | null; filename?: string | null; savePath?: string | null }): boolean {
    let cancelledAny = false;
    for (const active of [...this.activeDownloads]) {
      const matchesSavePath =
        options.savePath != null && options.savePath !== '' && active.targetPath === options.savePath;
      const matchesUrl = options.url != null && options.url !== '' && active.url === options.url;
      const matchesFilename =
        options.filename != null && options.filename !== '' && active.filename === options.filename;
      if (matchesSavePath || matchesUrl || (options.url == null && matchesFilename)) {
        this.activeDownloads.delete(active);
        try {
          active.item.cancel();
        } catch (cancelErr) {
          this.deps.log(`[browser] cancelDownload item.cancel failed: ${messageOf(cancelErr)}`);
        }
        active.cleanupQuarantine();
        cancelledAny = true;
      }
    }
    return cancelledAny;
  }

  allocateAgentDownloadPath(downloadsDir: string, rawFilename: string, url: string): string {
    const safeName = sanitizeDownloadFilename(rawFilename);
    const resolvedDir = resolve(downloadsDir);
    const dirPrefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      this.downloadSequence += 1;
      const hash8 = createHash('sha256')
        .update(`${this.downloadSequence}\0${url}\0${safeName}`)
        .digest('hex')
        .slice(0, 8);
      const candidate = join(resolvedDir, `${hash8}-${safeName}`);
      const resolvedCandidate = resolve(candidate);
      if (!resolvedCandidate.startsWith(dirPrefix)) {
        throw new Error('resolved download target escaped artifactDir');
      }
      if (!existsSync(resolvedCandidate)) {
        return resolvedCandidate;
      }
    }
    throw new Error('unable to allocate unique download path');
  }

  installOnSession(browserSession: Session): void {
    if (this.installedSessions.has(browserSession)) return;
    this.installedSessions.add(browserSession);
    browserSession.on('will-download', (_event, item, webContents) => {
      this.handleWillDownload(item, webContents);
    });
  }

  private handleWillDownload(item: DownloadItem, webContents: WebContents): void {
    if (!this.deps.hasActiveTabs()) {
      this.deps.log('[browser] blocked download while no browser tabs are active');
      item.cancel();
      return;
    }
    if (!this.deps.ownsWebContents(webContents)) return;

    const url = item.getURL();
    const filename = item.getFilename();
    const mimeType = item.getMimeType();
    const totalBytes = item.getTotalBytes();
    const windowLabel = this.deps.eventWindowLabel();

    if (isBlockedExecutableFilename(filename)) {
      this.deps.log(`[browser] blocked executable download before disk write: ${filename} (${url})`);
      item.cancel();
      this.deps.emitNativeEvent?.(windowLabel, DOWNLOAD_FINISHED_EVENT, {
        url,
        filename,
        path: null,
        savePath: null,
        state: 'blocked_executable',
        success: false,
        receivedBytes: 0,
      });
      return;
    }

    if (totalBytes > MAX_ELECTRON_DOWNLOAD_BYTES) {
      this.deps.log(
        `[browser] blocked oversized download before disk write (${totalBytes} bytes): ${filename} (${url})`,
      );
      item.cancel();
      this.deps.emitNativeEvent?.(windowLabel, DOWNLOAD_FINISHED_EVENT, {
        url,
        filename,
        path: null,
        savePath: null,
        state: 'size_exceeded',
        success: false,
        receivedBytes: 0,
      });
      return;
    }

    let targetPath: string | null = null;
    if (this.policy.agentOwned && this.policy.artifactDir !== null) {
      try {
        const downloadsDir = join(this.policy.artifactDir, 'browser-downloads');
        mkdirSync(downloadsDir, { recursive: true });
        targetPath = this.allocateAgentDownloadPath(downloadsDir, filename, url);
        item.setSavePath(targetPath);
      } catch (error) {
        this.deps.log(`[browser] failed to stage agent download inside artifactDir: ${messageOf(error)}`);
        item.cancel();
        return;
      }
    }

    const startedSavePath = targetPath ?? (item.getSavePath() || null);
    const unlinkStagedBestEffort = () => {
      const candidatePath = targetPath ?? (item.getSavePath() || null);
      if (candidatePath !== null && targetPath !== null) {
        try {
          if (existsSync(candidatePath)) unlinkSync(candidatePath);
        } catch (unlinkErr) {
          this.deps.log(
            `[browser] failed to unlink aborted download '${candidatePath}': ${messageOf(unlinkErr)}`,
          );
        }
      }
    };

    const trackedEntry: TrackedDownload = {
      item,
      url,
      filename,
      targetPath: startedSavePath,
      cleanupQuarantine: unlinkStagedBestEffort,
    };
    this.activeDownloads.add(trackedEntry);

    let abortedBySize = false;
    item.on('updated', () => {
      if (abortedBySize) return;
      const rx = item.getReceivedBytes();
      const total = item.getTotalBytes();
      if (rx > MAX_ELECTRON_DOWNLOAD_BYTES || (total > 0 && total > MAX_ELECTRON_DOWNLOAD_BYTES)) {
        abortedBySize = true;
        this.activeDownloads.delete(trackedEntry);
        this.deps.log(
          `[browser] aborted in-progress download exceeding ${MAX_ELECTRON_DOWNLOAD_BYTES} bytes (rx=${rx}, total=${total}): ${filename}`,
        );
        try {
          item.cancel();
        } catch (cancelErr) {
          this.deps.log(`[browser] size-exceeded item.cancel failed: ${messageOf(cancelErr)}`);
        }
        unlinkStagedBestEffort();
      }
    });

    this.deps.emitNativeEvent?.(windowLabel, DOWNLOAD_STARTED_EVENT, {
      url,
      filename,
      mimeType,
      totalBytes,
      savePath: startedSavePath,
    });

    item.once('done', (_doneEvent, state) => {
      this.activeDownloads.delete(trackedEntry);
      if (abortedBySize || state !== 'completed') {
        unlinkStagedBestEffort();
      }
      const succeeded = !abortedBySize && state === 'completed';
      const finalPath = succeeded ? (targetPath ?? (item.getSavePath() || null)) : null;
      this.deps.emitNativeEvent?.(windowLabel, DOWNLOAD_FINISHED_EVENT, {
        url,
        filename,
        path: finalPath,
        savePath: finalPath,
        state: abortedBySize ? 'size_exceeded' : state,
        success: succeeded,
        receivedBytes: item.getReceivedBytes(),
      });
    });
  }
}
