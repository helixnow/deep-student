/**
 * 系统应用群注册（P9）
 *
 * 系统应用（全部 single——各页面依赖全局 store / 全局数据，天然单例）：
 * - todo          待办（TodoContentView + TodoShellSidebar）
 * - skills        技能管理（SkillsManagementPage）
 * - templates     模板管理（features/template-management · TemplateManagementApp）
 * - taskDashboard 制卡任务（features/anki-tasks · AnkiTasksApp，Dock 角标 = 活跃任务数）
 * - flashcards    闪卡复习（FlashcardsApp，Dock 角标 = 到期数，M3 占位）
 * - media         音视频（MediaStudioApp：库页 / 学习页，同经典壳 media 视图）
 * - settings      设置（Settings + SettingsShellSidebar）
 * - pomodoro      番茄钟（PomodoroPanel，投射目标，Dock 角标 = 运行中圆点）
 *
 * 由 P11 在 workbench 启动入口（apps/registerAll）统一调用 registerSystemApps()。
 */
import React from 'react';
import i18next from 'i18next';
import { AppIconImage } from '../../icons/appIcons';
import { usePomodoroStore } from '@/features/pomodoro/stores/usePomodoroStore';
import { contributeWorkbenchApp } from '../../core/appContributions';
import { useWindowStore } from '../../core/windowStore';
import { isWindowDirty } from '../../core/windowCloseGuard';
import { requestContentCloseConfirmation } from '../content/ContentCloseConfirmation';
import type { ActivationContext } from '../../core/types';
import { ankiTaskBadgeSource } from './ankiTaskSource';
import { flashcardsDueBadgeSource } from './flashcardsDueSource';
import { ANKI_HOST_PLUGIN, hostGatedApp } from './hostGatedApp';
import { pomodoroBadgeSource, startPomodoroBadgeNotifier } from './pomodoroSource';
import { handleTodoActivation } from './todoActivation';
import {
  createFlashcardsAgentManifest,
  createPomodoroAgentManifest,
  settingsAgentManifest,
  skillsAgentManifest,
  taskDashboardAgentManifest,
  templatesAgentManifest,
  todoAgentManifest,
} from './agentManifests';

/** 同步 store 写入后的读回校验：命中即返回 authoritative ack，避免 ACTION_UNVERIFIED 假阴性。 */
const ackIf = (verified: boolean) =>
  verified ? ({ handled: true, acknowledged: true } as const) : ({ handled: true } as const);

/** Flashcards 语义控制；不开放代替用户评分。 */
export async function handleFlashcardsActivation(ctx: ActivationContext) {
  const { useFsrsReviewStore } = await import('@/features/flashcards/store/fsrsReviewStore');
  const store = useFsrsReviewStore.getState();
  const startDueReview = async () => {
    if (!(await store.loadDue())) {
      return {
        handled: false,
        code: 'LOAD_FAILED',
        hint: useFsrsReviewStore.getState().error ?? '到期卡加载失败',
      } as const;
    }
    useFsrsReviewStore.getState().startDueSession();
    const after = useFsrsReviewStore.getState();
    return ackIf(after.screen === 'session' && after.sessionMode === 'due');
  };
  switch (ctx.action) {
    case 'startReview': {
      const payload = ctx.payload && typeof ctx.payload === 'object'
        ? ctx.payload as { screen?: unknown; mode?: unknown; resumeIfActive?: boolean; cardIds?: unknown; cards?: unknown }
        : null;
      if (payload?.screen === 'session' && payload.mode === 'due') {
        if (payload.resumeIfActive === true && store.screen === 'session' && store.queue[store.queueIndex]) {
          return ackIf(true);
        }
        return startDueReview();
      }
      if (payload?.screen === 'session' && payload.mode === 'batch' && Array.isArray(payload.cardIds)) {
        const ids = payload.cardIds.filter((id): id is string => typeof id === 'string');
        const cards = Array.isArray(payload.cards)
          ? payload.cards as Parameters<typeof store.startBatchSession>[1]
          : undefined;
        if (!(await store.startBatchSession(ids, cards))) {
          return {
            handled: false,
            code: 'ENQUEUE_FAILED',
            hint: useFsrsReviewStore.getState().error ?? '复习批次准备失败',
          } as const;
        }
        const after = useFsrsReviewStore.getState();
        return ackIf(after.screen === 'session' && after.sessionMode === 'batch');
      }
      store.applyLaunchPayload(ctx.payload);
      // 非 session 的同步跳转可读回；session 异步路径已由上面分支覆盖。
      if (
        payload?.screen === 'today'
        || payload?.screen === 'library'
        || payload?.screen === 'settings'
      ) {
        return ackIf(useFsrsReviewStore.getState().screen === payload.screen);
      }
      return { handled: true } as const;
    }
    case 'showScreen': {
      const screen = ctx.payload && typeof ctx.payload === 'object'
        ? (ctx.payload as { screen?: unknown }).screen
        : undefined;
      if (screen !== 'today' && screen !== 'library' && screen !== 'settings' && screen !== 'session') {
        return { handled: false, code: 'INVALID_ARGS', hint: 'screen 值无效' } as const;
      }
      store.setScreen(screen);
      return ackIf(useFsrsReviewStore.getState().screen === screen);
    }
    case 'startDueReview':
      return startDueReview();
    case 'flipCard': {
      if (store.screen !== 'session') {
        return { handled: false, code: 'INVALID_STATE', hint: '当前不在复习会话中' } as const;
      }
      const beforeFlipped = store.flipped;
      store.flip();
      return ackIf(useFsrsReviewStore.getState().flipped === !beforeFlipped);
    }
    case 'endReview': {
      store.endSession();
      const after = useFsrsReviewStore.getState();
      return ackIf(after.screen === 'today' && after.sessionMode === null);
    }
    default:
      return {
        handled: false,
        code: 'UNKNOWN_ACTION',
        hint: `Flashcards 不支持指令 ${ctx.action}`,
      } as const;
  }
}

