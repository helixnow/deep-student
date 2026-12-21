import { describe, expect, it, vi } from 'vitest';
import { resolveFollowupKeyMode, StreamingFollowupController } from '../streamingInputQueueSteer';

describe('follow-up queue ordering', () => {
  it('reserves the next turn for an explicit promotion even when automatic draining is enabled', async () => {
    const send = vi.fn();
    const controller = new StreamingFollowupController({ onSendTurn: send, onAnswerAsk: vi.fn() });
    controller.beginTurn();
    const waiting = controller.enqueue({ text: 'oldest' });
    const urgent = controller.enqueue({ text: 'correction' });
    const promotion = controller.promoteQueuedItemToSteer(urgent.id);
    expect(await controller.promoteQueuedItemToSteer(urgent.id)).toEqual({ routedTo: 'ignored' });
    await controller.onTurnSettled();
    await expect(promotion).resolves.toEqual({ routedTo: 'steered' });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'correction', mode: 'steer', fromQueueId: urgent.id,
    }));
    expect(controller.getSnapshot().queuedItems).toEqual([waiting]);
    await controller.onTurnSettled();
    expect(send.mock.calls.map(([turn]) => turn.text)).toEqual(['correction', 'oldest']);
  });

  it('returns a promoted item with its original ID, materials and position on repeated failure', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('still offline'));
    const controller = new StreamingFollowupController({ onSendTurn: send, onAnswerAsk: vi.fn() });
    const before = controller.enqueue({ text: 'before' });
    const item = controller.enqueue({ text: 'file', attachments: ['image.png'], skillIds: [7] });
    const after = controller.enqueue({ text: 'after' });
    for (const reason of ['offline', 'still offline']) {
      await expect(controller.promoteQueuedItemToSteer(item.id)).rejects.toThrow(reason);
      expect(controller.getSnapshot()).toMatchObject({ isStreaming: false, queuedItems: [before, item, after] });
    }
    await expect(controller.promoteQueuedItemToSteer(item.id)).resolves.toEqual({ routedTo: 'steered' });
    expect(send).toHaveBeenLastCalledWith({
      text: 'file', attachments: ['image.png'], skillIds: [7], mode: 'steer', fromQueueId: item.id,
    });
    expect(controller.getSnapshot().queuedItems).toEqual([before, after]);
  });

  it('does not inject a previously queued message into a new pending question', async () => {
    const answer = vi.fn();
    const controller = new StreamingFollowupController({ onSendTurn: vi.fn(), onAnswerAsk: answer });
    const item = controller.enqueue({ text: 'older text' });
    controller.setPendingAsk(true);
    await expect(controller.promoteQueuedItemToSteer(item.id)).resolves.toEqual({ routedTo: 'ignored' });
    expect(answer).not.toHaveBeenCalled();
    expect(controller.getSnapshot().queuedItems).toEqual([item]);
    await controller.submit({ text: 'answer' });
    expect(answer).toHaveBeenCalledExactlyOnceWith('answer');
  });

  it('leaves a new active turn alone when an already settled delivery receives a late rejection', async () => {
    let reject!: (error: Error) => void;
    const send = vi.fn().mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    const controller = new StreamingFollowupController({ onSendTurn: send, onAnswerAsk: vi.fn() });
    controller.enqueue({ text: 'accepted' });
    controller.enqueue({ text: 'new active' });
    const first = controller.drainQueue();
    await controller.onTurnSettled();
    reject(new Error('reply lost'));
    await expect(first).resolves.toBe(true);
    expect(controller.getSnapshot()).toMatchObject({ isStreaming: true, queuedItems: [] });
    expect(send.mock.calls.map(([turn]) => turn.text)).toEqual(['accepted', 'new active']);
  });

  it('only interrupts the same turn once for two rapid corrections', async () => {
    const abort = vi.fn();
    const controller = new StreamingFollowupController({ onSendTurn: vi.fn(), onAnswerAsk: vi.fn(), onAbortCurrentTurn: abort });
    controller.beginTurn();
    const first = controller.submit({ text: 'first', mode: 'steer' });
    const second = controller.submit({ text: 'second', mode: 'steer' });
    await controller.onTurnSettled();
    expect((await first).routedTo).toBe('steered');
    expect((await second).routedTo).toBe('enqueued');
    expect(abort).toHaveBeenCalledExactlyOnceWith('steer');
  });

  it.each([{ keyCode: 229 }, { which: 229 }, { repeat: true }])('ignores confirmation and repeat Enter %j', signal => {
    const event = { key: 'Enter', ctrlKey: true, ...signal };
    expect(resolveFollowupKeyMode(event)).toBeNull();
  });
});
