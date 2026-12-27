import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import {
  cancelAutomationRun, claimScheduledRun, completeRun, insertAutomation, listAutomationRuns, loadAutomations,
  listPendingNotificationRuns, nextAutomationWakeAt, reserveIsolatedTarget, setAutomationEnabled, setRunDeliveryMarker, type AutomationDefinition,
} from '../repository/automations.ts';
import {
  AutomationSchedulerState, type AutomationDispatchPort, type AutomationLog,
  cancelActiveAutomationRunsForEmergencyStop, runAutomationNow, tickAutomations,
} from '../src/automation-runtime.ts';
import { automationRunHasLiveExecutor } from '../src/automation-run-guard.ts';
import { formatTimestampMillis, type AutomationSchedule } from '../src/automation-schedule.ts';

let cleanup: (() => Promise<void>) | null = null;
let scheduler = new AutomationSchedulerState();

async function fixture(): Promise<{ db: DatabaseHandle; reopen(): DatabaseHandle }> {
  const host = await createTestHost();
  const options = { baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir };
  let storage = createStorageService(options);
  const db = storage.database('mistakes');
  for (const name of ['V20260714__automation_scheduler.sql', 'V20260715__harden_automation_runtime.sql', 'V20260721__trusted_automation_profile.sql']) {
    db.exec(readFileSync(new URL(`../../../../resources/app/migrations/mistakes/${name}`, import.meta.url), 'utf8'));
  }
  cleanup = async () => { storage.dispose(); await host.dispose(); };
  return {
    db,
    reopen() {
      storage.dispose();
      storage = createStorageService(options);
      return storage.database('mistakes');
    },
  };
}

afterEach(async () => {
  scheduler = new AutomationSchedulerState();
  await cleanup?.();
  cleanup = null;
});

const silentLog: AutomationLog = { info: () => {}, warn: () => {}, error: () => {} };

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met before timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function schedule(kind: AutomationSchedule['kind'], time: string, overrides: Partial<AutomationSchedule> = {}): AutomationSchedule {
  return { kind, time, weekday: null, weekdays: null, day_of_month: null,
    interval_minutes: null, date: null, timezone: null, ...overrides };
}

function sampleDaily(time: string, overrides: Partial<AutomationDefinition> = {}): AutomationDefinition {
  return {
    id: 'auto_test', name: 'Daily review', schedule: schedule('daily', time),
    prompt: 'Summarize mistakes', enabled: true, created_at: formatTimestampMillis(Date.now()),
    session_id: '', last_run_at: null, next_run_at: null,
    action_type: 'notify', heartbeat: false, agent_prompt: null, session_mode: null,
    model_id: null, agent_session_id: null, catch_up_policy: 'run_once',
    max_retries: 0, retry_backoff_seconds: 60, timeout_seconds: 600,
    trusted_profile: null, version: 1, ...overrides,
  };
}

function port(overrides: Partial<AutomationDispatchPort> = {}): AutomationDispatchPort & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    ensureKillSwitchAllowed: () => {},
    emitChanged: (action: string, automationId: string) => { events.push(`${action}:${automationId}`); },
    notificationLanguage: () => 'zh',
    runHeadlessTurn: async () => ({
      sessionId: 'sess_test', assistantMessageId: 'msg_test', status: 'completed',
      summary: 'done', durationMs: 1,
    }),
    deliverNotify: async () => ({ delivered: [] }),
    sendRunNotification: async () => ({ handled: true, deliveredOs: false }),
    deliverPendingNotifications: async () => 0,
    emitRunCompleted: (payload) => { events.push(`completed:${payload.status}:${payload.runId}`); },
    ...overrides,
  };
}

