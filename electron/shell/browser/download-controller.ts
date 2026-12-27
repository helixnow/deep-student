/**
 * Electron browser session download policy enforcement, quarantine staging,
 * executable-extension blocking, streaming size-cap aborts, and active-download cancellation.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import type { DownloadItem, Session, WebContents } from 'electron';
import { messageOf } from './bridge-protocol.ts';
import { isBlockedExecutableFilename, sanitizeDownloadFilename } from './browser-policy.ts';
import {
  DOWNLOAD_FINISHED_EVENT,
  DOWNLOAD_STARTED_EVENT,
  type BrowserDownloadCancelOptions,
  type BrowserDownloadPolicy,
} from './protocol-types.ts';

export const MAX_ELECTRON_DOWNLOAD_BYTES = 64 * 1024 * 1024;

type AbortReason = 'cancelled' | 'size_exceeded';

function exceedsDownloadLimit(received: number, total: number): boolean {
  return received > MAX_ELECTRON_DOWNLOAD_BYTES || total > MAX_ELECTRON_DOWNLOAD_BYTES;
}

interface TrackedDownload {
  nativeDownloadId: string;
  abortReason?: AbortReason;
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
  getBrowserSessionId?(): string | undefined;
  emitNativeEvent?: (windowLabel: string, event: string, payload: Record<string, unknown>) => void;
  log(message: string): void;
}

export class BrowserDownloadController {
  private readonly deps: BrowserDownloadControllerDeps;
  private readonly activeDownloads = new Map<string, TrackedDownload>();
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

  cancel(options: BrowserDownloadCancelOptions): boolean {
    // A delayed rejection can arrive after the original item has already finished.
    const active = this.activeDownloads.get(options.nativeDownloadId);
    if (!active) return false;
    if (options.savePath && active.targetPath !== options.savePath) return false;
    if (options.url && active.url !== options.url) return false;
    if (options.filename && active.filename !== options.filename) return false;
    this.abort(active, 'cancelled');
    return true;
  }

  private abort(active: TrackedDownload, reason: AbortReason): void {
    // cancel() can emit done synchronously or fail before a late completion.
    this.activeDownloads.delete(active.nativeDownloadId);
    active.abortReason = reason;
    try {
      active.item.cancel();
    } catch (cancelErr) {
      const operation = reason === 'size_exceeded' ? 'size-exceeded' : 'cancelDownload';
      this.deps.log(`[browser] ${operation} item.cancel failed: ${messageOf(cancelErr)}`);
    }
    active.cleanupQuarantine();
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
    const nativeDownloadId = randomUUID();
    // The initial load can download before the host publishes this window, and finish after it is replaced.
    const browserSessionId = this.deps.getBrowserSessionId?.();
    const receipt = { nativeDownloadId, url, filename, ...(browserSessionId ? { browserSessionId } : {}) };

    if (isBlockedExecutableFilename(filename)) {
      this.deps.log(`[browser] blocked executable download before disk write: ${filename} (${url})`);
      item.cancel();
      this.deps.emitNativeEvent?.(windowLabel, DOWNLOAD_FINISHED_EVENT, {
        ...receipt,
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
        ...receipt,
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
        // The host supplies the download directory. Older callers supply its parent.
        const dir = resolve(this.policy.artifactDir);
        const downloadsDir = basename(dir) === 'browser-downloads' ? dir : join(dir, 'browser-downloads');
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
      if (targetPath === null) return;
      try {
        unlinkSync(targetPath);
      } catch (unlinkErr) {
        // Cancellation and the done event can both request cleanup.
        if ((unlinkErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          this.deps.log(
            `[browser] failed to unlink aborted download '${targetPath}': ${messageOf(unlinkErr)}`,
          );
        }
      }
    };

    const trackedEntry: TrackedDownload = {
      nativeDownloadId,
      item,
      url,
      filename,
      targetPath: startedSavePath,
      cleanupQuarantine: unlinkStagedBestEffort,
    };
    this.activeDownloads.set(nativeDownloadId, trackedEntry);

    item.on('updated', () => {
      if (!this.activeDownloads.has(nativeDownloadId)) return;
      const rx = item.getReceivedBytes();
      const total = item.getTotalBytes();
      if (exceedsDownloadLimit(rx, total)) {
        this.deps.log(
          `[browser] aborted in-progress download exceeding ${MAX_ELECTRON_DOWNLOAD_BYTES} bytes (rx=${rx}, total=${total}): ${filename}`,
        );
        this.abort(trackedEntry, 'size_exceeded');
      }
    });

    item.once('done', (_doneEvent, state) => {
      this.activeDownloads.delete(nativeDownloadId);
      const receivedBytes = item.getReceivedBytes();
      const finalState = trackedEntry.abortReason ?? (
        state === 'completed' && exceedsDownloadLimit(receivedBytes, item.getTotalBytes()) ? 'size_exceeded' : state
      );
      const succeeded = finalState === 'completed';
      if (!succeeded) unlinkStagedBestEffort();
      const finalPath = succeeded ? (targetPath ?? (item.getSavePath() || null)) : null;
      this.deps.emitNativeEvent?.(windowLabel, DOWNLOAD_FINISHED_EVENT, {
        ...receipt,
        path: finalPath,
        savePath: finalPath,
        state: finalState,
        success: succeeded,
        receivedBytes,
      });
    });

    this.deps.emitNativeEvent?.(windowLabel, DOWNLOAD_STARTED_EVENT, {
      ...receipt,
      mimeType,
      totalBytes,
      savePath: startedSavePath,
    });
  }
}
