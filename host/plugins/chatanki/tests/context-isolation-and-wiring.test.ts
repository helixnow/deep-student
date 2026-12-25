import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type {
  ToolExecutionContext, TransformSandboxBackend, TransformSandboxProcess,
} from '../api.ts';
import { ChatAnkiApkgError } from '../api.ts';
import desktopChatAnki from '../index.ts';
import mobileChatAnki from '../mobile.ts';
import { setTransformFs, transformFs } from '../src/transform-script-fs.ts';
import { nodeTransformFs } from '../src/transform-script-fs.node.ts';
import { ChatBlockStoreDouble } from './chat-block-double.ts';
import { CardStoreDouble } from './chatanki-card-double.ts';
import { PreferenceMemoryDouble } from './preference-memory-double.ts';

function sandboxWritingOutput(): TransformSandboxBackend {
  return {
    capability: async () => ({ available: true }),
    contract: () => ({ backend: 'test-process', shellKind: 'posix_sh', outputEncoding: 'utf-8' }),
    effectReport: () => ({
      backend: 'test-process', shellKind: 'posix_sh', outputEncoding: 'utf-8',
      enforced: true, networkEnforced: true, processGroupIsolated: true,
      cpuTimeLimitSeconds: 130, fileSizeLimitBytes: 4 * 1024 ** 3, activeProcessLimit: 128,
      readableRoots: 1, writableRoots: 1, protectedReadRoots: 0, protectedWriteRoots: 0,
    }),
    spawn: async (request): Promise<TransformSandboxProcess> => {
      writeFileSync(request.env.CHATANKI_OUTPUT!, '{"cards":[]}');
      return {
        pid: 42,
        stdout: null,
        stderr: null,
        wait: async () => 0,
        terminateProcessGroup: async () => undefined,
        cleanupFinishedProcessGroup: async () => undefined,
        cleanupResources: async () => undefined,
      };
    },
  };
}

function minimalContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: 'sess-iso',
    messageId: 'msg-iso',
    blockId: 'blk-iso',
    emitToolCallStart: () => undefined,
    emitToolCallEnd: () => undefined,
    emitToolCallError: () => undefined,
    saveToolBlock: () => undefined,
    warn: () => undefined,
    ...overrides,
  };
}

