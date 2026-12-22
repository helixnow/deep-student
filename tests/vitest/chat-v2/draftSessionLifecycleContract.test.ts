import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('hidden draft session lifecycle contract', () => {
  // The page and external entry points now share hidden draft persistence.
  const lifecycleSource = ['useSessionLifecycle.ts', 'ensureActiveChatSession.ts']
    .map(file => readFileSync(resolve(process.cwd(), 'src/features/chat/pages', file), 'utf-8'))
    .join('\n');
  const chatPageSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/pages/ChatV2Page.tsx'),
    'utf-8'
  );
  const repoSource = readFileSync(
    resolve(process.cwd(), 'host/plugins/chat/repository/sessions.ts'),
    'utf-8'
  );
  const sessionActionsSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/core/store/sessionActions.ts'),
    'utf-8'
  );
  // saveSession 实现已自 TauriAdapter.ts 拆至 tauri/sessionCommands.ts
  const tauriAdapterSource = [
    'src/features/chat/adapters/TauriAdapter.ts',
    'src/features/chat/adapters/tauri/sessionCommands.ts',
  ].map((p) => readFileSync(resolve(process.cwd(), p), 'utf-8')).join('\n');
  const restoreActionsSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/core/store/restoreActions.ts'),
    'utf-8'
  );
  const composerMigrationSource = readFileSync(
    resolve(process.cwd(), 'src/features/chat/core/store/composerStateMigration.ts'),
    'utf-8'
  );

  it('creates or reuses one hidden draft instead of inserting a blank session into the page list', () => {
    expect(lifecycleSource).toContain('getOrCreateHiddenDraftSession');
    expect(lifecycleSource).toContain('buildHiddenDraftSessionMetadata');
    expect(lifecycleSource).toContain('persistHiddenDraftSessionId');
    expect(lifecycleSource).not.toContain('Created new empty session on startup');
    expect(lifecycleSource).not.toContain('Auto-created session after deleting last one');
  });

  it('promotes the hidden draft when the first message appears', () => {
    expect(chatPageSource).toContain('promoteHiddenDraftSession(currentSessionId, initialState.sessionMetadata)');
    expect(chatPageSource).toContain('promoteHiddenDraftSession(currentSessionId, state.sessionMetadata)');
    expect(lifecycleSource).toContain('const promoteHiddenDraftSession = useCallback');
    expect(lifecycleSource).toContain('metadataPatch: { [DRAFT_SESSION_METADATA_KEY]: null }');
    expect(lifecycleSource).toContain('clearHiddenDraftSessionId(draftScope, sessionId)');
  });

  it('hides hidden draft sessions from backend list and count queries', () => {
    expect(repoSource).toContain("json_extract(metadata_json, '$.chatV2Draft.hidden')");
    expect(repoSource).toContain('VISIBLE_SESSION_FILTER');
  });

  it('keeps unsent input text attached to the reusable draft session', () => {
    expect(sessionActionsSource).toContain('setInputValue: (value: string)');
    expect(sessionActionsSource).toContain('scheduleAutoSaveIfReady()');
    expect(tauriAdapterSource).toContain('inputValue: state.inputValue || null');
    // inputValue 恢复逻辑已抽出为 composerStateMigration 纯函数
    expect(restoreActionsSource).toContain('normalizeRestoredComposerState(state)');
    expect(composerMigrationSource).toContain("record.inputValue === 'string' ? record.inputValue : ''");
  });

  it('routes left-sidebar ungrouped create actions into an ungrouped draft session', () => {
    expect(chatPageSource).toContain("void createSession(typeof groupId === 'string' && groupId.trim() ? groupId : undefined);");
  });
});
