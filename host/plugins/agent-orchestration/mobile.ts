/**
 * 移动端使用应用内的 OPFS 会话目录，自定义子智能体人设（agents/ 目录）按“不可用”降级；
 * 待办、super session 等基于 SQLite 的能力与桌面一致。自动化调度器需要 `dstu.shell` 的启动门
 * （启动恢复 + 15s tick）。移动端外壳运行时复用同一调度器。
 */
import { mobileLocalRuntime } from '../../platform/files/mobile-local-runtime.ts';
import { createMobileSessionRoots } from '../agent-workspace/portable.ts';
import { createAgentOrchestrationPlugin } from './src/plugin.ts';
import { unavailable } from './src/workspace-runtime.ts';

export type { AgentOrchestrationPluginOptions } from './src/plugin.ts';

export default createAgentOrchestrationPlugin({
  platforms: ['mobile'],
  automationScheduler: 'startup-gated',
  workspaceRuntime(ctx) {
    const fs = mobileLocalRuntime(ctx).chat;
    const { sessionRoot, resolveStagedFileInTempRoot } = createMobileSessionRoots(fs);
    return {
      ...unavailable,
      readyForAttachments: fs.readyForAttachments,
      sessionRoot,
      resolveStagedFileInTempRoot,
      runtimeRootsForSession: ({ dataDir }, id, create) => [
        sessionRoot(dataDir, id, 'artifact', create),
        sessionRoot(dataDir, id, 'temp', create),
      ],
    };
  },
});
