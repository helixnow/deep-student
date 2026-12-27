import React from 'react';
import type { Context } from '@deepseek-ai/cordis';
import {
  ArrowsLeftRight,
  Plug,
  Sparkle,
  TerminalWindow,
} from '@phosphor-icons/react';
import type { SettingsSectionRenderProps, SurfaceIcon } from '@/ui-sdk';
import {
  connectMeshWorkbenchPlugin,
  LazyMeshSettingsSection,
  prefillExternalCliHandoff,
  runHandoffCommand,
  runSwarmCommand,
} from '@/features/agent-mesh';

function MeshSettingsSectionSlot(props: SettingsSectionRenderProps) {
  return (
    <React.Suspense fallback={null}>
      <LazyMeshSettingsSection {...props} />
    </React.Suspense>
  );
}
MeshSettingsSectionSlot.displayName = 'MeshSettingsSection';

export const AGENT_MESH_SETTINGS_SECTION_ID = 'agent-mesh';

export function mountAgentMeshPlugin(ctx: Context): void {
  // 1. Connect `ctx.ui.host` RPC & backend event stream (0 direct `invoke` calls, 0 standalone modal)
  ctx.effect(() => connectMeshWorkbenchPlugin(ctx), 'agent-mesh.host-bridge');

  // 2. Ensure chat slots exist if plugin is mounted into a minimal standalone test kernel
  if (!ctx.ui.slots.definition('chat.composer.commands')) {
    ctx.ui.declareSlot({
      name: 'chat.composer.commands',
      cardinality: 'list',
      description: '聊天输入框斜杠命令',
    });
  }
  if (!ctx.ui.slots.definition('chat.message.actions')) {
    ctx.ui.declareSlot({
      name: 'chat.message.actions',
      cardinality: 'list',
      description: '聊天消息更多操作',
    });
  }

  // 3. Contribute `/swarm` and `/handoff` directly inside the Chat Composer (no separate UI screen)
  ctx.ui.contribute('chat.composer.commands', {
    id: 'swarm',
    order: 10,
    value: {
      name: 'swarm',
      label: '多智能体蜂群协作',
      description: '在当前对话开启主智能体与外部编程 CLI 共享上下文协作',
      icon: Sparkle as SurfaceIcon,
      run: runSwarmCommand,
    },
  });

  ctx.ui.contribute('chat.composer.commands', {
    id: 'handoff',
    order: 20,
    value: {
      name: 'handoff',
      label: '交接给其他编程 CLI',
      description: '释放当前文件租约、保存快照并交给指定 @agent 接续处理',
      icon: ArrowsLeftRight as SurfaceIcon,
      run: runHandoffCommand,
    },
  });

  // 4. Contribute `"派发给外部编程 CLI"` to `chat.message.actions` — prefill chat composer directly
  ctx.ui.contribute('chat.message.actions', {
    id: 'dispatch-external-cli',
    order: 20,
    value: {
      label: '派发给外部编程 CLI',
      icon: TerminalWindow as SurfaceIcon,
      run: prefillExternalCliHandoff,
    },
  });

  // 5. Contribute native quiet `编程 CLI` section to `settings.sections` under `integrations`
  ctx.ui.settings.register({
    id: AGENT_MESH_SETTINGS_SECTION_ID,
    group: 'integrations',
    order: 55,
    titleKey: 'agentMesh:settings.tabTitle',
    placement: 'main',
    visible: ({ isMobile }) => !isMobile,
    contentVisible: ({ isMobile }) => !isMobile,
    component: MeshSettingsSectionSlot,
    navigation: {
      order: 126,
      legacyGroup: 2,
      icon: TerminalWindow,
      mobileDescriptionKey: 'agentMesh:settings.mobileDescription',
      mobileAccent: 'var(--settings-nav-accent-indigo)',
      category: {
        id: 'integrations',
        titleKey: 'settings:categories.integrations',
        icon: Plug,
        order: 40,
      },
      categoryOrder: 50,
    },
    searchDetails: [
      {
        order: 470,
        labelKey: 'agentMesh:settings.tabTitle',
        keywords: [
          'cli',
          'claude',
          'codex',
          'opencode',
          'pi',
          'swarm',
          'agent',
          '编程',
          '外部编程',
          '蜂群',
        ],
      },
    ],
  });
}