/**
 * pomodoro onActivation — R1-16 / R2-10
 * start/{taskId,taskTitle} · pause · resume · stop。
 * 返回值供 StageManager app_command 结构化回执（strictMode → handled:false + STRICT_MODE）。
 * pause/resume 按操作前后 status 判定是否真的生效（对齐 pomodoroDriver 的 before/after
 * 比较）：store 守卫拦下的 no-op（idle 态 resume、非运行态 pause 等）返回
 * handled:false + NOOP，不再向 agent 虚报成功。
 * start 后由 pomodoroProjectionSource 订阅 mode 变化自动投射开窗（时序：store 先变 → notify → project）。
 */
export type PomodoroActivationResult =
  | { handled: true; acknowledged?: true }
  | { handled: false; code: string; hint: string };

const POMODORO_STRICT_HINT = '严格模式下专注中不可暂停';

export function handlePomodoroActivation(ctx: ActivationContext): PomodoroActivationResult {
  const store = usePomodoroStore.getState();
  switch (ctx.action) {
    case 'start': {
      let taskId: string | undefined;
      let taskTitle: string | undefined;
      if (ctx.payload && typeof ctx.payload === 'object') {
        const p = ctx.payload as { taskId?: unknown; taskTitle?: unknown };
        if (typeof p.taskId === 'string') taskId = p.taskId;
        if (typeof p.taskTitle === 'string') taskTitle = p.taskTitle;
      }
      store.start(taskId, taskTitle);
      const after = usePomodoroStore.getState();
      return ackIf(after.mode === 'work' && after.status === 'running');
    }
    case 'pause': {
      if (store.settings.strictMode && store.mode === 'work' && store.status === 'running') {
        console.warn(`[workbench:pomodoro] pause ignored: STRICT_MODE ${POMODORO_STRICT_HINT}`);
        return {
          handled: false,
          code: 'STRICT_MODE',
          hint: POMODORO_STRICT_HINT,
        };
      }
      const beforeStatus = store.status;
      store.pause();
      if (usePomodoroStore.getState().status === beforeStatus) {
        return {
          handled: false,
          code: 'NOOP',
          hint: '当前状态不可暂停（没有运行中的计时）',
        };
      }
      return ackIf(usePomodoroStore.getState().status === 'paused');
    }
    case 'resume': {
      const beforeStatus = store.status;
      store.resume();
      if (usePomodoroStore.getState().status === beforeStatus) {
        return {
          handled: false,
          code: 'NOOP',
          hint:
            store.mode === 'idle'
              ? '空闲状态没有可恢复的番茄，请改用 start'
              : '当前状态无需恢复',
        };
      }
      return ackIf(usePomodoroStore.getState().status === 'running');
    }
    case 'stop': {
      store.stop(true);
      return ackIf(usePomodoroStore.getState().mode === 'idle');
    }
    default:
      console.warn(`[workbench:pomodoro] unknown activation action: ${ctx.action}`);
      return {
        handled: false,
        code: 'UNKNOWN_ACTION',
        hint: `不支持的 pomodoro action: ${ctx.action}`,
      };
  }
}

let registered = false;