describe('automations.rs scheduler tick and run_now', () => {
  it('tick_claims_due_automation_and_dispatches_it_once', async () => {
    const { db } = await fixture();
    const due = formatTimestampMillis(Date.now() - 60_000);
    insertAutomation(db, sampleDaily('09:00', { next_run_at: due }));
    const calls: string[] = [];
    const dispatch = port({
      deliverNotify: async (claimed) => {
        calls.push(claimed.run_id);
        setRunDeliveryMarker(db, claimed.run_id, claimed.attempt, 'running', 'notification', true);
        setRunDeliveryMarker(db, claimed.run_id, claimed.attempt, 'running', 'todo', true);
        return { delivered: ['notification', 'todo'] };
      },
    });
    const deps = { db, dispatch, log: silentLog, now: () => Date.now(), scheduler };

    await tickAutomations(deps);
    await tickAutomations(deps);

    expect(calls).toHaveLength(1);
    const runs = listAutomationRuns(db, 'auto_test', 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('success');
    expect(JSON.parse(String(db.pluck('SELECT delivered_json FROM automation_runs WHERE id = ?1', [runs[0]!.id]))))
      .toEqual(['notification', 'todo']);
    expect(dispatch.events).toContain('run_completed:auto_test');
  });

  it('catch_up_skip_marks_missed_slot_skipped_without_dispatch', async () => {
    const { db } = await fixture();
    const stale = formatTimestampMillis(Date.now() - 10 * 60_000);
    insertAutomation(db, sampleDaily('09:00', { catch_up_policy: 'skip', next_run_at: stale }));
    let dispatched = 0;
    const deps = {
      db, dispatch: port({ deliverNotify: async () => { dispatched += 1; return { delivered: [] }; } }),
      log: silentLog, now: () => Date.now(), scheduler,
    };

    await tickAutomations(deps);

    expect(dispatched).toBe(0);
    expect(listAutomationRuns(db, 'auto_test', 10)[0]!.status).toBe('skipped');
    expect(listAutomationRuns(db, 'auto_test', 10)[0]!.summary)
      .toBe('Skipped by catch-up policy after the app was unavailable');
  });

  it('kill_switch_block_cancels_claimed_run_with_rust_message', async () => {
    const { db } = await fixture();
    const due = formatTimestampMillis(Date.now() - 60_000);
    insertAutomation(db, sampleDaily('09:00', { next_run_at: due }));
    const deps = {
      db,
      dispatch: port({ ensureKillSwitchAllowed: () => { throw new Error('kill switch tripped'); } }),
      log: silentLog,
      now: () => Date.now(), scheduler,
    };

    await tickAutomations(deps);

    const run = listAutomationRuns(db, 'auto_test', 10)[0]!;
    expect(run.status).toBe('cancelled');
    expect(run.summary).toBe('Skipped: AgentKillSwitch / automation scheduler paused');
    expect(deps.dispatch.events).toContain('run_cancelled:auto_test');
  });

  it('paused_scheduler_skips_tick_and_rejects_run_now', async () => {
    const { db } = await fixture();
    const due = formatTimestampMillis(Date.now() - 60_000);
    insertAutomation(db, sampleDaily('09:00', { next_run_at: due }));
    let dispatched = 0;
    const deps = {
      db, dispatch: port({ deliverNotify: async () => { dispatched += 1; return { delivered: [] }; } }),
      log: silentLog, now: () => Date.now(), scheduler,
    };

    scheduler.pause();
    await tickAutomations(deps);
    expect(dispatched).toBe(0);
    expect(listAutomationRuns(db, 'auto_test', 10)).toEqual([]);
    expect(() => runAutomationNow(deps, 'auto_test', 1))
      .toThrow('Automation dispatch is paused (AgentKillSwitch / scheduler pause). Resume agents and automations first.');
    scheduler.resume();
    await tickAutomations(deps);
    expect(dispatched).toBe(1);
  });

  it('retrying_run_is_claimed_and_dispatched_on_tick', async () => {
    const { db } = await fixture();
    const due = formatTimestampMillis(Date.now() - 60_000);
    insertAutomation(db, sampleDaily('09:00', { next_run_at: due }));
    const claimed = claimScheduledRun(db, 'auto_test', due, Date.now())!;
    expect(claimed).not.toBeNull();
    // 让该 run 进入到期重试态。
    db.run(`UPDATE automation_runs SET status = 'retrying', next_attempt_at = ?2, finished_at = NULL
      WHERE id = ?1`, [claimed.run_id, formatTimestampMillis(Date.now() - 1000)]);
    let retried: string | null = null;
    const deps = {
      db,
      dispatch: port({ deliverNotify: async (run) => { retried = run.run_id; return { delivered: [] }; } }),
      log: silentLog,
      now: () => Date.now(), scheduler,
    };

    await tickAutomations(deps);

    expect(retried).toBe(claimed.run_id);
    expect(listAutomationRuns(db, 'auto_test', 10)[0]!.trigger_type).toBe('retry');
  });

  it('run_now_notify_starts_a_manual_run_and_rejects_stale_version', async () => {
    const { db } = await fixture();
    insertAutomation(db, sampleDaily('09:00'));
    const dispatched: string[] = [];
    const deps = {
      db,
      dispatch: port({
        deliverNotify: async (claimed) => {
          dispatched.push(claimed.run_id);
          setRunDeliveryMarker(db, claimed.run_id, claimed.attempt, 'running', 'notification', true);
          setRunDeliveryMarker(db, claimed.run_id, claimed.attempt, 'running', 'todo', true);
          return { delivered: ['notification', 'todo'] };
        },
      }),
      log: silentLog,
      now: () => Date.now(), scheduler,
    };

    const result = runAutomationNow(deps, 'auto_test', 1);
    expect(result.status).toBe('started');
    expect(result.automationId).toBe('auto_test');
    expect(typeof result.runId).toBe('string');
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatched).toEqual([result.runId]);
    expect(listAutomationRuns(db, 'auto_test', 10)[0]!.trigger_type).toBe('manual');
    expect(() => runAutomationNow(deps, 'auto_test', 9))
      .toThrow('Automation changed after it was read. Refresh the automation list and retry with the current version.');
    expect(() => runAutomationNow(deps, 'absent', 1)).toThrow("Automation 'absent' not found");
  });

  it('agent_turn_run_now_is_single_flight', async () => {
    const { db } = await fixture();
    insertAutomation(db, sampleDaily('09:00', { action_type: 'agent_turn' }));
    let started = 0;
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const deps = {
      db,
      dispatch: port({ runHeadlessTurn: async () => {
        started += 1;
        await gate;
        return {
          sessionId: 'sess_turn', assistantMessageId: 'msg_turn', status: 'completed',
          summary: 'ok', durationMs: 1,
        };
      } }),
      log: silentLog,
      now: () => Date.now(), scheduler,
    };

    const first = runAutomationNow(deps, 'auto_test', 1);
    expect(first.status).toBe('started');
    expect(first.timeoutSecs).toBe(600);
    await waitFor(() => started === 1);
    expect(() => runAutomationNow(deps, 'auto_test', 1))
      .toThrow("Automation 'auto_test' is already running (single-flight)");
    finish();
    await waitFor(() => listAutomationRuns(db, 'auto_test', 10).some((run) => run.status === 'success'));
    // 释放后可以再次手动运行。
    expect(() => runAutomationNow(deps, 'auto_test', 1)).not.toThrow();
  });

  it('agent_turn_completion_persists_named_session_and_emits_run_completed', async () => {
    const { db } = await fixture();
    insertAutomation(db, sampleDaily('09:00', {
      action_type: 'agent_turn', agent_prompt: '  inspect mistakes  ',
      session_mode: 'named', agent_session_id: null,
    }));
    const notifications: Array<Record<string, unknown>> = [];
    const completed: Array<Record<string, unknown>> = [];
    const deps = {
      db,
      dispatch: port({
        runHeadlessTurn: async (request) => {
          expect(request.prompt).toBe('inspect mistakes');
          expect(request.sessionMode).toBe('named');
          expect(request.cancellationToken).toBeInstanceOf(AbortSignal);
          return {
            sessionId: 'sess_named', assistantMessageId: 'msg_named', status: 'completed',
            summary: 'all clear', durationMs: 1,
          };
        },
        sendRunNotification: async (request) => {
          notifications.push(request as unknown as Record<string, unknown>);
          return { handled: true, deliveredOs: true };
        },
        emitRunCompleted: (payload) => { completed.push(payload as unknown as Record<string, unknown>); },
      }),
      log: silentLog,
      now: () => Date.now(), scheduler,
    };

    runAutomationNow(deps, 'auto_test', 1);
    await waitFor(() => listAutomationRuns(db, 'auto_test', 10).some((run) => run.status !== 'running'));

    const run = listAutomationRuns(db, 'auto_test', 10)[0]!;
    expect(run.summary).toBe('all clear');
    expect(run.status).toBe('success');
    expect(run.session_id).toBe('sess_named');
    expect(JSON.parse(String(db.pluck('SELECT delivered_json FROM automation_runs WHERE id = ?1', [run.id]))))
      .toContain('notification_pending');
    expect(db.pluck('SELECT agent_session_id FROM automation_definitions WHERE id = ?1', ['auto_test']))
      .toBe('sess_named');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ status: 'success', suppressIfWindowActive: true });
    expect(completed).toEqual([expect.objectContaining({
      automationId: 'auto_test', sessionId: 'sess_named', status: 'success',
      summary: 'all clear', heartbeat: false, osNotificationDelivered: true,
    })]);
  });

  it('heartbeat_idle_precheck_skips_the_llm_turn_and_finalizes_heartbeat_ok', async () => {
    const { db } = await fixture();
    const due = formatTimestampMillis(Date.now() - 60_000);
    insertAutomation(db, sampleDaily('09:00', {
      action_type: 'agent_turn', heartbeat: true, next_run_at: due,
    }));
    let headlessCalls = 0;
    const completed: Array<Record<string, unknown>> = [];
    const deps = {
      db,
      dispatch: port({
        heartbeatIdlePrecheck: () => true,
        runHeadlessTurn: async () => {
          headlessCalls += 1;
          throw new Error('must not run the LLM turn');
        },
        sendRunNotification: async () => {
          throw new Error('idle heartbeat must not notify');
        },
        emitRunCompleted: (payload) => { completed.push(payload as unknown as Record<string, unknown>); },
      }),
      log: silentLog,
      now: () => Date.now(), scheduler,
    };

    await tickAutomations(deps);
    await waitFor(() => listAutomationRuns(db, 'auto_test', 10).length === 1);
    await waitFor(() => completed.length === 1);

    expect(headlessCalls).toBe(0);
    const run = listAutomationRuns(db, 'auto_test', 10)[0]!;
    expect(run.status).toBe('heartbeat_ok');
    expect(run.summary).toBe('HEARTBEAT_OK');
    expect(completed[0]).toMatchObject({
      status: 'heartbeat_ok', summary: 'HEARTBEAT_OK', heartbeat: true,
      osNotificationDelivered: false, sessionId: null,
    });
  });

  it('mark_app_exiting_blocks_further_dispatch', async () => {
    const { db } = await fixture();
    const due = formatTimestampMillis(Date.now() - 60_000);
    insertAutomation(db, sampleDaily('09:00', { next_run_at: due }));
    let dispatched = 0;
    const deps = {
      db, dispatch: port({ deliverNotify: async () => { dispatched += 1; return { delivered: [] }; } }),
      log: silentLog, now: () => Date.now(), scheduler,
    };

    scheduler.markAppExiting();
    await tickAutomations(deps);
    expect(dispatched).toBe(0);
    expect(() => runAutomationNow(deps, 'auto_test', 1))
      .toThrow('Automation dispatch is paused (AgentKillSwitch / scheduler pause). Resume agents and automations first.');
  });
});

