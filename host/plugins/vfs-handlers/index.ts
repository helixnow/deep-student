/**
 * L13b：VFS 命令层（非 DSTU）。薄入口：仅负责插件元数据、可选依赖绑定及委托域处理器注册。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { FilesService } from '../../platform/files/api.ts';
import type {} from './src/dependency-needs.ts';
import { definePlugin } from '../../kernel/api.ts';
import type { VfsDatabase } from '../vfs/api.ts';
import type { RawPromptLlm } from './src/llm-needs.ts';
import {
  ALL_VFS_HANDLER_COMMANDS,
  registerBatchAndSearchHandlers,
  registerFilesAndMediaHandlers,
  registerNotesAndMindmapsHandlers,
  registerTodoAndPomodoroHandlers,
} from './src/handlers/index.ts';

export default definePlugin({
  meta: {
    id: 'dstu.vfs-handlers',
    lane: 'L13-vfs-api',
    commands: [...ALL_VFS_HANDLER_COMMANDS],
    platforms: ['desktop', 'mobile'],
    provides: ['vfsHooks', 'vfsRefText'],
  },
  inject: [
    'vfsDatabase',
    'vfs',
    'vfsRepo',
    'vfsMaintenance',
    'notes',
    'vfsIndex',
    'vfsIndexMaintenance',
    'vfsUnitBuilder',
    'retrieval',
    'settings',
  ],
  apply(ctx: Context) {
    const database = ctx.vfsDatabase as VfsDatabase;
    const filesService = (): FilesService => {
      const service = ctx.reflect.get('files', false) as FilesService | undefined;
      if (service === undefined) throw new Error('待接线：files（ctx.files 文件服务）');
      return service;
    };

    let optionalLlm: unknown;
    let optionalRawPrompt: RawPromptLlm | undefined;
    let embeddingModels: import('../llm/api.ts').LlmEmbeddingModels | undefined;
    ctx.inject(['llmEmbeddingModels'], scoped => {
      embeddingModels = scoped.llmEmbeddingModels;
      scoped.effect(() => () => { embeddingModels = undefined; });
    });
    ctx.inject(['llm'], scoped => {
      optionalLlm = scoped.llm;
      scoped.effect(() => () => { optionalLlm = undefined; });
    });
    ctx.inject(['llmRawPrompt'], scoped => {
      optionalRawPrompt = scoped.llmRawPrompt;
      scoped.effect(() => () => { optionalRawPrompt = undefined; });
    });

    const { noteDeps } = registerNotesAndMindmapsHandlers(ctx, database);
    registerFilesAndMediaHandlers(ctx, database, filesService, noteDeps);
    registerBatchAndSearchHandlers(
      ctx,
      database,
      filesService,
      () => optionalLlm,
      () => embeddingModels,
    );
    registerTodoAndPomodoroHandlers(
      ctx,
      database,
      () =>
        (optionalRawPrompt
          ?? (typeof (optionalLlm as RawPromptLlm | undefined)?.callModel2RawPrompt === 'function'
            ? (optionalLlm as RawPromptLlm)
            : undefined)) as RawPromptLlm | undefined,
    );
  },
});
