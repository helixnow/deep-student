/**
 * Embedded browser surface bounds, macOS visual/input occlusion coordination,
 * and Windows full-slot modal hiding / static placeholder capture.
 */
import type { BrowserWindow, WebContentsView } from 'electron';
import { MacInputOcclusionHost, OcclusionSyncCoordinator } from '../browser-occlusion.ts';
import type { ShellPlatform } from '../tauri-config.ts';
import { messageOf } from './bridge-protocol.ts';
import {
  buildEarlyOcclusionCss,
  buildOcclusionScript,
  isFullSlotModalOcclusion,
  toLogicalRect,
  toRoundedLogicalBounds,
  toViewRelativeLogicalRects,
} from './occlusion-scripts.ts';
import {
  MAIN_WINDOW_LABEL,
  type BrowserModalPlaceholderOptions,
  type BrowserModalPlaceholderResult,
  type LogicalRect,
  type PhysicalRect,
} from './protocol-types.ts';
import { windowScale, type TabState } from './tab-types.ts';

export interface BrowserOcclusionControllerDeps {
  platform: ShellPlatform;
  getMainWindow(): BrowserWindow | null;
  isHeadless(): boolean;
  hasContentWindow(): boolean;
  getActiveTab(error?: string): TabState;
  isContentVisible(): boolean;
  log(message: string): void;
}

export class BrowserOcclusionController {
  private readonly deps: BrowserOcclusionControllerDeps;
  private lastPhysicalBounds: PhysicalRect | null = null;
  private inputHost: MacInputOcclusionHost | null = null;
  private occlusionMainWindow: BrowserWindow | null = null;
  private readonly occlusionSync = new OcclusionSyncCoordinator();
  private resizeListener: (() => void) | null = null;
  private visualLogical: LogicalRect[] = [];
  private inputLogical: LogicalRect[] = [];
  private modalPlaceholderActive = false;
  private win32ModalOccluded = false;

  constructor(deps: BrowserOcclusionControllerDeps) {
    this.deps = deps;
  }

  hasVisualOcclusions(): boolean {
    return this.visualLogical.length > 0;
  }

  isEffectiveViewVisible(contentVisible: boolean): boolean {
    return contentVisible && !this.modalPlaceholderActive && !this.win32ModalOccluded;
  }

  clearModalFlags(): void {
    this.modalPlaceholderActive = false;
    this.win32ModalOccluded = false;
  }

  raiseInputHost(): void {
    this.inputHost?.raise();
  }

  applyInitialBoundsToView(view: WebContentsView, mainWindow: BrowserWindow): void {
    if (this.lastPhysicalBounds !== null) {
      const scale = windowScale(mainWindow);
      view.setBounds(toRoundedLogicalBounds(this.lastPhysicalBounds, scale));
    } else {
      view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
    }
  }

  syncBoundsToViewIfKnown(view: WebContentsView): void {
    const main = this.deps.getMainWindow();
    if (main !== null && this.lastPhysicalBounds !== null) {
      const scale = windowScale(main);
      view.setBounds(toRoundedLogicalBounds(this.lastPhysicalBounds, scale));
    }
  }

  ensureMacOcclusionHost(mainWindow: BrowserWindow): void {
    if (this.deps.platform !== 'darwin') return;
    if (this.inputHost !== null) {
      const alive = typeof this.inputHost.isAlive === 'function' ? this.inputHost.isAlive() : true;
      if (alive && this.occlusionMainWindow === mainWindow) return;
      this.cleanupOcclusionHost();
    }
    this.inputHost = MacInputOcclusionHost.install(mainWindow);
    this.occlusionMainWindow = mainWindow;
    this.resizeListener = () => this.inputHost?.raise();
    mainWindow.on('resize', this.resizeListener);
  }

  cleanupOcclusionHost(): void {
    if (this.inputHost !== null) {
      try {
        this.inputHost.remove();
      } catch (error) {
        this.deps.log(`[browser] failed to remove native occlusion host: ${messageOf(error)}`);
      }
      this.inputHost = null;
    }
    this.removeResizeListener();
    this.occlusionMainWindow = null;
  }

  resetAll(): void {
    this.cleanupOcclusionHost();
    this.occlusionSync.invalidate();
    this.visualLogical = [];
    this.inputLogical = [];
    this.modalPlaceholderActive = false;
    this.win32ModalOccluded = false;
  }

