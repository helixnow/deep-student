import React from 'react';
import { AppIconImage } from '../../icons/appIcons';
import { appRegistry } from '../../core/appRegistry';
import { contributeWorkbenchApp } from '../../core/appContributions';
import type { ActivationContext, AppDefinition } from '../../core/types';
import { createChatAgentManifest, reserveDraft, withDraftOrder } from './agentManifest';

export const CHAT_APP_TYPE_ID = 'chat';
export const CHAT_SESSION_APP_TYPE_ID = 'chat-session';

const isRegistered = (app: AppDefinition) => appRegistry.get(app.typeId) === app;

async function activateChat(ctx: ActivationContext, app: AppDefinition = chatAppDefinition) {
  // 等待窗口就绪时，工作台可能已撤销或替换原定义。
  if (ctx.action === 'setInput' && !isRegistered(app)) {
    return { handled: false, code: 'ACTION_UNAVAILABLE', hint: 'Chat 应用注册已失效' };
  }
  return withDraftOrder(app.typeId, ctx, async (request) => {
    const runtime = await import('./register');
    return app === chatAppDefinition
      ? runtime.activateChatWindow(request)
      : runtime.activateChatSessionWindow(request);
  });
}

export const chatAppDefinition: AppDefinition = {
  typeId: CHAT_APP_TYPE_ID,
  nameKey: 'apps.chat.name',
  icon: React.createElement(AppIconImage, { typeId: 'chat', className: 'h-8 w-8' }),
  instanceMode: 'single',
  memoryWeight: 2,
  defaultFrame: { w: 1080, h: 720 },
  minSize: { w: 640, h: 460 },
  // O16：先导轻壳（骨架屏 + 二段 lazy）——重 chunk 加载期显示消息气泡骨架
  // 而非 WindowBody 的通用转圈；chat 核心代码仍不进 workbench 首包。
  render: React.lazy(() => import('./ChatWindowFrame')),
  onActivation: activateChat,
  agentManifest: createChatAgentManifest(activateChat, () => isRegistered(chatAppDefinition)),
};

/**
 * chat-session — 单会话 multi 实例窗口（会话右键「在新窗口打开」）。
 *
 * ChatSessionSurface 本就为多窗设计（store 按 sessionId 隔离、adapter
 * 引用计数），这里补上正式的应用外壳：instanceKey = sessionId，
 * 同一会话重复打开时 workbenchBus 按 instanceKey 去重聚焦已有窗口。
 * showInLauncher: false —— 没有会话上下文无法独立启动，入口只在会话列表。
 */
export const chatSessionAppDefinition: AppDefinition = {
  typeId: CHAT_SESSION_APP_TYPE_ID,
  nameKey: 'apps.chatSession.name',
  icon: React.createElement(AppIconImage, { typeId: 'chat', className: 'h-8 w-8' }),
  showInLauncher: false,
  instanceMode: 'multi',
  memoryWeight: 2,
  defaultFrame: { w: 860, h: 640 },
  minSize: { w: 480, h: 400 },
  render: React.lazy(() => import('./ChatSessionWindowFrame')),
  onActivation: (ctx) => activateChat(ctx, chatSessionAppDefinition),
};

let registered = false;

/** 桌面插件和工作台都可先完成加载，同一组应用只公告一次。 */
export function registerChatApp(): void {
  if (registered) return;
  registered = true;
  contributeWorkbenchApp(chatAppDefinition, reserveDraft);
  contributeWorkbenchApp(chatSessionAppDefinition, reserveDraft);
}
