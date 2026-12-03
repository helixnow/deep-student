import { describe, expect, it } from 'vitest';
import { toWireJson } from '../../../kernel/json.ts';
import type { AnkiCard, ToolExecutionContext } from '../api.ts';
import { CHATANKI_CARD_FIELD_LIMIT, convertCardForTool } from '../src/executor-args.ts';
import { executeChatAnkiGetCards } from '../src/get-cards-executor.ts';
import { ChatAnkiLibraryListExecutor } from '../src/library-list-executor.ts';
import {
  agentReviewChangedState, attachReviewStates, buildAgentReviewChangedPayload, chatankiLibraryReviewMutationConflictPayload,
  chatankiLibraryVersionConflictPayload, chatankiReviewMutationBlockedPayload,
  chatankiReviewMutationConflictPayload, chatankiReviewMutationOkPayload, convertLibraryRecordForTool,
  type AnkiLibraryCardRecord, type FsrsAgentReviewStateSnapshot,
} from '../src/library-output.ts';
import { CardStoreDouble } from './chatanki-card-double.ts';

function makeCard(id: string, front: string, back: string): AnkiCard {
  return {
    id, front, back, text: null, tags: [], images: [], task_id: 'task-1', is_error_card: false,
    error_content: null, created_at: '2026-08-24T00:00:00Z',
    updated_at: '2026-08-24T01:00:00Z', extra_fields: {}, template_id: null,
  };
}

function makeLibraryRecord(
  card: AnkiCard, documentId: string, sourceSessionId: string | null,
): AnkiLibraryCardRecord {
  return {
    libraryCard: {
      sourceSessionId: null,
      sourceRef: null,
      card,
      sourceType: 'document',
      sourceId: 'source-1',
      stateId: 'state-library',
      state: 2,
      dueMs: 1_725_000_000_000,
      suspended: false,
      enqueued: true,
      isDue: true,
    },
    locator: { documentId, sourceSessionId },
  };
}

function makeAgentReviewSnapshot(
  cardId: string, cardStateId: string, reviewVersion: number | bigint,
): FsrsAgentReviewStateSnapshot {
  return {
    ankiCardId: cardId,
    cardStateId,
    state: 2,
    suspended: false,
    dueMs: 1_725_000_000_000,
    lastReviewMs: 1_724_000_000_000,
    reviewVersion: BigInt(reviewVersion),
    latestReview: {
      logId: 'log-latest', rating: 3, reviewMs: 1_724_000_000_000, undoable: true,
    },
  };
}

