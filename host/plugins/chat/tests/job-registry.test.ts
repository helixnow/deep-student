import { describe, expect, it, vi } from 'vitest';
import { JobRegistry } from '../src/job-registry.ts';
import { ChatV2State } from '../src/state.ts';

describe('session job output', () => {
  it('lets independent observers replay the same ring without moving the model cursor', () => {
    const jobs = new JobRegistry();
    const job = jobs.forSession('parent').start('shell', { capacity: 10 });
    expect(jobs.forSession('other').get(job.id)).toBeUndefined();
    expect(new JobRegistry().forSession('parent').get(job.id)).toBeUndefined();
    expect(jobs.forSession('parent').get(job.id)).toBe(job);
    job.append('a💡');
    const observer = job.readAt(0);
    expect(observer).toEqual({ status: 'running', output: 'a💡', cursor: 5, dropped: 0 });
    expect(job.read()).toEqual(observer);
    job.append('中文bc');
    expect(job.readAt(observer.cursor)).toMatchObject({ output: '中文bc', dropped: 0, cursor: 13 });
    expect(job.readAt(0)).toMatchObject({ output: '中文bc', dropped: 5 });
    expect(job.read().output).toBe('中文bc');
    expect(job.read().output).toBe('');
    expect(job.readAt(6)).toMatchObject({ output: '文bc', dropped: 2 });
    expect(() => job.readAt(-1)).toThrow(RangeError);
    expect(() => job.readAt(14)).toThrow(RangeError);
    expect(() => job.readAt(NaN)).toThrow(RangeError);
    job.append('🙂'.repeat(1000) + 'x');
    expect(job.read()).toMatchObject({ output: '🙂🙂x', dropped: 3992 });
  });

  it('preserves the absolute offsets across repeated wraps and stale reads', () => {
    const job = new JobRegistry().forSession('one').start('shell', { capacity: 19 });
    let output = '';
    let cursor = 0;
    for (let i = 0; i < 1000; i++) {
      const chunk = 'abcdef'.slice(0, i % 7);
      job.append(chunk);
      output += chunk;
      expect(job.readAt(0).output).toBe(output.slice(-19));
      if (i % 9 === 0) {
        const start = Math.max(cursor, output.length - 19);
        expect(job.read()).toMatchObject({ output: output.slice(start), cursor: output.length, dropped: start - cursor });
        cursor = output.length;
      }
    }
  });

  it('advances only over delivered UTF-8 bytes when a JSON page ends beside a multibyte character', () => {
    const job = new JobRegistry().forSession('owner').start('shell', { capacity: 9 });
    job.append('old\0💡中2');
    expect(job.read(6)).toMatchObject({ output: '\0', dropped: 3, cursor: 4, has_more: true });
    job.append('xy');
    expect(job.read(6)).toMatchObject({ output: '中2xy', dropped: 4, cursor: 14 });
    expect(job.read().output).toBe('');
    expect(job.readAt(0)).toMatchObject({ output: '中2xy', dropped: 8, cursor: 14 });
  });

  it('bounds live shell processes per session until cleanup is confirmed', () => {
    const registry = new JobRegistry();
    const jobs = registry.forSession('a');
    const shells = Array.from({ length: 4 }, () => jobs.start('shell'));
    shells[0]!.cancel();
    expect(() => jobs.start('shell')).toThrow(/Too many/);
    expect(() => registry.forSession('b').start('shell')).not.toThrow();
    expect(() => jobs.start('subagent')).not.toThrow();
    shells[0]!.settle('cancelled');
    expect(() => jobs.start('shell')).not.toThrow();
  });

  it('evicts only delivered jobs and cancels running work without inventing an exit', () => {
    const state = new ChatV2State();
    const jobs = state.jobs.forSession('a');
    const active = jobs.start('shell');
    const waiting = jobs.start('subagent', { awaited: true });
    waiting.settle('completed');
    const old = jobs.start('shell');
    old.settle('completed');
    for (let i = 0; i < 256; i++) jobs.start('shell').settle('completed');
    expect(jobs.get(old.id)).toBeUndefined();
    expect(jobs.get(active.id)).toBe(active);
    expect(jobs.get(waiting.id)).toBe(waiting);
    state.cancelAllStreams();
    expect(active.signal.aborted).toBe(true);
    expect(active.status).toBe('running');
    active.settle('cancelled');
    expect(active.status).toBe('cancelled');
    expect(waiting.signal.aborted).toBe(false);
    waiting.finishWait(true);
  });
});

describe('job settlement', () => {
  it.each(['completed', 'failed', 'cancelled'] as const)('delivers %s once to its waiting tool', status => {
    const job = new JobRegistry().forSession('a').start('subagent', { awaited: true });
    const deliver = vi.fn();
    job.append('done');
    job.settle(status, deliver);
    job.append('late');
    job.settle('failed', deliver);
    expect(job.finished.aborted).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    expect(job.read()).toMatchObject({ output: 'done', status });
    job.finishWait(true);
    job.finishWait(false);
    expect(deliver.mock.calls).toEqual([[true]]);
  });

  it.each(['before', 'after', 'never'])('publishes once when detached %s settlement or never awaited', when => {
    const job = new JobRegistry().forSession('a').start('subagent', { awaited: when !== 'never' });
    const deliver = vi.fn();
    if (when === 'before') job.finishWait(false);
    job.settle('completed', deliver);
    if (when === 'after') job.finishWait(false);
    expect(deliver.mock.calls).toEqual([[false]]);
    job.finishWait(true);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