function dueAutomation(id: string, overrides: Partial<AutomationDefinition> = {}): AutomationDefinition {
  return sampleDaily('09:00', {
    id, prompt: id, max_retries: 1, next_run_at: formatTimestampMillis(Date.now() - 60_000),
    schedule: schedule('interval', '', { interval_minutes: 1440 }), ...overrides,
  });
}

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}

describe('automation attempt ownership', () => {
  it('advances cron from each missed minute within the existing catch-up batch limit', async () => {
    const { db } = await fixture();
    const start = Date.UTC(2026, 6, 8, 11);
    insertAutomation(db, dueAutomation('catchup', {
      schedule: schedule('cron', '', { cron: '* * * * *', timezone: 'UTC' }),
      catch_up_policy: 'catch_up_all', next_run_at: formatTimestampMillis(start),
    }));
    const slots: string[] = [];
    const dispatch = port({
      deliverNotify: async ({ scheduled_for, run_id, attempt }) => {
        slots.push(scheduled_for);
        for (const channel of ['notification', 'todo']) setRunDeliveryMarker(db, run_id, attempt, 'running', channel, true);
        return { delivered: ['notification', 'todo'] };
      },
    });
    const deps = { db, scheduler, dispatch, log: silentLog, now: () => start + 6 * 60_000 };
    await tickAutomations(deps);
    expect(slots).toHaveLength(5);
    expect(nextAutomationWakeAt(db, deps.now())).toBe(start + 5 * 60_000);
    await tickAutomations(deps);
    await tickAutomations(deps);
    expect(slots).toEqual(Array.from({ length: 7 }, (_, i) => formatTimestampMillis(start + i * 60_000)));
    expect(nextAutomationWakeAt(db, deps.now())).toBe(start + 7 * 60_000);
  });

  it('does not race an in-flight completion notice with pending delivery', async () => {
    const { db } = await fixture();
    insertAutomation(db, dueAutomation('notice', {
      action_type: 'agent_turn', schedule: schedule('after', '', { after_seconds: 5 }),
    }));
    const sending = gate();
    const dispatch = port({ sendRunNotification: async () => {
      await sending.ready;
      return { handled: false, deliveredOs: false };
    } });
    await tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    const run = listAutomationRuns(db, 'notice', 1)[0]!;
    try {
      expect(run).toMatchObject({ status: 'success', delivered: ['notification_pending'] });
      expect(listPendingNotificationRuns(db)).toEqual([]);
      expect(nextAutomationWakeAt(db, Date.now())).toBeNull();
    } finally {
      sending.release();
      await waitFor(() => !automationRunHasLiveExecutor(run.id));
    }
    const now = Date.now();
    expect(listPendingNotificationRuns(db)).toHaveLength(1);
    expect(nextAutomationWakeAt(db, now)).toBe(now);
  });

  it('does not enter a turn when the pending target cannot be durably reserved', async () => {
    const { db } = await fixture();
    insertAutomation(db, dueAutomation('unavailable', { action_type: 'agent_turn' }));
    db.exec(`CREATE TRIGGER reject_reservation BEFORE UPDATE OF session_id ON automation_runs
      WHEN NEW.session_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'reservation failed'); END`);
    const dispatch = port({ runHeadlessTurn: async () => { dispatch.events.push('entered'); throw new Error('unexpected'); } });
    await tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    const run = listAutomationRuns(db, 'unavailable', 1)[0]!;
    await waitFor(() => !automationRunHasLiveExecutor(run.id));
    expect(listAutomationRuns(db, 'unavailable', 1)[0]).toMatchObject({
      status: 'retrying', session_id: null, error: expect.stringContaining('reservation failed'),
    });
    expect(dispatch.events).not.toContain('entered');
  });

  it('keeps a consumed after slot disarmed while the run retries and after re-enabling', async () => {
    const { db, reopen } = await fixture();
    const after = dueAutomation('delay', { schedule: schedule('after', '', { after_seconds: 15 }) });
    insertAutomation(db, after);
    await tickAutomations({ db, scheduler, dispatch: port(), log: silentLog, now: Date.now });
    const first = listAutomationRuns(db, after.id, 1)[0]!;
    expect(first.status).toBe('retrying');
    expect(nextAutomationWakeAt(db, Date.now())).toBe(Date.parse(first.next_attempt_at!));
    const restarted = reopen();
    const deps = {
      db: restarted, scheduler: new AutomationSchedulerState(), log: silentLog, now: () => Date.now() + 120_000,
      dispatch: port(),
    };
    await tickAutomations(deps);
    expect(loadAutomations(restarted)[0]).toMatchObject({ enabled: false, next_run_at: null });
    expect(setAutomationEnabled(restarted, after.id, 1, true).current.next_run_at).toBeNull();
    await tickAutomations(deps);
    expect(listAutomationRuns(restarted, after.id, 10)).toEqual([
      expect.objectContaining({ id: first.id, attempt: 2, status: 'error' }),
    ]);
    expect(nextAutomationWakeAt(restarted, deps.now())).toBeNull();
  });

  it('fences stale reservations and wakes for leases and terminal notification retries without an enabled task', async () => {
    const { db } = await fixture();
    const now = Date.now();
    const task = dueAutomation('lease', { action_type: 'agent_turn', schedule: schedule('after', '', { after_seconds: 5 }) });
    insertAutomation(db, task);
    const claimed = claimScheduledRun(db, task.id, task.next_run_at!, now)!;
    const lease = db.pluck<string>('SELECT lease_expires_at FROM automation_runs WHERE id = ?1', [claimed.run_id]);
    expect(nextAutomationWakeAt(db, now)).toBe(Date.parse(lease!));
    expect(reserveIsolatedTarget(db, { ...claimed, attempt: 0 })).toBeNull();
    expect(reserveIsolatedTarget(db, { ...claimed, automation: { ...task, id: 'other' } })).toBeNull();
    expect(listAutomationRuns(db, task.id, 1)[0]?.session_id).toBeNull();
    expect(completeRun(db, claimed.run_id, 1, 'success', ['notification_pending'], null, 'ok', null)).toBe(true);
    expect(reserveIsolatedTarget(db, claimed)).toBeNull();
    db.run('UPDATE automation_definitions SET enabled = 0');
    expect(nextAutomationWakeAt(db, now)).toBe(now);
    db.run('UPDATE automation_runs SET next_attempt_at = ?1', [formatTimestampMillis(now + 18_000)]);
    expect(nextAutomationWakeAt(db, now)).toBe(now + 18_000);
    setRunDeliveryMarker(db, claimed.run_id, 1, 'success', 'notification_pending', false);
    expect(nextAutomationWakeAt(db, now)).toBeNull();
  });

  it.each(['notification', 'todo'])('reopens the database and retries only the failed %s step', async (failed) => {
    const { db, reopen } = await fixture();
    insertAutomation(db, dueAutomation('reminder'));
    const calls: string[] = [];
    function delivery(current: DatabaseHandle) {
      const record = (channel: string, id: string, attempt: number) => {
        calls.push(`${attempt}:${channel}`);
        if (channel === failed && attempt === 1) throw new Error('temporarily unavailable');
        setRunDeliveryMarker(current, id, attempt, 'running', channel, true);
      };
      return port({
        sendRunNotification: async ({ runId, attempt }) => {
          record('notification', runId, attempt);
          return { handled: true, deliveredOs: true };
        },
        deliverNotify: async ({ run_id, attempt }) => {
          record('todo', run_id, attempt);
          return { delivered: ['todo'] };
        },
        emitChanged: (action) => {
          const run = listAutomationRuns(current, 'reminder', 1)[0]!;
          calls.push(`${action}:${run.attempt}:${run.status}`);
        },
      });
    }

    await tickAutomations({ db, scheduler, dispatch: delivery(db), log: silentLog, now: Date.now });
    const first = listAutomationRuns(db, 'reminder', 1)[0]!;
    expect(first).toMatchObject({
      status: 'retrying', attempt: 1, delivered: [failed === 'todo' ? 'notification' : 'todo'],
    });
    const restarted = reopen();
    const deps = {
      db: restarted, scheduler: new AutomationSchedulerState(), dispatch: delivery(restarted),
      log: silentLog, now: () => Date.now() + 120_000,
    };
    await tickAutomations(deps);
    await tickAutomations(deps);
    expect(listAutomationRuns(restarted, 'reminder', 10)).toEqual([expect.objectContaining({
      id: first.id, status: 'success', attempt: 2, delivered: expect.arrayContaining(['notification', 'todo']),
    })]);
    expect(calls).toEqual([
      '1:notification', '1:todo', 'run_completed:1:retrying', `2:${failed}`, 'run_completed:2:success',
    ]);
  });

  it('stops a manual reminder cancelled before dispatch', async () => {
    const { db } = await fixture();
    insertAutomation(db, sampleDaily('09:00'));
    const dispatch = port({
      sendRunNotification: async () => {
        dispatch.events.push('notification');
        return { handled: true, deliveredOs: true };
      },
      deliverNotify: async () => { dispatch.events.push('todo'); return { delivered: ['todo'] }; },
    });
    const run = runAutomationNow({ db, scheduler, dispatch, log: silentLog, now: Date.now }, 'auto_test', 1);
    cancelAutomationRun(db, String(run.runId));
    await new Promise((resolve) => setImmediate(resolve));
    expect(listAutomationRuns(db, 'auto_test', 1)[0]?.status).toBe('cancelled');
    expect(dispatch.events).toEqual(['run_now:auto_test']);
  });

  it('keeps the receipt but stops before creating a todo when cancelled during notification', async () => {
    const { db } = await fixture();
    insertAutomation(db, dueAutomation('reminder'));
    const dispatch = port({
      sendRunNotification: async ({ runId, attempt }) => {
        setRunDeliveryMarker(db, runId, attempt, 'running', 'notification', true);
        cancelAutomationRun(db, runId);
        return { handled: true, deliveredOs: true };
      },
      deliverNotify: async () => { dispatch.events.push('todo'); return { delivered: ['todo'] }; },
    });
    await tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    expect(listAutomationRuns(db, 'reminder', 1)[0]).toMatchObject({
      status: 'cancelled', delivered: ['notification'],
    });
    expect(dispatch.events).toEqual([]);
  });

  it('does not consume due slots if shutdown starts during pending delivery', async () => {
    const { db } = await fixture();
    insertAutomation(db, dueAutomation('later'));
    const dispatch = port({ deliverPendingNotifications: async () => { scheduler.markAppExiting(); return 0; } });
    await tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    expect(listAutomationRuns(db, 'later', 10)).toEqual([]);
    expect(dispatch.events).toEqual([]);
  });

  it('does not launch a turn after cancellation during an asynchronous heartbeat precheck', async () => {
    const { db } = await fixture();
    insertAutomation(db, dueAutomation('heartbeat', { action_type: 'agent_turn', heartbeat: true }));
    const check = gate();
    const dispatch = port({
      heartbeatIdlePrecheck: async () => { await check.ready; return false; },
      runHeadlessTurn: async () => { dispatch.events.push('turn'); throw new Error('unexpected turn'); },
    });
    await tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    const run = listAutomationRuns(db, 'heartbeat', 1)[0]!;
    cancelAutomationRun(db, run.id);
    check.release();
    await waitFor(() => !automationRunHasLiveExecutor(run.id));
    expect(listAutomationRuns(db, 'heartbeat', 1)[0]?.status).toBe('cancelled');
    expect(dispatch.events).toEqual([]);
  });

  it('discards a late named result without disturbing the parallel peer or its completion order', async () => {
    const { db } = await fixture();
    const tasks = new Map([['stopped', gate()], ['peer', gate()]]);
    const calls: string[] = [];
    for (const id of tasks.keys()) {
      insertAutomation(db, dueAutomation(id, {
        action_type: 'agent_turn', session_mode: 'named', agent_session_id: 'original',
      }));
    }
    const dispatch = port({
      runHeadlessTurn: async ({ prompt, cancellationToken }) => {
        cancellationToken?.addEventListener('abort', () => { calls.push(`abort:${prompt}`); }, { once: true });
        await tasks.get(prompt)!.ready;
        return {
          sessionId: prompt, assistantMessageId: 'reply', status: 'completed', summary: prompt, durationMs: 1,
        };
      },
      sendRunNotification: async ({ runId }) => {
        calls.push(`notify:${runId}`);
        return { handled: true, deliveredOs: true };
      },
      emitRunCompleted: ({ automationId, status, osNotificationDelivered }) => {
        const saved = listAutomationRuns(db, automationId, 1)[0]!;
        calls.push(`complete:${automationId}:${status}:${saved.status}:${osNotificationDelivered}`);
      },
      emitChanged: (action, id) => { calls.push(`${action}:${id}`); },
    });
    await tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    const stopped = listAutomationRuns(db, 'stopped', 1)[0]!;
    const peer = listAutomationRuns(db, 'peer', 1)[0]!;
    expect([stopped.status, peer.status]).toEqual(['running', 'running']);
    cancelAutomationRun(db, stopped.id);
    tasks.get('peer')!.release();
    await waitFor(() => !automationRunHasLiveExecutor(peer.id));
    tasks.get('stopped')!.release();
    await waitFor(() => !automationRunHasLiveExecutor(stopped.id));

    const sessions = Object.fromEntries(loadAutomations(db).map((item) => [item.id, item.agent_session_id]));
    expect(sessions).toEqual({ stopped: 'original', peer: 'peer' });
    expect(listAutomationRuns(db, 'stopped', 1)[0]?.status).toBe('cancelled');
    expect(calls).toEqual([
      'abort:stopped', `notify:${peer.id}`, 'complete:peer:success:success:true', 'run_completed:peer',
    ]);
  });

  it('does not retry a tool error returned after emergency stop', async () => {
    const { db } = await fixture();
    insertAutomation(db, dueAutomation('stopped', { action_type: 'agent_turn' }));
    const tool = gate();
    const dispatch = port({ runHeadlessTurn: async () => { await tool.ready; throw new Error('tool interrupted'); } });
    await tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    const run = listAutomationRuns(db, 'stopped', 1)[0]!;
    expect(cancelActiveAutomationRunsForEmergencyStop()).toBe(1);
    tool.release();
    await waitFor(() => !automationRunHasLiveExecutor(run.id));
    expect(listAutomationRuns(db, 'stopped', 1)[0]).toMatchObject({ status: 'cancelled', next_attempt_at: null });
    expect(dispatch.events).toEqual([`completed:cancelled:${run.id}`, 'run_completed:stopped']);
  });

  it('recovers a shutdown-interrupted turn on restart and publishes only the accepted attempt', async () => {
    const { db, reopen } = await fixture();
    insertAutomation(db, dueAutomation('restart', { action_type: 'agent_turn', session_mode: 'named' }));
    const tool = gate();
    const dispatch = port({
      runHeadlessTurn: async () => {
        await tool.ready;
        return { sessionId: 'late', assistantMessageId: 'reply', status: 'completed', summary: 'late', durationMs: 1 };
      },
    });
    await tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    const run = listAutomationRuns(db, 'restart', 1)[0]!;
    scheduler.markAppExiting();
    tool.release();
    await waitFor(() => !automationRunHasLiveExecutor(run.id));
    expect(listAutomationRuns(db, 'restart', 1)[0]?.status).toBe('running');
    expect(loadAutomations(db)[0]?.agent_session_id).toBeNull();
    expect(dispatch.events).toEqual([]);

    const restarted = reopen();
    const resumed = port();
    await tickAutomations({
      db: restarted, scheduler: new AutomationSchedulerState(), dispatch: resumed,
      log: silentLog, now: () => Date.now() + 3_600_000,
    });
    await waitFor(() => !automationRunHasLiveExecutor(run.id));
    expect(listAutomationRuns(restarted, 'restart', 10)).toEqual([expect.objectContaining({
      id: run.id, attempt: 2, status: 'success', session_id: 'sess_test',
    })]);
    expect(resumed.events).toEqual([`completed:success:${run.id}`, 'run_completed:restart']);
  });

  it('rejects the previous callback while the same run has a new running attempt', async () => {
    const { db } = await fixture();
    insertAutomation(db, dueAutomation('overlap'));
    const first = gate();
    const second = gate();
    const firstEntered = gate();
    const secondEntered = gate();
    const calls: string[] = [];
    const dispatch = port({
      sendRunNotification: async ({ runId, attempt }) => {
        calls.push(`notify:${attempt}`);
        setRunDeliveryMarker(db, runId, attempt, 'running', 'notification', true);
        if (attempt === 1) {
          firstEntered.release();
          await first.ready;
        }
        return { handled: true, deliveredOs: true };
      },
      deliverNotify: async ({ run_id, attempt }) => {
        calls.push(`todo:${attempt}`);
        if (attempt === 2) {
          secondEntered.release();
          await second.ready;
        }
        setRunDeliveryMarker(db, run_id, attempt, 'running', 'todo', true);
        return { delivered: ['todo'] };
      },
      emitChanged: (action) => { calls.push(action); },
    });
    const original = tickAutomations({ db, scheduler, dispatch, log: silentLog, now: Date.now });
    await firstEntered.ready;
    const run = listAutomationRuns(db, 'overlap', 1)[0]!;
    const recovered = tickAutomations({
      db, scheduler: new AutomationSchedulerState(), dispatch, log: silentLog, now: () => Date.now() + 3_600_000,
    });
    await secondEntered.ready;
    first.release();
    await original;
    const during = listAutomationRuns(db, 'overlap', 1)[0]!;
    second.release();
    await recovered;

    expect(during).toMatchObject({ id: run.id, status: 'running', attempt: 2, delivered: ['notification'] });
    expect(listAutomationRuns(db, 'overlap', 1)[0]).toMatchObject({ id: run.id, status: 'success', attempt: 2 });
    expect(calls).toEqual(['notify:1', 'todo:2', 'run_completed']);
  });

  it('preserves named tool progress across a transient error and only notifies on success', async () => {
    const { db } = await fixture();
    insertAutomation(db, dueAutomation('resume', { action_type: 'agent_turn', session_mode: 'named' }));
    const calls: string[] = [];
    const dispatch = port({
      runHeadlessTurn: async ({ namedSessionId }) => {
        calls.push(`tool:${namedSessionId}`);
        const reply = { sessionId: 'draft', assistantMessageId: 'answer', durationMs: 1 };
        return namedSessionId === null
          ? { ...reply, status: 'error', summary: '', error: 'temporary tool error' }
          : { ...reply, status: 'completed', summary: 'saved' };
      },
      sendRunNotification: async ({ attempt }) => {
        calls.push(`notify:${attempt}`);
        return { handled: true, deliveredOs: true };
      },
      emitRunCompleted: ({ status, attempt }) => { calls.push(`completed:${attempt}:${status}`); },
    });
    const deps = { db, scheduler, dispatch, log: silentLog, now: Date.now };
    await tickAutomations(deps);
    const run = listAutomationRuns(db, 'resume', 1)[0]!;
    await waitFor(() => !automationRunHasLiveExecutor(run.id));
    await tickAutomations(deps);
    expect(listAutomationRuns(db, 'resume', 1)[0]).toMatchObject({
      status: 'retrying', attempt: 1, session_id: 'draft', error: 'temporary tool error',
    });
    await tickAutomations({ ...deps, now: () => Date.now() + 120_000 });
    await waitFor(() => !automationRunHasLiveExecutor(run.id));
    expect(listAutomationRuns(db, 'resume', 1)[0]).toMatchObject({ id: run.id, status: 'success', attempt: 2 });
    expect(calls).toEqual(['tool:null', 'completed:1:retrying', 'tool:draft', 'notify:2', 'completed:2:success']);
  });
});
