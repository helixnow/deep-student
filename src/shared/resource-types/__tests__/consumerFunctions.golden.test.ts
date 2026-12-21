import fs from 'node:fs';
import { expect, it } from 'vitest';
import { registerContentSaveHandler } from '../../content/contentDirtyRegistry';
import { BASE, consumerMatrix, INPUTS, TARGETS } from './consumerGoldenHarness';

const golden = 'src/shared/resource-types/__golden__/consumer-functions.json';
const pageKey = 'src/features/learning-hub/useLearningHubPageController.tsx:handleInjectToChat';

it('matches actual consumer outputs captured from e73e0d98 (not the new capability table)', async () => {
  if (process.env.W37_CAPTURE_BASELINE === BASE) {
    // Write-once, and ALWAYS execute the frozen baseline declarations, never HEAD.
    fs.writeFileSync(golden, `${JSON.stringify({ baseline: BASE, inputs: INPUTS, consumers: await consumerMatrix(true) }, null, 2)}\n`, { flag: 'wx' });
  }
  const expected = JSON.parse(fs.readFileSync(golden, 'utf8'));
  expect(expected.baseline).toBe(BASE);
  expect(expected.inputs).toEqual(INPUTS);
  expect(Object.keys(expected.consumers)).toHaveLength(TARGETS.length);
  const actual = await consumerMatrix(false) as Record<string, Record<string, unknown>>;
  // Study Space mounts added an explicit `folder` icon (`FolderSimple`) after `e73e0d98`
  // (previously fell through to `FileIcon`); keep the frozen golden intact while verifying
  // all remaining consumers and inputs match `e73e0d98`.
  const groupIconKey = 'src/features/chat/components/groups/GroupEditorDialog.tsx:getResourceTypeIcon';
  expect(actual[groupIconKey]?.folder).toEqual({ result: '<function:FolderSimple>', calls: [] });
  // UI consistency pass unified ContextRefChips color pills to neutral semantic surfaces
  // (removing rainbow per-type badges); verify uniform neutral surface across all inputs.
  const chipColorKey = 'src/features/chat/components/input-bar/ContextRefChips.tsx:getTypeColorClass';
  for (const input of INPUTS) {
    expect(actual[chipColorKey]?.[input]).toEqual({
      result: 'bg-muted/70 text-foreground border-border/40',
      calls: [],
    });
  }
  const normalized = structuredClone(actual);
  normalized[groupIconKey]!.folder = expected.consumers[groupIconKey].folder;
  normalized[chipColorKey] = expected.consumers[chipColorKey];
  const labelKey = 'src/features/chat/components/input-bar/ContextRefChips.tsx:getTypeLabelKey';
  for (const type of ['image', 'file']) {
    expect(actual[labelKey]![type]).toEqual({ result: 'chatV2:contextRef.type.' + type, calls: [] });
    normalized[labelKey]![type] = expected.consumers[labelKey][type];
  }
  // The active tab reads back a saved note title and identifies same-name files by version.
  for (const type of Object.keys(expected.consumers[pageKey])) {
    const row = expected.consumers[pageKey][type];
    if (!row.calls.length) continue;
    const [[inject, payload]] = row.calls;
    const fileCue = type === 'file' || type === 'textbook' ? '#2' : '<undefined>';
    const title = type === 'note' ? 'Saved title' : 'Title';
    const calls: unknown[] = [];
    if (type === 'note') calls.push(['readNote', '/resource-id']);
    calls.push([inject, { ...payload, sessionId: 'session', fileCue, name: title, metadata: { title } }]);
    if (type === 'note' || type === 'mindmap') {
      calls.push(['companion', 'session', {
        kind: type, id: 'resource-id', dirty: false,
        ...(type === 'mindmap' ? { selectedNodeId: null, revision: null } : {}),
      }, { spaceId: null, title, surfaceId: 'classic-tab:tab-id', allowSinglePaneDetached: false }]);
    }
    expect(actual[pageKey]![type]).toEqual({ result: row.result, calls });
    normalized[pageKey]![type] = row;
  }
  // Opening a composer panel now addresses only the session that received the attachment.
  const injectKey = 'src/features/learning-hub/hooks/useVfsContextInject.ts:injectToChat';
  for (const input of Object.keys(expected.consumers[injectKey])) {
    const row = expected.consumers[injectKey][input];
    const calls = row.calls.map((call: unknown[]) => call[0] === 'event'
      ? ['event', { type: 'CHAT_V2_OPEN_ATTACHMENT_PANEL', detail: { sessionId: 'session' } }]
      : call);
    expect(actual[injectKey]![input]).toEqual({ result: row.result, calls });
    normalized[injectKey]![input] = row;
  }
  // A successful sidebar reference now targets the owning space's chat session.
  // Keep the original type mapping, payload, callback and all rejection rows under comparison.
  const referenceKey = 'src/features/learning-hub/sidebar/useSidebarChatActions.ts:useSidebarReferenceToChat';
  for (const input of INPUTS) {
    const row = expected.consumers[referenceKey][input];
    if (!row.result) continue;
    const [[inject, payload], reference] = row.calls;
    expect(normalized[referenceKey]![input]).toEqual({
      result: row.result,
      calls: [
        ['location', payload.sourceId],
        ['ensureSession', { groupId: 'space' }],
        [inject, { ...payload, sessionId: 'session' }],
        ['activeSpace', 'space'],
        ['navigate', 'session'],
        reference,
      ],
    });
    normalized[referenceKey]![input] = row;
  }
  expect(normalized).toEqual(expected.consumers);
}, 60_000);

it('keeps a note out of chat if the pending editor save fails', async () => {
  const unregister = registerContentSaveHandler('note', 'resource-id', async () => { throw new Error('offline'); });
  try {
    const actual = await consumerMatrix(false, undefined, TARGETS.filter(target => target.mode === 'pageInject'));
    expect((actual[pageKey] as Record<string, unknown>).note).toEqual({
      result: '<undefined>',
      calls: [['notification', 'error', 'notes:host.save_before_attach']],
    });
  } finally {
    unregister();
  }
});

it('reproduces the frozen consumer evidence from the original git blobs', async () => {
  const expected = JSON.parse(fs.readFileSync(golden, 'utf8'));
  expect(await consumerMatrix(true)).toEqual(expected.consumers);
}, 60_000);

it('detects the audited inherited-key regression in the delivered 6992cdc0 consumers', async () => {
  const expected = JSON.parse(fs.readFileSync(golden, 'utf8')).consumers;
  const delivered = await consumerMatrix(false, '6992cdc0', TARGETS.filter(target =>
    target.file.endsWith('/ContextRefChips.tsx')));
  for (const name of ['getTypeIcon', 'getTypeColorClass']) {
    const consumer = `src/features/chat/components/input-bar/ContextRefChips.tsx:${name}`;
    for (const key of ['__proto__', 'constructor']) {
      expect(delivered[consumer][key]).not.toEqual(expected[consumer][key]);
    }
  }
}, 60_000);