describe('chatanki_executor.rs (library output and review payloads)', () => {
  it('reads the definition instead of a historical UUID through both card tools', async () => {
    const uuid = 'd24ddc5f-d0e4-4e42-b2e8-70779a9196de';
    const card = makeCard('imported-card', '<em>exemplar</em>', uuid);
    card.extra_fields = { Meaning: '<span>#NAME?</span>', dEfInItIoN: 'A typical&nbsp;or <b>excellent</b> example.' };
    const cards = new CardStoreDouble();
    const sessionId = 'session-reader';
    const documentId = 'imported-document';
    cards.seedDocument(documentId, sessionId, card.task_id);
    cards.insertCard(card);
    const { libraryCard: { card: content, ...state }, locator } = makeLibraryRecord(card, documentId, sessionId);
    const ctx: ToolExecutionContext = {
      sessionId, messageId: 'message', blockId: 'block', cards,
      emitToolCallStart() {}, emitToolCallEnd() {}, emitToolCallError() {}, saveToolBlock() {}, warn() {},
      libraryCards: { listAnkiAgentLibraryPage: () => ({
        items: [{ libraryCard: { ...content, ...state, sourceRef: null, dueMs: null }, locator }],
        page: 1, pageSize: 20, total: 1n,
      }) },
      libraryReviewStates: { getReviewStatesForLibrary: () => [] },
      reviewStates: { getReviewStatesForSession: () => [] },
    };
    const library = await new ChatAnkiLibraryListExecutor().execute({
      id: 'list', name: 'builtin-chatanki_list_library_cards', arguments: {},
    }, ctx);
    const document = await executeChatAnkiGetCards({
      id: 'get', name: 'builtin-chatanki_get_cards', arguments: { documentId },
    }, ctx);
    for (const result of [library, document]) {
      expect(result).toMatchObject({ success: true, output: { cards: [expect.objectContaining({
        id: card.id, front: 'exemplar', back: 'A typical or excellent example.',
      })] } });
    }
    expect(cards.getCardsForDocument(documentId)[0]?.back).toBe(uuid);
  });

  it('normalizes card formatting and entities while preserving comparisons, math, and cloze markers', () => {
    const card = makeCard('spark', '<div>spark <em>up</em></div> <p><i>verb</i><br />to <strong>ignite</strong></p>', '<b>#REF!</b>');
    const math = String.raw`$x<b>y$ $$x &amp; y$$ \(x < 5\)`;
    card.text = `{{c1::<u>ignite</u>::hint}}. ${math}`;
    card.extra_fields = {
      Definition: '&nbsp;#NAME?&nbsp;', Meaning: '<span style="color: black">#VALUE!</span>',
      Answer: '&#35;DIV/0!', Translation: '#N/A',
      Example: `A <span title="x > 5">spark</span>&apos;s heat &#x27;can&#39; &quot;ignite&quot; &amp; x &lt; 5 &gt; 1.`,
      Comparison: 'x < 5 and x > 1',
    };
    const example = `A spark's heat 'can' "ignite" & x < 5 > 1.`;
    expect(convertCardForTool(card, 1)).toMatchObject({
      front: 'spark up\nverb\nto ignite', back: '#REF!', text: `{{c1::ignite::hint}}. ${math}`,
      extraFields: { Example: example, Comparison: 'x < 5 and x > 1' },
    });
    expect(convertCardForTool(card, 1).extraFields).toEqual({
      Definition: ' #NAME? ', Meaning: '#VALUE!', Answer: '#DIV/0!', Translation: '#N/A',
      Example: example, Comparison: 'x < 5 and x > 1',
    });
    expect(convertCardForTool({ ...card, back: '<style>.x{}</style><script>hidden()</script>',
      extra_fields: { Definition: '#N/A', Example: example } }, 1).back).toBe('#N/A');
  });

  it('uses a Detail field for empty backs and preserves existing answers', () => {
    const card = makeCard('card', 'exemplar', '');
    card.extra_fields = { Term: 'exemplar', Link: 'https://example.com', Rank: '456', Detail: 'A representative example' };
    expect(convertCardForTool(card, 1).back).toBe('A representative example');
    expect(convertCardForTool({ ...card, back: 'An existing answer' }, 1).back).toBe('An existing answer');
  });

  it('D3 keeps full-i64 review tokens in projections and events until the wire boundary', () => {
    for (const token of [9007199254740993n, 9223372036854774785n, 9223372036854775807n]) {
      const state = makeAgentReviewSnapshot('card-exact', 'state-exact', token);
      const record = makeLibraryRecord(makeCard('card-exact', 'front', 'back'), 'doc-exact', null);
      const library = convertLibraryRecordForTool(record, state);
      const ok = chatankiReviewMutationOkPayload('card-exact', state, true);
      const conflict = chatankiReviewMutationConflictPayload('card-exact', state);
      const event = buildAgentReviewChangedPayload('set_suspended', state, 'run-exact');
      expect((library.reviewState as FsrsAgentReviewStateSnapshot).reviewVersion).toBe(token);
      expect((ok.reviewState as FsrsAgentReviewStateSnapshot).reviewVersion).toBe(token);
      expect((conflict.current as FsrsAgentReviewStateSnapshot).reviewVersion).toBe(token);
      expect((event.cards as FsrsAgentReviewStateSnapshot[])[0]?.reviewVersion).toBe(token);
      const wire = JSON.parse(JSON.stringify(toWireJson({ library, ok, conflict, event })));
      expect(wire.library.reviewState.reviewVersion).toBe(Number(token));
      expect(wire.ok.reviewState.reviewVersion).toBe(Number(token));
      expect(wire.conflict.current.reviewVersion).toBe(Number(token));
      expect(wire.event.cards[0].reviewVersion).toBe(Number(token));
      expect(state.reviewVersion).toBe(token);
    }
  });

  it('test_chatanki_get_cards_attaches_review_state_or_null', () => {
    const cards = [
      convertCardForTool(makeCard('card-enqueued', 'front', 'back'), 1),
      convertCardForTool(makeCard('card-not-enqueued', 'front', 'back'), 2),
    ];
    attachReviewStates(cards, [
      makeAgentReviewSnapshot('card-enqueued', 'state-enqueued', 4),
    ]);
    const enqueued = cards[0]?.reviewState as FsrsAgentReviewStateSnapshot;
    expect(enqueued.cardStateId).toBe('state-enqueued');
    expect(enqueued.reviewVersion).toBe(4n);
    expect(enqueued.latestReview?.logId).toBe('log-latest');
    expect(cards[1]?.reviewState).toBeNull();
  });

  it('test_chatanki_library_card_output_includes_locator_versions_and_truncation', () => {
    const card = makeCard('card-library-output', 'x'.repeat(CHATANKI_CARD_FIELD_LIMIT + 1), 'back');
    const expectedVersion = card.updated_at;
    const record = makeLibraryRecord(card, 'doc-library-output', null);
    const reviewState = makeAgentReviewSnapshot(
      'card-library-output', 'state-library-output', 17,
    );
    const output = convertLibraryRecordForTool(record, reviewState);

    expect(output.documentId).toBe('doc-library-output');
    expect(output.version).toBe(expectedVersion);
    expect(output.updatedAt).toBe(expectedVersion);
    expect((output.reviewState as FsrsAgentReviewStateSnapshot).reviewVersion).toBe(17n);
    expect((output.reviewState as FsrsAgentReviewStateSnapshot).latestReview?.logId)
      .toBe('log-latest');
    expect(output.enqueued).toBe(true);
    expect(output.isDue).toBe(true);
    expect(output.truncated).toBe(true);
    expect(output.ratingAvailableToAgent).toBe(false);
    expect([...(output.front as string)].length).toBe(CHATANKI_CARD_FIELD_LIMIT);

    const withoutState = convertLibraryRecordForTool(record, null);
    expect(withoutState.reviewState).toBeNull();
  });

  it('test_chatanki_library_conflicts_route_refresh_to_library_tool', () => {
    const record = makeLibraryRecord(
      makeCard('card-conflict', 'front', 'back'), 'doc-conflict', 'session-source',
    );
    const reviewState = makeAgentReviewSnapshot('card-conflict', 'state-conflict', 23);
    const content = chatankiLibraryVersionConflictPayload(record, reviewState, 'version_conflict');
    expect(content.status).toBe('conflict');
    const current = content.current as Record<string, unknown>;
    expect(current.documentId).toBe('doc-conflict');
    expect((current.reviewState as FsrsAgentReviewStateSnapshot).reviewVersion).toBe(23n);
    expect(String(content.guidance)).toContain('builtin-chatanki_list_library_cards');

    const review = chatankiLibraryReviewMutationConflictPayload('card-conflict', reviewState);
    expect(review.error).toBe('review_state_conflict');
    expect(String(review.guidance)).toContain('builtin-chatanki_list_library_cards');
  });

  it('test_chatanki_agent_review_outcomes_and_event_payload_contract', () => {
    const state = makeAgentReviewSnapshot('card-review', 'state-review', 9);
    const ok = chatankiReviewMutationOkPayload('card-review', state, true);
    expect(ok.status).toBe('ok');
    expect(ok.changed).toBe(true);
    expect((ok.reviewState as FsrsAgentReviewStateSnapshot).reviewVersion).toBe(9n);

    const conflict = chatankiReviewMutationConflictPayload('card-review', state);
    expect(conflict.status).toBe('conflict');
    expect(conflict.error).toBe('review_state_conflict');
    expect((conflict.current as FsrsAgentReviewStateSnapshot).cardStateId).toBe('state-review');
    expect(conflict.mutationApplied).toBe(false);

    const blocked = chatankiReviewMutationBlockedPayload(
      'card-review', 'diagnostic_card', state,
    );
    expect(blocked.status).toBe('blocked');
    expect(blocked.error).toBe('diagnostic_card');
    expect(blocked.retryable).toBe(false);

    const changed = { status: 'updated' as const, state, changed: true };
    const noop = { status: 'updated' as const, state, changed: false };
    const stale = { status: 'conflict' as const, current: state };
    expect(agentReviewChangedState(changed)).not.toBeNull();
    expect(agentReviewChangedState(noop)).toBeNull();
    expect(agentReviewChangedState(stale)).toBeNull();

    const event = buildAgentReviewChangedPayload('set_suspended', state, 'run-review');
    expect(event).toEqual({
      source: 'agent',
      action: 'set_suspended',
      entityIds: ['card-review'],
      cardStateIds: ['state-review'],
      cards: [{
        ankiCardId: 'card-review',
        cardStateId: 'state-review',
        state: 2,
        suspended: false,
        dueMs: 1_725_000_000_000,
        lastReviewMs: 1_724_000_000_000,
        reviewVersion: 9n,
        latestReview: {
          logId: 'log-latest',
          rating: 3,
          reviewMs: 1_724_000_000_000,
          undoable: true,
        },
      }],
      runId: 'run-review',
    });
  });
});