describe('chatanki context isolation & direct host-service hydration', () => {
  it('scopes transformFs per plugin instance so booting/disposing mobile host does not clobber desktop host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chatanki-iso-'));
    const sandbox = sandboxWritingOutput();
    const desktopHost = await createTestHost({
      plugins: [desktopChatAnki],
      provide: { settings: {}, review: {}, llm: {}, anki: {}, agentTransformSandbox: sandbox },
    });
    const mobileHost = await createTestHost({
      plugins: [mobileChatAnki],
      provide: { settings: {}, review: {}, llm: {}, anki: {}, agentTransformSandbox: sandbox },
    });
    try {
      const cards = new CardStoreDouble();
      cards.seedDocument('doc-iso', 'sess-iso');

      // Mobile host has no filesystem port → fails closed with interpreter_unavailable.
      const mobileResult = await mobileHost.ctx.chatankiTools.execute({
        id: 'call-mobile',
        name: 'chatanki_transform',
        arguments: {
          documentId: 'doc-iso',
          transform: { script: { language: 'node', code: 'process.exit(0)' } },
        },
      }, minimalContext({ cards, transformTempRoot: dir }));
      expect(mobileResult.success).toBe(true);
      expect(mobileResult.output).toMatchObject({ status: 'rejected', error: 'interpreter_unavailable' });

      // Disposing mobileHost must NOT clear desktopHost's scoped transformFs.
      await mobileHost.dispose();

      const desktopResult = await desktopHost.ctx.chatankiTools.execute({
        id: 'call-desktop',
        name: 'chatanki_transform',
        arguments: {
          documentId: 'doc-iso',
          transform: { script: { language: 'node', code: 'process.exit(0)' } },
        },
      }, minimalContext({ cards, transformTempRoot: dir }));
      expect(desktopResult.success).toBe(true);
      expect(desktopResult.output).toMatchObject({ status: 'ok' });
    } finally {
      await desktopHost.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hydrates chatBlocks and settings directly from host services without reverse-proxying through anki', async () => {
    const storedSettings = new Map<string, string>([
      ['anki_connect_default_deck', 'DirectDeck'],
      ['anki_connect_default_model', 'DirectModel'],
    ]);
    const host = await createTestHost({
      plugins: [desktopChatAnki],
      provide: {
        settings: {
          get: (key: string) => storedSettings.get(key) ?? null,
          save: (key: string, value: string) => { storedSettings.set(key, value); },
        },
        review: {},
        llm: {},
        // Minimal anki without chatBlocks or settings reverse-proxies.
        anki: {
          saveJsonFile: async (_content: string, suggestedName: string) => `/tmp/${suggestedName}`,
        },
      },
    });
    try {
      const cards = new CardStoreDouble();
      const taskId = cards.seedDocument('doc-direct', 'sess-iso');
      cards.insertCard({
        id: 'card-direct', task_id: taskId, front: 'Q', back: 'A', text: null, tags: [], images: [],
        is_error_card: false, error_content: null,
        created_at: '2026-08-24T00:00:00Z', updated_at: '2026-08-24T00:00:00Z',
        extra_fields: {}, template_id: null,
      }, 'doc-direct');

      const result = await host.ctx.chatankiTools.execute({
        id: 'call-export-direct',
        name: 'chatanki_export',
        arguments: { documentId: 'doc-direct', format: 'json' },
      }, minimalContext({ cards }));
      expect(result.success, result.error).toBe(true);
      expect(result.output).toMatchObject({
        status: 'ok',
        deckName: 'DirectDeck',
        noteType: 'DirectModel',
        path: '/tmp/DirectDeck_chatanki_cards.json',
      });
    } finally {
      await host.dispose();
    }
  });

  it('mobileHost stays fail-closed even when global setTransformFs(nodeTransformFs) is active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chatanki-iso-mobile-'));
    const sandbox = sandboxWritingOutput();
    const previousFs = transformFs();
    let mobileHost: Awaited<ReturnType<typeof createTestHost>> | null = null;
    try {
      setTransformFs(nodeTransformFs);
      mobileHost = await createTestHost({
        plugins: [mobileChatAnki],
        provide: { settings: {}, review: {}, llm: {}, anki: {}, agentTransformSandbox: sandbox },
      });
      const cards = new CardStoreDouble();
      cards.seedDocument('doc-mobile-global', 'sess-iso');

      const mobileResult = await mobileHost.ctx.chatankiTools.execute({
        id: 'call-mobile-global',
        name: 'chatanki_transform',
        arguments: {
          documentId: 'doc-mobile-global',
          transform: { script: { language: 'node', code: 'process.exit(0)' } },
        },
      }, minimalContext({ cards, transformTempRoot: dir }));
      expect(mobileResult.success).toBe(true);
      expect(mobileResult.output).toMatchObject({ status: 'rejected', error: 'interpreter_unavailable' });
    } finally {
      await mobileHost?.dispose();
      setTransformFs(previousFs);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to anki.settings when host settings has no store methods and also accepts legacy getSetting/saveSetting', async () => {
    const fallbackValues = new Map<string, string>([
      ['anki_connect_default_deck', 'FallbackDeck'],
      ['anki_connect_default_model', 'FallbackModel'],
    ]);
    const fallbackHost = await createTestHost({
      plugins: [desktopChatAnki],
      provide: {
        settings: {},
        review: {},
        llm: {},
        anki: {
          settings: {
            getSetting: (key: string) => fallbackValues.get(key) ?? null,
            saveSetting: (key: string, value: string) => { fallbackValues.set(key, value); },
          },
          saveJsonFile: async (_content: string, suggestedName: string) => `/tmp/${suggestedName}`,
        },
      },
    });
    const legacyValues = new Map<string, string>([
      ['anki_connect_default_deck', 'LegacyHostDeck'],
      ['anki_connect_default_model', 'LegacyHostModel'],
    ]);
    const legacyHost = await createTestHost({
      plugins: [desktopChatAnki],
      provide: {
        settings: {
          getSetting: (key: string) => legacyValues.get(key) ?? null,
          saveSetting: (key: string, value: string) => { legacyValues.set(key, value); },
        },
        review: {},
        llm: {},
        anki: {
          saveJsonFile: async (_content: string, suggestedName: string) => `/tmp/${suggestedName}`,
        },
      },
    });
    try {
      const cards = new CardStoreDouble();
      const taskId = cards.seedDocument('doc-fallback', 'sess-iso');
      cards.insertCard({
        id: 'card-fallback', task_id: taskId, front: 'Q', back: 'A', text: null, tags: [], images: [],
        is_error_card: false, error_content: null,
        created_at: '2026-08-24T00:00:00Z', updated_at: '2026-08-24T00:00:00Z',
        extra_fields: {}, template_id: null,
      }, 'doc-fallback');

      const fallbackResult = await fallbackHost.ctx.chatankiTools.execute({
        id: 'call-export-fallback',
        name: 'chatanki_export',
        arguments: { documentId: 'doc-fallback', format: 'json' },
      }, minimalContext({ cards }));
      expect(fallbackResult.success, fallbackResult.error).toBe(true);
      expect(fallbackResult.output).toMatchObject({
        status: 'ok',
        deckName: 'FallbackDeck',
        noteType: 'FallbackModel',
        path: '/tmp/FallbackDeck_chatanki_cards.json',
      });

      const legacyResult = await legacyHost.ctx.chatankiTools.execute({
        id: 'call-export-legacy',
        name: 'chatanki_export',
        arguments: { documentId: 'doc-fallback', format: 'json' },
      }, minimalContext({ cards }));
      expect(legacyResult.success, legacyResult.error).toBe(true);
      expect(legacyResult.output).toMatchObject({
        status: 'ok',
        deckName: 'LegacyHostDeck',
        noteType: 'LegacyHostModel',
        path: '/tmp/LegacyHostDeck_chatanki_cards.json',
      });
    } finally {
      await fallbackHost.dispose();
      await legacyHost.dispose();
    }
  });

  it('hydrates settings as null (fail-closed) when host settings is empty and anki.settings is absent', async () => {
    const host = await createTestHost({
      plugins: [desktopChatAnki],
      provide: {
        settings: {},
        review: {},
        llm: {},
        anki: {
          templates: {
            list: () => [],
            importBuiltinTemplatesIfEmpty: () => 0,
          },
        },
      },
    });
    try {
      // template-executor.ts checks `if (ctx.templates && ctx.settings)` and must fail closed when settings is null.
      const listResult = await host.ctx.chatankiTools.execute({
        id: 'call-template-list-no-settings',
        name: 'template_list',
        arguments: {},
      }, minimalContext());
      expect(listResult.success).toBe(false);
      expect(listResult.error).toBe('数据库不可用，请稍后重试或检查应用状态');

      // mutation-executor.ts skips preference persistence cleanly when hydrated.settings is null
      // instead of calling a throwing settings wrapper.
      const cards = new CardStoreDouble();
      const taskId = cards.seedDocument('doc-no-settings', 'sess-iso');
      cards.insertCard({
        id: 'card-no-settings', task_id: taskId, front: 'Original Q', back: 'A', text: null, tags: [], images: [],
        is_error_card: false, error_content: null,
        created_at: '2026-08-24T00:00:00Z', updated_at: '2026-08-24T00:00:00Z',
        extra_fields: {}, template_id: null,
      }, 'doc-no-settings');
      const blocks = new ChatBlockStoreDouble();
      blocks.seedAnkiCardsBlock('blk-iso', 'sess-iso', 'doc-no-settings');
      const warnings: string[] = [];
      const updateResult = await host.ctx.chatankiTools.execute({
        id: 'call-update-no-settings',
        name: 'chatanki_update_card',
        arguments: {
          cardId: 'card-no-settings',
          expectedVersion: '2026-08-24T00:00:00Z',
          patch: { front: 'Updated Q' },
        },
      }, minimalContext({
        cards,
        documents: cards,
        chatBlocks: blocks,
        preferenceMemory: new PreferenceMemoryDouble(),
        warn: (message) => { warnings.push(message); },
      }));
      expect(updateResult.success, updateResult.error).toBe(true);
      expect(warnings).toContain(
        '[ChatAnkiToolExecutor] preference observation skipped:'
        + ' F4 settings or L16 anki_preference_memory service is not available',
      );
    } finally {
      await host.dispose();
    }
  });

  it('publishes ChatAnkiApkgError cleanly from chatanki/api.ts after removing apkg-port.ts', () => {
    const err = new ChatAnkiApkgError('NotFound', 'apkg_not_found', 'missing');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ChatAnkiApkgError');
    expect(err.type).toBe('NotFound');
    expect(err.errorCode).toBe('apkg_not_found');
    expect(err.message).toBe('missing');
  });
});