  async setContentBounds(bounds: PhysicalRect, isEmbeddedMode: boolean): Promise<void> {
    this.lastPhysicalBounds = { ...bounds };
    if (this.deps.isHeadless()) return;
    if (!isEmbeddedMode) return;
    const tab = this.deps.getActiveTab('browser-content webview not found');
    if (tab.view === null) throw new Error('browser-content webview not found');
    const main = this.deps.getMainWindow();
    if (main === null) throw new Error(`parent window ${MAIN_WINDOW_LABEL} not found`);
    const scale = windowScale(main);
    try {
      tab.view.setBounds(toRoundedLogicalBounds(bounds, scale));
      this.inputHost?.raise();
    } catch (error) {
      throw new Error(`failed to set browser-content bounds: ${messageOf(error)}`);
    }
  }

  async setContentOcclusions(
    occlusions: readonly PhysicalRect[],
    inputOcclusions: readonly PhysicalRect[],
  ): Promise<void> {
    if (this.deps.isHeadless()) return;
    if (this.deps.platform === 'win32') {
      if (!this.deps.hasContentWindow()) return;
      const tab = this.deps.getActiveTab('browser-content webview not found');
      if (tab.view === null || tab.view.webContents.isDestroyed()) return;
      const modalOccluded = this.isWin32ModalFullSlotOcclusion(occlusions, inputOcclusions, tab);
      if (this.win32ModalOccluded !== modalOccluded) {
        this.win32ModalOccluded = modalOccluded;
        tab.view.setVisible(this.isEffectiveViewVisible(this.deps.isContentVisible()));
      }
      return;
    }
    if (this.deps.platform !== 'darwin') return;
    const tab = this.deps.getActiveTab('browser-content webview not found');
    if (tab.view === null) throw new Error('browser-content webview not found');
    const main = this.deps.getMainWindow();
    if (main !== null) {
      this.ensureMacOcclusionHost(main);
    }
    if (this.inputHost === null) throw new Error('browser input host was not installed');
    const host = this.inputHost;
    const scale = host.scaleFactor();
    const nextVisual = occlusions.map((rect) => toLogicalRect(rect, scale));
    const nextInput = inputOcclusions.map((rect) => toLogicalRect(rect, scale));
    this.visualLogical = nextVisual;
    this.inputLogical = nextInput;
    const hostRevision = host.beginSync();
    try {
      await this.occlusionSync.sync(nextVisual, nextInput, {
        applyVisual: async (visualRects) => {
          await this.applyVisualOcclusions(tab, visualRects);
        },
        commitInput: (inputRects) => {
          if (inputRects.length === 0) {
            host.clearInputOcclusions();
          } else {
            host.commitInputOcclusions(hostRevision, inputRects);
          }
        },
      });
    } catch (error) {
      throw new Error(`failed to set browser-content occlusion mask: ${messageOf(error)}`);
    }
  }

  async applyEarlyVisualOcclusion(tab: TabState): Promise<void> {
    if (tab.view === null || tab.view.webContents.isDestroyed()) return;
    const contents = tab.view.webContents;
    const { rects, viewportWidth, viewportHeight } = toViewRelativeLogicalRects(
      this.visualLogical,
      tab.view.getBounds(),
      contents.getZoomFactor(),
    );
    const css = buildEarlyOcclusionCss(viewportWidth, viewportHeight, rects);
    if (css === '') return;
    tab.view.setBackgroundColor('#00000000');
    tab.visualOcclusionApplied = true;
    const previousKey = tab.occlusionCssKey ?? null;
    if (typeof contents.insertCSS === 'function') {
      tab.occlusionCssKey = await contents.insertCSS(css);
      if (previousKey !== null && typeof contents.removeInsertedCSS === 'function') {
        void contents.removeInsertedCSS(previousKey).catch(() => undefined);
      }
    }
  }