/** 幂等注册全部系统应用 */
export function registerSystemApps(): void {
  if (registered) return;
  registered = true;

  contributeWorkbenchApp({
    typeId: 'pluginWorkshop', nameKey: 'plugin_manager:workshop.label',
    icon: <AppIconImage typeId="pluginWorkshop" className="h-8 w-8" />,
    instanceMode: 'single', memoryWeight: 1,
    defaultFrame: { w: 960, h: 680 }, minSize: { w: 420, h: 380 },
    render: hostGatedApp('dstu.plugin-workshop', 'plugin_manager:workshop.label', () => import('./PluginWorkshopAppWindow')),
  });

  contributeWorkbenchApp({
    typeId: 'todo',
    nameKey: 'workbench:apps.todo',
    icon: <AppIconImage typeId="todo" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 2,
    defaultFrame: { w: 920, h: 660 },
    minSize: { w: 560, h: 420 },
    render: React.lazy(() => import('./TodoAppWindow')),
    // R1-14：showList / focusItem（store 在 handler 内动态 import）
    onActivation: handleTodoActivation,
    agentManifest: todoAgentManifest,
  });

  contributeWorkbenchApp({
    typeId: 'skills',
    nameKey: 'workbench:apps.skills',
    icon: <AppIconImage typeId="skills" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 2,
    defaultFrame: { w: 980, h: 680 },
    minSize: { w: 640, h: 460 },
    render: React.lazy(() => import('./SkillsAppWindow')),
    canClose: () => {
      // Skills is a single-instance window. Closing from its title bar or
      // the workbench does not pass through the editor's Back/Escape handler.
      const win = Object.values(useWindowStore.getState().windows).find(w => w.typeId === 'skills');
      if (!win || !isWindowDirty(win.id)) return true;
      return requestContentCloseConfirmation({
        description: i18next.t('skills:editor.unsaved_changes_confirm'),
      });
    },
    agentManifest: skillsAgentManifest,
  });

  // RUST-FIX(RF-W09-workbench-cards-host-degraded): Host 卡片插件降级时，卡片中心三个窗口显示降级说明，不再显示“卡片库还是空的”
  contributeWorkbenchApp({
    typeId: 'templates',
    nameKey: 'workbench:apps.templates',
    icon: <AppIconImage typeId="templates" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 2,
    defaultFrame: { w: 980, h: 680 },
    minSize: { w: 640, h: 460 },
    render: hostGatedApp(ANKI_HOST_PLUGIN, 'workbench:apps.templates', () => import('./TemplatesAppWindow')),
    agentManifest: templatesAgentManifest,
  });

  contributeWorkbenchApp({
    typeId: 'taskDashboard',
    nameKey: 'workbench:apps.taskDashboard',
    icon: <AppIconImage typeId="taskDashboard" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 1,
    defaultFrame: { w: 920, h: 660 },
    minSize: { w: 600, h: 440 },
    render: hostGatedApp(ANKI_HOST_PLUGIN, 'workbench:apps.taskDashboard', () => import('./TaskDashboardAppWindow')),
    badgeSource: ankiTaskBadgeSource,
    agentManifest: taskDashboardAgentManifest,
  });

  contributeWorkbenchApp({
    typeId: 'flashcards',
    nameKey: 'workbench:apps.flashcards',
    icon: <AppIconImage typeId="flashcards" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 2,
    defaultFrame: { w: 960, h: 680 },
    minSize: { w: 560, h: 440 },
    render: hostGatedApp(ANKI_HOST_PLUGIN, 'workbench:apps.flashcards', () => import('./FlashcardsAppWindow')),
    badgeSource: flashcardsDueBadgeSource,
    // R1-15：startReview → applyLaunchPayload
    onActivation: handleFlashcardsActivation,
    agentManifest: createFlashcardsAgentManifest(handleFlashcardsActivation),
  });

  // 音视频（资源库音视频的专用视角；与经典壳 'media' 视图同一个 MediaStudioApp）
  contributeWorkbenchApp({
    typeId: 'media',
    nameKey: 'workbench:apps.media',
    icon: <AppIconImage typeId="media" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 2,
    defaultFrame: { w: 1100, h: 700 },
    minSize: { w: 560, h: 440 },
    render: React.lazy(() => import('./MediaStudioAppWindow')),
  });

  contributeWorkbenchApp({
    typeId: 'settings',
    nameKey: 'workbench:apps.settings',
    icon: <AppIconImage typeId="settings" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 2,
    defaultFrame: { w: 1020, h: 700 },
    minSize: { w: 560, h: 420 },
    render: React.lazy(() => import('./SettingsAppWindow')),
    canClose: () => {
      const win = Object.values(useWindowStore.getState().windows).find(w => w.typeId === 'settings');
      if (!win || !isWindowDirty(win.id)) return true;
      return requestContentCloseConfirmation({
        description: i18next.t('common:confirmMessages.unsaved_changes'),
      });
    },
    agentManifest: settingsAgentManifest,
  });

  contributeWorkbenchApp({
    typeId: 'pomodoro',
    nameKey: 'workbench:apps.pomodoro',
    icon: <AppIconImage typeId="pomodoro" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 1,
    defaultFrame: { w: 380, h: 560 },
    minSize: { w: 320, h: 440 },
    render: React.lazy(() => import('./PomodoroAppWindow')),
    badgeSource: pomodoroBadgeSource,
    onActivation: handlePomodoroActivation,
    agentManifest: createPomodoroAgentManifest(handlePomodoroActivation),
  });

  // Dock 角标即时推送：番茄钟运行态翻转 → badgeBus（anki/flashcards 在各自
  // setCount 内推送；轮询仅作 30s 兜底，见 DockItem）
  startPomodoroBadgeNotifier();
}
