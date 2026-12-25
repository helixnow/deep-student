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
import { CardStoreDouble } from './chatanki-card-double.ts';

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

  it('publishes ChatAnkiApkgError cleanly from chatanki/api.ts after removing apkg-port.ts', () => {
    const err = new ChatAnkiApkgError('NotFound', 'apkg_not_found', 'missing');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ChatAnkiApkgError');
    expect(err.type).toBe('NotFound');
    expect(err.errorCode).toBe('apkg_not_found');
    expect(err.message).toBe('missing');
  });
});