  async applyVisualOcclusions(
    tab: TabState,
    visualRects: readonly LogicalRect[] = this.visualLogical,
  ): Promise<void> {
    if (tab.view === null) throw new Error('browser-content webview not found');
    const contents = tab.view.webContents;
    const { rects, viewportWidth, viewportHeight } = toViewRelativeLogicalRects(
      visualRects,
      tab.view.getBounds(),
      contents.getZoomFactor(),
    );
    if (visualRects.length > 0) {
      // 在注入透明背景与 clip-path 前先切透明底，消除 1 帧白闪。
      tab.view.setBackgroundColor('#00000000');
    }
    const script = buildOcclusionScript(rects, viewportWidth, viewportHeight);
    const result: unknown = await contents.executeJavaScript(script);
    if (typeof result !== 'object' || result === null || (result as { ok?: unknown }).ok !== true) {
      const detail =
        typeof result === 'object' && result !== null && typeof (result as { error?: unknown }).error === 'string'
          ? (result as { error: string }).error
          : 'unknown occlusion script failure';
      throw new Error(detail);
    }
    await this.clearEarlyVisualOcclusion(tab);
    tab.visualOcclusionApplied = visualRects.length > 0;
    if (visualRects.length === 0) {
      tab.view.setBackgroundColor('#ffffff');
    }
  }

  syncOcclusionsOnTabSwitch(tab: TabState): void {
    if (this.deps.platform !== 'darwin') return;
    if (this.visualLogical.length === 0 && !tab.visualOcclusionApplied) return;
    void this.applyVisualOcclusions(tab, this.visualLogical).catch((error: unknown) => {
      this.deps.log(`[browser] failed to apply occlusions on tab switch: ${messageOf(error)}`);
    });
  }

  /**
   * Windows 平台模态弹窗专用静帧占位钩子：
   * 仅允许 `modalOnly: true` 的模态弹窗调用，严禁用于轻量菜单（AppMenu/Tooltip）以避免闪黑。
   */
  async setModalPlaceholder(options: BrowserModalPlaceholderOptions): Promise<BrowserModalPlaceholderResult> {
    if (options.modalOnly !== true) {
      return {
        active: false,
        applied: false,
        reason: 'modalOnly required: static placeholder is restricted to modal dialogs',
      };
    }
    if (this.deps.platform !== 'win32' || this.deps.isHeadless() || !this.deps.hasContentWindow()) {
      return {
        active: false,
        applied: false,
        reason: 'not applicable on this platform or mode',
      };
    }
    const tab = this.deps.getActiveTab('browser-content webview not found');
    if (tab.view === null || tab.view.webContents.isDestroyed()) {
      return {
        active: false,
        applied: false,
        reason: 'browser-content webview not found',
      };
    }
    if (!options.active) {
      this.modalPlaceholderActive = false;
      tab.view.setVisible(this.isEffectiveViewVisible(this.deps.isContentVisible()));
      return { active: false, applied: true };
    }
    const image = await tab.view.webContents.capturePage();
    this.modalPlaceholderActive = true;
    tab.view.setVisible(false);
    if (image.isEmpty()) {
      return { active: true, applied: true, reason: 'captured empty frame while hiding view' };
    }
    const size = image.getSize();
    return {
      active: true,
      applied: true,
      mimeType: 'image/png',
      dataBase64: image.toPNG().toString('base64'),
      width: size.width,
      height: size.height,
    };
  }

  private removeResizeListener(): void {
    if (this.resizeListener === null) return;
    const targetWin = this.occlusionMainWindow ?? this.deps.getMainWindow();
    if (targetWin !== null && !targetWin.isDestroyed()) {
      targetWin.off('resize', this.resizeListener);
    }
    this.resizeListener = null;
  }

  private isWin32ModalFullSlotOcclusion(
    occlusions: readonly PhysicalRect[],
    inputOcclusions: readonly PhysicalRect[],
    tab: TabState,
  ): boolean {
    let slotWidth = this.lastPhysicalBounds?.width ?? 0;
    let slotHeight = this.lastPhysicalBounds?.height ?? 0;
    if ((slotWidth <= 0 || slotHeight <= 0) && tab.view !== null) {
      const main = this.deps.getMainWindow();
      const scale = main !== null ? windowScale(main) : 1;
      const logical = tab.view.getBounds();
      slotWidth = logical.width * scale;
      slotHeight = logical.height * scale;
    }
    return isFullSlotModalOcclusion(occlusions, inputOcclusions, slotWidth, slotHeight);
  }

  private async clearEarlyVisualOcclusion(tab: TabState): Promise<void> {
    if (tab.view === null || tab.view.webContents.isDestroyed()) return;
    const key = tab.occlusionCssKey ?? null;
    if (key === null) return;
    tab.occlusionCssKey = null;
    if (typeof tab.view.webContents.removeInsertedCSS === 'function') {
      await tab.view.webContents.removeInsertedCSS(key).catch(() => undefined);
    }
  }
}
