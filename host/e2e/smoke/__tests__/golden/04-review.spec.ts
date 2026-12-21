/**
 * Golden path ④: two flashcards created and queued for FSRS review, one review session completed in the
 * flashcards app (show answer, rate "Good"), and the review log persisted in mistakes.db.
 *
 * Cards are created through the same commands the app's card-saving flows use
 * (`src/features/mindmap/utils/saveReciteMissCards.ts`: save_anki_cards → fsrs_enqueue_cards); the review
 * itself is done in the UI.
 */
import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { launchApp, type LaunchedApp } from '../support/app.ts';
import { activeSlotDir, query } from '../support/db.ts';
import { collectHealth, describeFailures } from '../support/diagnostics.ts';
import { dismissWelcome, passFirstRun, waitForBridge } from '../support/onboarding.ts';
import { openDockApp } from '../support/renderer.ts';

const CARDS = [
  { front: 'SMOKE 正面一', back: 'SMOKE 背面一' },
  { front: 'SMOKE 正面二', back: 'SMOKE 背面二' },
];

interface CardState { id: string; ankiCardId: string; state: number; reps: number; lastReviewMs: number | null }

const focused = (page: Page) => page.locator('[data-wb-window][data-focused="true"]');

test.describe.serial('④ flashcard review', () => {
  let app: LaunchedApp;
  let cardIds: string[] = [];

  test.beforeAll(async () => {
    app = await launchApp({ label: 'review' });
    await waitForBridge(app.page);
    await app.call('plugin:host|status', {}, 90_000);
    await passFirstRun(app.page);
  });
  test.afterAll(async () => {
    await app?.close();
  });

  test('cards are saved and queued for review', async () => {
    await app.mark('review-seed');
    const saved = await app.call<{ savedIds: string[]; failed: unknown[] }>('save_anki_cards', {
      request: {
        document_id: 'w12-smoke', options: null,
        cards: CARDS.map(({ front, back }) => ({ id: null, front, back, text: null, tags: ['w12'], images: [], fields: { Front: front, Back: back }, template_id: null })),
      },
    });
    expect(saved.failed).toEqual([]);
    expect(saved.savedIds).toHaveLength(CARDS.length);
    cardIds = saved.savedIds;
    const queued = await app.call<{ enqueued: number }>('fsrs_enqueue_cards', { ankiCardIds: cardIds });
    expect(queued.enqueued).toBe(CARDS.length);
    const due = await app.call<CardState[]>('fsrs_get_due', { limit: 50 });
    expect(due.map((d) => d.ankiCardId).sort()).toEqual([...cardIds].sort());
    expect(describeFailures(collectHealth(app, ['review-seed']))).toBe('');
  });

  async function rateEachCard(previousRatings: number) {
    const { page } = app;
    const win = focused(page);
    for (let i = 0; i < CARDS.length; i += 1) {
      const front = win.getByText(/SMOKE 正面[一二]/).first();
      await expect(front).toBeVisible();
      const shown = (await front.innerText()).trim();
      await win.locator('.wb-fc-show-answer').click();
      const expected = CARDS.find((c) => c.front === shown);
      expect(expected).toBeDefined();
      await expect(win.getByText(expected!.back, { exact: true })).toBeVisible();
      // ReviewSessionScreen ignores pointer ratings within 280 ms of flipping (double-tap guard).
      await page.waitForTimeout(500);
      const good = win.getByRole('button', { name: '良好', exact: true });
      await expect(good).toHaveAttribute('data-rating', '3');
      await expect(good).toHaveAttribute('aria-keyshortcuts', '3 Space');
      await good.click();
      await expect.poll(() => query(join(activeSlotDir(app.dataDir), 'mistakes.db'), 'select id from fsrs_review_logs').length).toBe(previousRatings + i + 1);
      await expect(win.getByText(shown, { exact: true })).not.toBeVisible();
    }
  }

  test('a review session in the flashcards app rates every due card', async () => {
    const { page } = app;
    await app.mark('review-session');
    await openDockApp(page, 'flashcards');
    const win = focused(page);
    await expect(win.getByRole('img', { name: '当前进度 0%', exact: true })).toBeVisible();
    await expect(win.getByText(`今天已评 0 次，当前待学 ${CARDS.length} 张`, { exact: true })).toBeVisible();
    await win.getByRole('button', { name: `开始学习 ${CARDS.length} 张`, exact: true }).click();
    await rateEachCard(0);
    // Good advances a new card to its ten-minute step, inside the default 15-minute learn-ahead window.
    await expect(win.getByText('稍后重现', { exact: true })).toBeVisible();
    expect(describeFailures(collectHealth(app, ['review-session']))).toBe('');
  });

  test('review logs and card states are persisted', async () => {
    const db = join(activeSlotDir(app.dataDir), 'mistakes.db');
    const logs = query<{ anki_card_id: string; rating: number; state_before: number; state_after: number; due_after_ms: number }>(db,
      'select anki_card_id, rating, state_before, state_after, due_after_ms from fsrs_review_logs order by created_at');
    expect(logs.map((l) => l.anki_card_id).sort()).toEqual([...cardIds].sort());
    for (const log of logs) {
      expect(log.rating).toBe(3);
      expect(log.state_before).toBe(0);
      expect(log.state_after).not.toBe(0);
      expect(log.due_after_ms).toBeGreaterThan(Date.now() - 60_000);
    }
    const states = query<{ anki_card_id: string; reps: number; last_review_ms: number | null }>(db,
      'select anki_card_id, reps, last_review_ms from fsrs_card_states');
    expect(states).toHaveLength(CARDS.length);
    for (const state of states) {
      expect(state.reps).toBe(1);
      expect(state.last_review_ms).not.toBeNull();
    }
    const stats = await app.call<Record<string, unknown>>('fsrs_get_review_statistics', {});
    test.info().annotations.push({ type: 'fsrs_get_review_statistics', description: JSON.stringify(stats).slice(0, 400) });
  });

  test('both learning cards complete their next step in the same session', async () => {
    await app.mark('review-learning-step');
    await rateEachCard(CARDS.length);
    const win = focused(app.page);
    await expect(win.getByText('本轮复习已完成', { exact: true })).toBeVisible();
    await expect(win.getByTestId('fc-session-recall-rate')).toHaveText('100%');
    await app.page.screenshot({ path: join(app.root, 'review-finished.png') });
    expect(describeFailures(collectHealth(app, ['review-learning-step']))).toBe('');
  });

  test('after relaunch both cards retain both ratings and neither card is due', async () => {
    const { root } = app;
    await app.close();
    app = await launchApp({ root });
    const { page } = app;
    await waitForBridge(page);
    await app.call('plugin:host|status', {}, 90_000);
    await app.mark('review-relaunch');
    await dismissWelcome(page);
    await openDockApp(page, 'flashcards');
    await expect(focused(page).getByText(`今天已评 ${CARDS.length * 2} 次，当前待学 0 张`, { exact: true })).toBeVisible();
    expect(await app.call<CardState[]>('fsrs_get_due', { limit: 50 })).toEqual([]);
    const db = join(activeSlotDir(app.dataDir), 'mistakes.db');
    const graduated = query<{ anki_card_id: string }>(db,
      'select anki_card_id from fsrs_card_states where state = 2 and reps = 2');
    expect(graduated.map((row) => row.anki_card_id).sort()).toEqual([...cardIds].sort());
    await page.screenshot({ path: join(root, 'review-relaunched.png') });
    expect(describeFailures(collectHealth(app, ['review-relaunch']))).toBe('');
  });
});
