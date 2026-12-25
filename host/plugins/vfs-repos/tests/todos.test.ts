import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { createTestHost } from '../../../kernel/testing.ts';
import { notesServiceDouble } from './support/notes-service.ts';
import { pathsServiceDouble } from './support/paths-service.ts';
import { createVfsTestStorage } from './support/vfs-test-storage.ts';
import type { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import plugin from '../index.ts';
import {
  computeNextDueDate, parseDate, parseRepeatRule, shiftReminder, stepDueDate,
  type LocalDate, type TodoRepeatRule,
} from '../repository/todos-helpers.ts';

let root: string;
let storage: ReturnType<typeof createStorageService>;
let host: Awaited<ReturnType<typeof createTestHost>>;
let db: DatabaseHandle;
beforeEach(async () => {
  ({ root, storage } = await createVfsTestStorage('l11-todo-'));
  host = await createTestHost({ plugins: [plugin], provide: { storage, paths: pathsServiceDouble(), 'notes': notesServiceDouble(() => storage.database('vfs')) } });
  db = storage.database('vfs');
}, 120_000);
afterEach(async () => {
  await host?.dispose();
  storage?.dispose();
  if (root) rmSync(root, { recursive: true, force: true });
}, 120_000);
const repo = () => host.ctx.vfsRepo.todos;

function createList(title: string) {
  return repo().createTodoList(db, { title });
}
function createItem(listId: string, title: string, dueDate: string | null = null, parentId: string | null = null) {
  return repo().createTodoItem(db, {
    todoListId: listId, title, description: null, priority: 'none', dueDate, dueTime: null,
    reminder: null, tags: null, parentId, attachments: null, repeatJson: null,
  });
}
function today(): string {
  const now = new Date();
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
function yesterday(): string {
  const now = new Date(Date.now() - 86_400_000);
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
function tomorrow(): string {
  const now = new Date(Date.now() + 86_400_000);
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
function date(text: string): LocalDate {
  const parsed = parseDate(text);
  if (parsed === null) throw new Error(`invalid date ${text}`);
  return parsed;
}
function rule(freq: string, interval: number): TodoRepeatRule {
  return { freq, interval, byWeekday: null };
}
function weeklyRule(interval: number, byWeekday: number[]): TodoRepeatRule {
  return { freq: 'weekly', interval, byWeekday };
}

describe('todo_repo.rs', { timeout: 120_000 }, () => {
  it('test_create_todo_item_rejects_cross_list_parent', () => {
    const listA = createList('List A');
    const listB = createList('List B');
    const parent = createItem(listA.id, 'Parent');
    let message = '';
    try {
      repo().createTodoItem(db, {
        todoListId: listB.id, title: 'Child', description: null, priority: 'none', dueDate: null,
        dueTime: null, reminder: null, tags: null, parentId: parent.id, attachments: null, repeatJson: null,
      });
    } catch (error) { message = String(error); }
    expect(message).toContain('Parent item belongs to list');
  });

  it('test_update_todo_item_rejects_parent_cycle', () => {
    const list = createList('Cycle Test');
    const parent = createItem(list.id, 'Parent');
    const child = createItem(list.id, 'Child', null, parent.id);
    let message = '';
    try { repo().updateTodoItem(db, parent.id, { parentId: child.id }); }
    catch (error) { message = String(error); }
    expect(message).toContain('descendant');
  });

  it('test_list_today_items_include_completed_flag_controls_completed_visibility', () => {
    const list = createList('Today');
    const pending = createItem(list.id, 'Pending', today());
    const completed = createItem(list.id, 'Completed', today());
    repo().updateTodoItem(db, completed.id, { status: 'completed' });

    const pendingOnly = repo().listTodayItems(db, false);
    expect(pendingOnly).toHaveLength(1);
    expect(pendingOnly[0]!.id).toBe(pending.id);

    const withCompleted = repo().listTodayItems(db, true);
    expect(withCompleted).toHaveLength(2);
    expect(withCompleted.some(item => item.id === completed.id)).toBe(true);
  });

  it('test_list_today_items_includes_overdue_pending_excludes_overdue_completed', () => {
    const list = createList('Today');
    const dueToday = createItem(list.id, 'Due today', today());
    const overdue = createItem(list.id, 'Overdue', yesterday());
    const overdueDone = createItem(list.id, 'Overdue done', yesterday());
    createItem(list.id, 'No due', null);
    repo().updateTodoItem(db, overdueDone.id, { status: 'completed' });

    const items = repo().listTodayItems(db, false);
    const ids = items.map(item => item.id);
    expect(ids).toContain(dueToday.id);
    expect(ids).toContain(overdue.id);
    expect(items).toHaveLength(2);
    expect(items[0]!.id).toBe(overdue.id);

    const withCompleted = repo().listTodayItems(db, true);
    expect(withCompleted.some(item => item.id === overdueDone.id)).toBe(false);
  });

  it('test_todo_insert_trigger_rejects_invalid_status', () => {
    const list = createList('Trigger');
    const now = new Date().toISOString();
    let message = '';
    try {
      db.run(`INSERT INTO todo_items (
        id, todo_list_id, title, status, priority, tags_json, attachments_json, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, '[]', '[]', ?6, ?7)`,
      ['ti_invalid_status', list.id, 'Broken', 'not-a-real-status', 'none', now, now]);
    } catch (error) { message = String(error); }
    expect(message).toContain('todo_items.status is invalid');
  });

  it('test_create_todo_item_rejects_invalid_priority', () => {
    const list = createList('Priority');
    let message = '';
    try {
      repo().createTodoItem(db, {
        todoListId: list.id, title: 'Broken', description: null, priority: 'impossible', dueDate: null,
        dueTime: null, reminder: null, tags: null, parentId: null, attachments: null, repeatJson: null,
      });
    } catch (error) { message = String(error); }
    expect(message).toContain('Unsupported todo priority');
  });

  it('test_update_todo_item_rejects_invalid_status', () => {
    const list = createList('Status');
    const item = createItem(list.id, 'Task');
    let message = '';
    try { repo().updateTodoItem(db, item.id, { status: 'done-ish' }); }
    catch (error) { message = String(error); }
    expect(message).toContain('Unsupported todo status');
  });

  it('test_parse_repeat_rule_validation', () => {
    expect(parseRepeatRule('{"freq":"daily"}')).not.toBeNull();
    expect(parseRepeatRule('{"freq":"weekly","interval":2}')).not.toBeNull();
    expect(parseRepeatRule('{"freq":"weekdays"}')).not.toBeNull();
    expect(parseRepeatRule('{"freq":"hourly"}')).toBeNull();
    expect(parseRepeatRule('{"freq":"daily","interval":0}')).toBeNull();
    expect(parseRepeatRule('{"freq":"daily","interval":1000}')).toBeNull();
    expect(parseRepeatRule('not json')).toBeNull();
  });

  it('test_parse_repeat_rule_by_weekday', () => {
    const parsed = parseRepeatRule('{"freq":"weekly","interval":1,"byWeekday":[5,1,3,1]}');
    expect(parsed?.byWeekday).toEqual([1, 3, 5]);
    expect(parseRepeatRule('{"freq":"weekly","byWeekday":[7]}')).toBeNull();
    expect(parseRepeatRule('{"freq":"weekly","byWeekday":[]}')?.byWeekday).toBeNull();
    expect(parseRepeatRule('{"freq":"daily","byWeekday":[1,3]}')?.byWeekday).toBeNull();
  });

  it('test_step_due_date_weekly_by_weekday', () => {
    expect(stepDueDate(date('2026-06-08'), weeklyRule(1, [1, 3, 5]))).toEqual(date('2026-06-10'));
    expect(stepDueDate(date('2026-06-10'), weeklyRule(1, [1, 3, 5]))).toEqual(date('2026-06-12'));
    expect(stepDueDate(date('2026-06-12'), weeklyRule(1, [1, 3, 5]))).toEqual(date('2026-06-15'));
    expect(stepDueDate(date('2026-06-11'), weeklyRule(1, [1, 3, 5]))).toEqual(date('2026-06-12'));
  });

  it('test_step_due_date_weekly_by_weekday_interval', () => {
    expect(stepDueDate(date('2026-06-08'), weeklyRule(2, [1, 5]))).toEqual(date('2026-06-12'));
    expect(stepDueDate(date('2026-06-12'), weeklyRule(2, [1, 5]))).toEqual(date('2026-06-22'));
  });

  it('test_step_due_date_monthly_clamps_to_month_end', () => {
    expect(stepDueDate(date('2026-01-31'), rule('monthly', 1))).toEqual(date('2026-02-28'));
    expect(stepDueDate(date('2028-02-29'), rule('yearly', 1))).toEqual(date('2029-02-28'));
  });

  it('test_shift_reminder_follows_due_date', () => {
    expect(shiftReminder('2026-06-12T08:30', date('2026-06-12'), date('2026-06-19'))).toBe('2026-06-19T08:30');
    expect(shiftReminder('2026-06-11T21:00:00', date('2026-06-12'), date('2026-06-13'))).toBe('2026-06-12T21:00');
    expect(shiftReminder('not-a-date', date('2026-06-12'), date('2026-06-13'))).toBeNull();
  });

  it('test_step_due_date_weekdays_skips_weekend', () => {
    expect(stepDueDate(date('2026-06-12'), rule('weekdays', 1))).toEqual(date('2026-06-15'));
    expect(stepDueDate(date('2026-06-15'), rule('weekdays', 1))).toEqual(date('2026-06-16'));
  });

  it('test_compute_next_due_date_skips_missed_cycles', () => {
    expect(computeNextDueDate(rule('weekly', 1), date('2026-06-01'), date('2026-06-12'))).toEqual(date('2026-06-15'));
    expect(computeNextDueDate(rule('daily', 1), date('2026-06-11'), date('2026-06-12'))).toEqual(date('2026-06-12'));
    expect(computeNextDueDate(rule('daily', 1), date('2026-06-20'), date('2026-06-12'))).toEqual(date('2026-06-21'));
  });

  it('test_complete_repeating_item_spawns_next_occurrence', () => {
    const list = createList('Repeat');
    const item = repo().createTodoItem(db, {
      todoListId: list.id, title: '每日复习', description: '背 20 个单词', priority: 'high',
      dueDate: today(), dueTime: '08:00', reminder: null, tags: null, parentId: null,
      attachments: null, repeatJson: '{"freq":"daily","interval":1}',
    });
    expect(item.repeatJson).toBe('{"freq":"daily","interval":1}');

    const completed = repo().toggleTodoItem(db, item.id);
    expect(completed.status).toBe('completed');

    let items = repo().listItemsByList(db, list.id, true);
    expect(items).toHaveLength(2);
    const spawned = items.find(entry => entry.status === 'pending');
    expect(spawned).toBeDefined();
    expect(spawned!.title).toBe('每日复习');
    expect(spawned!.dueDate).toBe(tomorrow());
    expect(spawned!.dueTime).toBe('08:00');
    expect(spawned!.priority).toBe('high');
    expect(spawned!.repeatJson).toBe('{"freq":"daily","interval":1}');

    repo().toggleTodoItem(db, item.id);
    repo().toggleTodoItem(db, item.id);
    items = repo().listItemsByList(db, list.id, true);
    expect(items).toHaveLength(2);
  });

  it('test_complete_without_due_date_or_rule_spawns_nothing', () => {
    const list = createList('NoRepeat');
    const noDue = repo().createTodoItem(db, {
      todoListId: list.id, title: '无日期', description: null, priority: 'none', dueDate: null,
      dueTime: null, reminder: null, tags: null, parentId: null, attachments: null,
      repeatJson: '{"freq":"daily"}',
    });
    repo().toggleTodoItem(db, noDue.id);

    const plain = createItem(list.id, '普通任务', '2026-01-01');
    repo().toggleTodoItem(db, plain.id);

    const items = repo().listItemsByList(db, list.id, true);
    expect(items).toHaveLength(2);
  });

  it('test_create_todo_item_rejects_invalid_repeat_json', () => {
    const list = createList('BadRepeat');
    let message = '';
    try {
      repo().createTodoItem(db, {
        todoListId: list.id, title: 'Broken', description: null, priority: 'none', dueDate: null,
        dueTime: null, reminder: null, tags: null, parentId: null, attachments: null,
        repeatJson: '{"freq":"hourly"}',
      });
    } catch (error) { message = String(error); }
    expect(message).toContain('Invalid repeat rule');
  });

  it('test_deleted_items_trash_roundtrip', () => {
    const list = createList('Trash');
    const parent = createItem(list.id, 'Parent');
    createItem(list.id, 'Child', null, parent.id);
    const solo = createItem(list.id, 'Solo');

    repo().deleteTodoItem(db, parent.id);
    repo().deleteTodoItem(db, solo.id);

    let trash = repo().listDeletedTodoItems(db, 100, 0);
    let titles = trash.map(item => item.title);
    expect(titles).toContain('Parent');
    expect(titles).toContain('Solo');
    expect(titles).not.toContain('Child');

    repo().restoreTodoItem(db, parent.id);
    const alive = repo().listItemsByList(db, list.id, true);
    const aliveTitles = alive.map(item => item.title);
    expect(aliveTitles).toContain('Parent');
    expect(aliveTitles).toContain('Child');

    repo().purgeTodoItem(db, solo.id);
    trash = repo().listDeletedTodoItems(db, 100, 0);
    expect(trash).toHaveLength(0);
    expect(() => repo().restoreTodoItem(db, solo.id)).toThrow();
    expect(() => repo().purgeTodoItem(db, parent.id)).toThrow();
  });

  it('test_purge_all_deleted_items_keeps_alive_ones', () => {
    const list = createList('PurgeAll');
    const keep = createItem(list.id, 'Keep');
    const goneA = createItem(list.id, 'GoneA');
    const goneB = createItem(list.id, 'GoneB');
    repo().deleteTodoItem(db, goneA.id);
    repo().deleteTodoItem(db, goneB.id);

    expect(repo().purgeDeletedTodoItems(db)).toBe(2);
    const alive = repo().listItemsByList(db, list.id, true);
    expect(alive).toHaveLength(1);
    expect(alive[0]!.id).toBe(keep.id);
  });

  it('agent_list_update_and_delete_enforce_atomic_occ', () => {
    const list = createList('OCC');
    const [previous, updated] = repo().updateTodoListIfVersion(db, list.id, { title: 'OCC updated' }, list.updatedAt);
    expect(previous.title).toBe('OCC');
    expect(updated.title).toBe('OCC updated');
    expect(updated.updatedAt).not.toBe(list.updatedAt);

    let staleUpdate = '';
    try { repo().updateTodoListIfVersion(db, list.id, { title: 'stale' }, list.updatedAt); }
    catch (error) { staleUpdate = String(error); }
    expect(staleUpdate).toContain('TODO_CONFLICT');

    let staleDelete = '';
    try { repo().deleteTodoListIfVersion(db, list.id, list.updatedAt); }
    catch (error) { staleDelete = String(error); }
    expect(staleDelete).toContain('TODO_CONFLICT');
    expect(repo().getTodoList(db, list.id)).not.toBeNull();
  });

  it('agent_item_delete_enforces_occ_and_is_restorable', () => {
    const list = createList('Item OCC');
    const item = createItem(list.id, 'Task');
    const updated = repo().updateTodoItem(db, item.id, { title: 'Task updated', expectedUpdatedAt: item.updatedAt });

    let stale = '';
    try { repo().deleteTodoItemIfVersion(db, item.id, item.updatedAt); }
    catch (error) { stale = String(error); }
    expect(stale).toContain('TODO_CONFLICT');

    const previous = repo().deleteTodoItemIfVersion(db, item.id, updated.updatedAt);
    expect(previous.title).toBe('Task updated');
    expect(repo().getTodoItem(db, item.id)).toBeNull();
    const restored = repo().restoreTodoItem(db, item.id);
    expect(restored.id).toBe(item.id);
  });

  it('agent_cannot_delete_default_inbox', () => {
    const inbox = repo().ensureDefaultInbox(db);
    let message = '';
    try { repo().deleteTodoListIfVersion(db, inbox.id, inbox.updatedAt); }
    catch (error) { message = String(error); }
    expect(message).toContain('delete_default_todo_list');
  });

  it('agent_reorder_requires_exact_unique_list_membership', () => {
    const list = createList('Reorder');
    const first = createItem(list.id, 'First');
    const second = createItem(list.id, 'Second');
    const otherList = createList('Other');
    const outside = createItem(otherList.id, 'Outside');
    const revision = repo().getTodoList(db, list.id)!.updatedAt;

    for (const invalid of [
      [first.id, first.id],
      [first.id],
      [first.id, outside.id],
    ]) {
      let message = '';
      try { repo().reorderItems(db, list.id, invalid, revision); }
      catch (error) { message = String(error); }
      expect(message).toContain('item_ids');
      expect(repo().getTodoList(db, list.id)!.updatedAt).toBe(revision);
    }

    repo().reorderItems(db, list.id, [second.id, first.id], revision);
    const ordered = repo().listItemsByList(db, list.id, true);
    expect(ordered.map(item => item.id)).toEqual([second.id, first.id]);
  });

  it('reorder_lists_requires_exact_unique_membership_and_persists_order', () => {
    const a = createList('Alpha');
    const b = createList('Beta');
    const c = createList('Gamma');

    for (const invalid of [
      [a.id, a.id, b.id],
      [a.id, b.id],
      [a.id, b.id, 'tdl_missing'],
    ]) {
      let message = '';
      try { repo().reorderTodoLists(db, invalid); }
      catch (error) { message = String(error); }
      expect(message).toContain('list_ids');
    }

    repo().reorderTodoLists(db, [c.id, a.id, b.id]);
    const ordered = repo().listTodoLists(db);
    expect(ordered.map(list => list.id)).toEqual([c.id, a.id, b.id]);
    expect(ordered.map(list => list.sortOrder)).toEqual([0, 1, 2]);
    expect(ordered[0]!.updatedAt).not.toBe(c.updatedAt);
  });

  it('move_todo_item_moves_subtree_to_target_list_tail', () => {
    const source = createList('Source');
    const target = createList('Target');
    const existing = createItem(target.id, 'Existing');
    const parent = createItem(source.id, 'Parent');
    const child = createItem(source.id, 'Child', null, parent.id);
    const grandchild = createItem(source.id, 'Grandchild', null, child.id);

    const moved = repo().moveTodoItem(db, parent.id, target.id);
    expect(moved.todoListId).toBe(target.id);
    expect(moved.parentId).toBeUndefined();
    expect(moved.sortOrder).toBe(existing.sortOrder + 1);

    const movedChild = repo().getTodoItem(db, child.id)!;
    expect(movedChild.todoListId).toBe(target.id);
    expect(movedChild.parentId).toBe(parent.id);
    const movedGrandchild = repo().getTodoItem(db, grandchild.id)!;
    expect(movedGrandchild.todoListId).toBe(target.id);
    expect(movedGrandchild.parentId).toBe(child.id);

    expect(repo().listItemsByList(db, source.id, true)).toHaveLength(0);
  });

  it('move_todo_item_rejects_missing_or_deleted_target_list', () => {
    const source = createList('Source');
    const doomed = createList('Doomed');
    const item = createItem(source.id, 'Task');

    expect(() => repo().moveTodoItem(db, item.id, 'tdl_missing')).toThrow();

    repo().deleteTodoList(db, doomed.id);
    let message = '';
    try { repo().moveTodoItem(db, item.id, doomed.id); }
    catch (error) { message = String(error); }
    expect(message).toContain('TodoList');

    const untouched = repo().getTodoItem(db, item.id)!;
    expect(untouched.todoListId).toBe(source.id);
  });
});

describe('独立的复习计划', { timeout: 120_000 }, () => {
  const study = (list: string, time: string, reminder: string, repeatJson: string | null = '{"freq":"daily","interval":1}') =>
    repo().createTodoItem(db, {
      todoListId: list, title: '听力练习', description: null, priority: 'none',
      dueDate: today(), dueTime: time, reminder, tags: null, parentId: null, attachments: null, repeatJson,
    });

  it('同名早晚任务分别生成下一期，恢复并改名改期只修正对应的下一期', () => {
    const list = createList('听力').id;
    const am = study(list, '08:00', today() + 'T07:45');
    const pm = study(list, '20:00', today() + 'T19:45');
    repo().batchCompleteItems(db, [pm.id, am.id]);
    const next = () => repo().listItemsByList(db, list, false);
    expect(next().map(item => item.dueTime).sort()).toEqual(['08:00', '20:00']);
    repo().toggleTodoItem(db, am.id);
    repo().updateTodoItem(db, am.id, { title: '晨练', dueTime: '10:00' });
    repo().toggleTodoItem(db, am.id);
    expect(next()).toHaveLength(2);
    expect(next().find(item => item.title === '晨练')).toMatchObject({
      dueDate: tomorrow(), dueTime: '10:00', reminder: tomorrow() + 'T09:45',
    });
    expect(next().find(item => item.title === '听力练习')?.reminder).toBe(tomorrow() + 'T19:45');
  });

  it('再勾选不会替换用户独立修改的后继，复制规则不继承关联', () => {
    const list = createList('错题').id;
    const item = study(list, '08:00', today() + 'T07:45');
    repo().toggleTodoItem(db, item.id);
    const after = repo().listItemsByList(db, list, false)[0]!;
    const raw = db.pluck<string>('SELECT repeat_json FROM todo_items WHERE id=?1', [item.id])!;
    const copy = study(list, '19:00', today() + 'T18:45', raw);
    repo().toggleTodoItem(db, copy.id);
    expect(repo().getTodoItem(db, after.id)?.dueTime).toBe('08:00');
    repo().updateTodoItem(db, after.id, { title: '只在下一次修改过' });
    repo().toggleTodoItem(db, item.id);
    repo().toggleTodoItem(db, item.id);
    expect(repo().getTodoItem(db, after.id)?.title).toBe('只在下一次修改过');
    expect(repo().listItemsByList(db, list, false)).toHaveLength(2);
  });

  it('批量改期与清空日期时只调整原快捷提醒，跨日仍保留相对提前量', () => {
    const list = createList('报告').id;
    const a = study(list, '00:10', yesterday() + 'T23:55', null);
    const b = study(list, '10:20', today() + 'T07:00', null);
    repo().batchRescheduleItems(db, [a.id, b.id], tomorrow(), '12:00');
    expect(repo().getTodoItem(db, a.id)?.reminder).toBe(tomorrow() + 'T11:45');
    expect(repo().getTodoItem(db, b.id)?.reminder).toBe(today() + 'T07:00');
    repo().batchRescheduleItems(db, [a.id, b.id], '', '');
    expect(repo().getTodoItem(db, a.id)?.reminder).toBeUndefined();
    expect(repo().getTodoItem(db, b.id)?.reminder).toBe(today() + 'T07:00');
  });

  it('确定性周期待办下一期 ID 稳定且不覆盖已手工修改/完成的后继，也不复活已软删后继', () => {
    const list = createList('周期确定性').id;
    const editedSeries = study(list, '08:00', today() + 'T07:45');
    repo().toggleTodoItem(db, editedSeries.id);
    const expectedEditedNextId = 'ti_' + sha256HexSync(JSON.stringify([editedSeries.id, tomorrow()])).slice(0, 24);
    expect(repo().getTodoItem(db, expectedEditedNextId)).toMatchObject({
      id: expectedEditedNextId, dueDate: tomorrow(), dueTime: '08:00', reminder: tomorrow() + 'T07:45',
    });
    repo().updateTodoItem(db, expectedEditedNextId, { title: '用户手工修改过的下一期', status: 'completed' });
    repo().updateTodoItem(db, editedSeries.id, { status: 'pending', repeatJson: '' });
    repo().updateTodoItem(db, editedSeries.id, { status: 'completed', repeatJson: '{"freq":"daily","interval":1}' });
    expect(repo().getTodoItem(db, expectedEditedNextId)).toMatchObject({
      title: '用户手工修改过的下一期', status: 'completed',
    });
    expect(repo().listItemsByList(db, list, true).filter(row => row.dueDate === tomorrow()).map(row => row.id))
      .toEqual([expectedEditedNextId]);

    // 软删除的后继在清空并重设重复规则后也绝不能被复活或覆盖
    const deletedSeries = study(list, '20:00', today() + 'T19:45');
    repo().toggleTodoItem(db, deletedSeries.id);
    const expectedDeletedNextId = 'ti_' + sha256HexSync(JSON.stringify([deletedSeries.id, tomorrow()])).slice(0, 24);
    repo().deleteTodoItem(db, expectedDeletedNextId);
    repo().updateTodoItem(db, deletedSeries.id, { status: 'pending', repeatJson: '' });
    repo().updateTodoItem(db, deletedSeries.id, { status: 'completed', repeatJson: '{"freq":"daily","interval":1}' });
    expect(repo().getTodoItem(db, expectedDeletedNextId)).toBeNull();
    expect(repo().listDeletedTodoItems(db, 10, 0).map(row => row.id)).toContain(expectedDeletedNextId);
    expect(repo().listItemsByList(db, list, true).filter(row => row.dueDate === tomorrow()).map(row => row.id))
      .toEqual([expectedEditedNextId]);
  });

  it('不含 reminder_intent 列时创建/更新/全部列表与详情接口一致工作', () => {
    const cols = new Set(db.all<{ name: string }>('PRAGMA table_info(todo_items)').map(row => row.name));
    if (cols.has('reminder_intent')) return;
    const list = createList('无意图列').id;
    const day = today();
    const item = repo().createTodoItem(db, {
      todoListId: list, title: '普通待办', description: null, priority: 'high',
      dueDate: day, dueTime: '14:00', reminder: day + 'T13:00', tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    expect(repo().getTodoItem(db, item.id)?.reminder).toBe(day + 'T13:00');
    expect(repo().listItemsByList(db, list, false).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:00');
    expect(repo().listItemsWithChildStats(db, list, false).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:00');
    expect(repo().listTodayItems(db, false).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:00');
    expect(repo().listAllPendingItems(db).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:00');
    expect(repo().listReminderItems(db).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:00');
    expect(repo().searchItems(db, '普通待办').find(r => r.id === item.id)?.reminder).toBe(day + 'T13:00');
    repo().updateTodoItem(db, item.id, { reminder: day + 'T13:17' });
    repo().updateTodoItem(db, item.id, { dueTime: '16:00' });
    expect(repo().getTodoItem(db, item.id)?.reminder).toBe(day + 'T13:17');
    expect(repo().listItemsWithChildStats(db, list, false).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:17');
    expect(repo().listReminderItems(db).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:17');
  });

  it('带 reminder_intent 列时旧端明改提醒收敛为固定时刻，仅改标题与 V5 合并保留相对提醒', () => {
    const cols = new Set(db.all<{ name: string }>('PRAGMA table_info(todo_items)').map(row => row.name));
    if (!cols.has('reminder_intent')) db.exec('ALTER TABLE todo_items ADD COLUMN reminder_intent TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS __sync_v5_column_versions(
      database_name TEXT NOT NULL, table_name TEXT NOT NULL, record_id TEXT NOT NULL,
      col_name TEXT NOT NULL, col_hlc TEXT NOT NULL, value_hash TEXT NOT NULL, col_dev TEXT NOT NULL,
      PRIMARY KEY(database_name,table_name,record_id,col_name))`);
    const list = createList('提醒意图').id;
    const day = '2030-05-01';
    const edited = repo().createTodoItem(db, {
      todoListId: list, title: '复习圆周率', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: day + 'T13:00', tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    const titleOnly = repo().createTodoItem(db, {
      todoListId: list, title: '仅改标题', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: day + 'T13:00', tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    const v5Merged = repo().createTodoItem(db, {
      todoListId: list, title: 'V5合并', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: day + 'T13:30', tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    const v5LegacyStandalone = repo().createTodoItem(db, {
      todoListId: list, title: 'V5旧端独改13:17', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: day + 'T13:17', tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    const v5LegacyCleared = repo().createTodoItem(db, {
      todoListId: list, title: 'V5旧端清空', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: null, tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    const v5LegacyOffTo1317 = repo().createTodoItem(db, {
      todoListId: list, title: 'V5旧端off改13:17', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: day + 'T13:17', tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    db.run(
      "UPDATE todo_items SET reminder_intent = 'relative:60' WHERE id IN (?1, ?2, ?3, ?4, ?5)",
      [edited.id, titleOnly.id, v5Merged.id, v5LegacyStandalone.id, v5LegacyCleared.id],
    );
    db.run("UPDATE todo_items SET reminder_intent = 'off' WHERE id = ?1", [v5LegacyOffTo1317.id]);
    const insertColVer = (id: string, col: string, hlc: string, dev: string, val: string | null) => {
      db.run(
        `INSERT OR REPLACE INTO __sync_v5_column_versions
           (database_name, table_name, record_id, col_name, col_hlc, value_hash, col_dev)
         VALUES ('vfs', 'todo_items', ?1, ?2, ?3, ?4, ?5)`,
        [id, col, hlc, sha256HexSync(JSON.stringify(val)), dev],
      );
    };
    // V5 合法合并：due_time 与 reminder 同版本 (T2, dev-b)，reminder_intent 为 (T1, dev-a)
    insertColVer(v5Merged.id, 'reminder', '001798178405000-00000', 'dev-b', day + 'T13:30');
    insertColVer(v5Merged.id, 'due_time', '001798178405000-00000', 'dev-b', '14:00');
    insertColVer(v5Merged.id, 'reminder_intent', '001798178401000-00000', 'dev-a', 'relative:60');
    // V5 旧端独改：reminder 版本 (T3, dev-old) 严格晚于 reminder_intent/due_date/due_time (T1, dev-a)
    for (const [id, val, intentVal] of [
      [v5LegacyStandalone.id, day + 'T13:17', 'relative:60'],
      [v5LegacyCleared.id, null, 'relative:60'],
      [v5LegacyOffTo1317.id, day + 'T13:17', 'off'],
    ] as const) {
      insertColVer(id, 'reminder', '001798178409000-00000', 'dev-old', val);
      insertColVer(id, 'due_date', '001798178401000-00000', 'dev-a', day);
      insertColVer(id, 'due_time', '001798178401000-00000', 'dev-a', '14:00');
      insertColVer(id, 'reminder_intent', '001798178401000-00000', 'dev-a', intentVal);
    }
    // 模拟旧端同库明改 reminder 为 13:17（不改 reminder_intent）与仅改标题
    db.run(
      `UPDATE todo_items SET title = '圆周率 · 改为 13:17', reminder = ?1, updated_at = '2030-05-01T00:00:01.000Z',
         local_version = COALESCE(local_version, 0) + 1 WHERE id = ?2`,
      [day + 'T13:17', edited.id],
    );
    db.run(
      `UPDATE todo_items SET title = '仅改标题 · 旧端', updated_at = '2030-05-01T00:00:01.000Z',
         local_version = COALESCE(local_version, 0) + 1 WHERE id = ?1`,
      [titleOnly.id],
    );
    for (const id of [v5Merged.id, v5LegacyStandalone.id, v5LegacyCleared.id, v5LegacyOffTo1317.id]) {
      db.run(
        `UPDATE todo_items SET updated_at = '2030-05-01T00:00:01.000Z', local_version = 2 WHERE id = ?1`,
        [id],
      );
    }

    const expectFourApis = (id: string, expectedReminder: string | undefined) => {
      expect(repo().getTodoItem(db, id)?.reminder).toBe(expectedReminder);
      expect(repo().listItemsByList(db, list, false).find(r => r.id === id)?.reminder).toBe(expectedReminder);
      expect(repo().listItemsWithChildStats(db, list, false).find(r => r.id === id)?.reminder).toBe(expectedReminder);
      const remRow = repo().listReminderItems(db).find(r => r.id === id);
      expect(remRow?.reminder).toBe(expectedReminder);
    };
    expectFourApis(edited.id, day + 'T13:17');
    expectFourApis(titleOnly.id, day + 'T13:00');
    expectFourApis(v5Merged.id, day + 'T13:00');
    expectFourApis(v5LegacyStandalone.id, day + 'T13:17');
    expectFourApis(v5LegacyCleared.id, undefined);
    expectFourApis(v5LegacyOffTo1317.id, day + 'T13:17');

    for (const id of [edited.id, titleOnly.id, v5Merged.id, v5LegacyStandalone.id, v5LegacyCleared.id, v5LegacyOffTo1317.id]) {
      repo().updateTodoItem(db, id, { dueTime: '16:00' });
    }
    expectFourApis(edited.id, day + 'T13:17');
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [edited.id])).toBe(`fixed:${day}T13:17`);
    expectFourApis(titleOnly.id, day + 'T15:00');
    expectFourApis(v5Merged.id, day + 'T15:00');
    expectFourApis(v5LegacyStandalone.id, day + 'T13:17');
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [v5LegacyStandalone.id])).toBe(`fixed:${day}T13:17`);
    expectFourApis(v5LegacyCleared.id, undefined);
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [v5LegacyCleared.id])).toBe('off');
    expectFourApis(v5LegacyOffTo1317.id, day + 'T13:17');
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [v5LegacyOffTo1317.id])).toBe(`fixed:${day}T13:17`);
  });

  it('含 reminder_intent 列时 createTodoItem 与 updateTodoItem 对纯时钟入参完全对称，新建 13:17 经 14:17->18:00 不误拖移', () => {
    const cols = new Set(db.all<{ name: string }>('PRAGMA table_info(todo_items)').map(row => row.name));
    if (!cols.has('reminder_intent')) db.exec('ALTER TABLE todo_items ADD COLUMN reminder_intent TEXT');
    const list = createList('写入口对称').id;
    const day = '2030-05-01';

    // 1. 预设 13:00 (dueTime 14:00)：create 与 update 后补同值 -> 改 16:00 均移动至 15:00
    const presetCreate = repo().createTodoItem(db, {
      todoListId: list, title: '预设create', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: day + 'T13:00', tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    const presetUpdate = repo().createTodoItem(db, {
      todoListId: list, title: '预设update', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: null, tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    repo().updateTodoItem(db, presetUpdate.id, { reminder: day + 'T13:00' });
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [presetCreate.id])).toBe('relative:60');
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [presetUpdate.id])).toBe('relative:60');
    repo().updateTodoItem(db, presetCreate.id, { dueTime: '16:00' });
    repo().updateTodoItem(db, presetUpdate.id, { dueTime: '16:00' });
    expect(repo().getTodoItem(db, presetCreate.id)?.reminder).toBe(day + 'T15:00');
    expect(repo().getTodoItem(db, presetUpdate.id)?.reminder).toBe(day + 'T15:00');

    // 2. 自定义 13:17 (dueTime 14:00)：create 与 update 均显式落 fixed:13:17，途经 14:17 再改 18:00 严守 13:17
    const customCreate = repo().createTodoItem(db, {
      todoListId: list, title: '自定义create', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: day + 'T13:17', tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    const customUpdate = repo().createTodoItem(db, {
      todoListId: list, title: '自定义update', description: null, priority: 'none',
      dueDate: day, dueTime: '14:00', reminder: null, tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    repo().updateTodoItem(db, customUpdate.id, { reminder: day + 'T13:17' });
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [customCreate.id])).toBe(`fixed:${day}T13:17`);
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [customUpdate.id])).toBe(`fixed:${day}T13:17`);
    for (const id of [customCreate.id, customUpdate.id]) {
      repo().updateTodoItem(db, id, { dueTime: '14:17' });
      repo().updateTodoItem(db, id, { dueTime: '18:00' });
      expect(repo().getTodoItem(db, id)?.reminder).toBe(day + 'T13:17');
      expect(repo().listItemsByList(db, list, false).find(r => r.id === id)?.reminder).toBe(day + 'T13:17');
      expect(repo().listItemsWithChildStats(db, list, false).find(r => r.id === id)?.reminder).toBe(day + 'T13:17');
      expect(repo().listReminderItems(db).find(r => r.id === id)?.reminder).toBe(day + 'T13:17');
    }
  });

  it('带 reminder_intent 列时所有读写入口一致透出三态 reminderOffsetMinutes（固定为 null、相对为数字、无提醒省略）', () => {
    const cols = new Set(db.all<{ name: string }>('PRAGMA table_info(todo_items)').map(row => row.name));
    if (!cols.has('reminder_intent')) db.exec('ALTER TABLE todo_items ADD COLUMN reminder_intent TEXT');
    const offsetOf = (item: unknown) => (item as { reminderOffsetMinutes?: number | null } | null | undefined)?.reminderOffsetMinutes;
    const hasOffset = (item: unknown) => Boolean(item && Object.hasOwn(item as object, 'reminderOffsetMinutes'));
    const list = createList('三态偏移透传').id;
    const day = '2030-11-03';

    // 固定 01:55（先设 due 04:00 创建再改期至 02:10，模拟夏令时回拨日固定提醒）
    const fixed = repo().createTodoItem(db, {
      todoListId: list, title: '固定01:55', description: null, priority: 'none',
      dueDate: day, dueTime: '04:00', reminder: `${day}T01:55`, tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    expect(offsetOf(fixed)).toBeNull();
    const fixedMoved = repo().updateTodoItem(db, fixed.id, { dueTime: '02:10' });
    expect(offsetOf(fixedMoved)).toBeNull();

    // 相对 15m（due 02:10, reminder 01:55）
    const relative = repo().createTodoItem(db, {
      todoListId: list, title: '相对15m', description: null, priority: 'none',
      dueDate: day, dueTime: '02:10', reminder: `${day}T01:55`, tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    expect(offsetOf(relative)).toBe(15);

    // 无提醒（省略 reminderOffsetMinutes 键）
    const none = repo().createTodoItem(db, {
      todoListId: list, title: '无提醒', description: null, priority: 'none',
      dueDate: day, dueTime: '02:10', reminder: null, tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    expect(hasOffset(none)).toBe(false);

    for (const reader of [
      (id: string) => repo().getTodoItem(db, id),
      (id: string) => repo().listItemsByList(db, list, false).find(r => r.id === id),
      (id: string) => repo().listItemsWithChildStats(db, list, false).find(r => r.id === id),
    ]) {
      expect(offsetOf(reader(fixed.id))).toBeNull();
      expect(offsetOf(reader(relative.id))).toBe(15);
      expect(hasOffset(reader(none.id))).toBe(false);
    }
    const reminders = repo().listReminderItems(db);
    expect(offsetOf(reminders.find(r => r.id === fixed.id))).toBeNull();
    expect(offsetOf(reminders.find(r => r.id === relative.id))).toBe(15);

    // 清空提醒后所有读写入口均省略 reminderOffsetMinutes
    const cleared = repo().updateTodoItem(db, relative.id, { reminder: '' });
    expect(hasOffset(cleared)).toBe(false);
    expect(hasOffset(repo().getTodoItem(db, relative.id))).toBe(false);
  });

  it('升级前既有旧行（reminder_intent=NULL）非预设固定提醒经 0/15/16/60 分钟撞预设改期再改 18:00 严守原时刻', () => {
    const cols = new Set(db.all<{ name: string }>('PRAGMA table_info(todo_items)').map(row => row.name));
    if (!cols.has('reminder_intent')) db.exec('ALTER TABLE todo_items ADD COLUMN reminder_intent TEXT');
    const list = createList('升级旧行撞预设保护').id;
    const day = '2031-04-16';
    for (const middle of ['13:17', '13:32', '13:33', '14:17']) {
      const item = repo().createTodoItem(db, {
        todoListId: list, title: '旧课-' + middle, description: null, priority: 'none',
        dueDate: day, dueTime: '16:00', reminder: day + 'T13:17',
        tags: null, parentId: null, attachments: null, repeatJson: null,
      });
      // 模拟 0.20.25 升级后既有旧行：reminder_intent 与 reminder_offset_minutes 均为 NULL
      db.run('UPDATE todo_items SET reminder_intent = NULL WHERE id = ?1', [item.id]);
      const step1 = repo().updateTodoItem(db, item.id, { dueTime: middle });
      expect(step1.reminder).toBe(day + 'T13:17');
      const step2 = repo().updateTodoItem(db, item.id, { dueTime: '18:00' });
      expect(step2.reminder).toBe(day + 'T13:17');
      expect(repo().getTodoItem(db, item.id)?.reminder).toBe(day + 'T13:17');
      expect(repo().listItemsByList(db, list, false).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:17');
      expect(repo().listItemsWithChildStats(db, list, false).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:17');
      expect(repo().listReminderItems(db).find(r => r.id === item.id)?.reminder).toBe(day + 'T13:17');
    }
  });

  it('无截止日旧行与清空截止日后重设撞预设均锁固定提醒，且原预设旧行 0 误锁（B8 #1A/#1B）', () => {
    const cols = new Set(db.all<{ name: string }>('PRAGMA table_info(todo_items)').map(row => row.name));
    if (!cols.has('reminder_intent')) db.exec('ALTER TABLE todo_items ADD COLUMN reminder_intent TEXT');
    const list = createList('无截止日旧行撞预设保护').id;
    const day = '2031-04-16';

    // #1A: 无截止日旧行 (due_date=NULL, reminder=13:17, intent=NULL) -> 补设 14:17 -> 改 18:00 严守 13:17
    const undated = repo().createTodoItem(db, {
      todoListId: list, title: '无截止日旧行', description: null, priority: 'none',
      dueDate: null, dueTime: null, reminder: day + 'T13:17',
      tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    db.run('UPDATE todo_items SET reminder_intent = NULL WHERE id = ?1', [undated.id]);
    expect(repo().updateTodoItem(db, undated.id, { dueDate: day, dueTime: '14:17' }).reminder).toBe(day + 'T13:17');
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [undated.id])).toBe('fixed:' + day + 'T13:17');
    expect(repo().updateTodoItem(db, undated.id, { dueTime: '18:00' }).reminder).toBe(day + 'T13:17');

    // #1B: 16:00/13:17 旧行 -> 先清 dueDate='' -> 重设 14:17 -> 改 18:00 严守 13:17
    const cleared = repo().createTodoItem(db, {
      todoListId: list, title: '清截止再重设', description: null, priority: 'none',
      dueDate: day, dueTime: '16:00', reminder: day + 'T13:17',
      tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    db.run('UPDATE todo_items SET reminder_intent = NULL WHERE id = ?1', [cleared.id]);
    expect(repo().updateTodoItem(db, cleared.id, { dueDate: '' }).reminder).toBe(day + 'T13:17');
    expect(repo().updateTodoItem(db, cleared.id, { dueDate: day, dueTime: '14:17' }).reminder).toBe(day + 'T13:17');
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [cleared.id])).toBe('fixed:' + day + 'T13:17');
    expect(repo().updateTodoItem(db, cleared.id, { dueTime: '18:00' }).reminder).toBe(day + 'T13:17');

    // 全天 09:00 锚点变体: 无截止日旧行 08:00 -> 仅设 dueDate -> 改次日严守 04-16T08:00
    const allDay = repo().createTodoItem(db, {
      todoListId: list, title: '无截止全天锚点', description: null, priority: 'none',
      dueDate: null, dueTime: null, reminder: day + 'T08:00',
      tags: null, parentId: null, attachments: null, repeatJson: null,
    });
    db.run('UPDATE todo_items SET reminder_intent = NULL WHERE id = ?1', [allDay.id]);
    expect(repo().updateTodoItem(db, allDay.id, { dueDate: day }).reminder).toBe(day + 'T08:00');
    expect(db.pluck<string>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [allDay.id])).toBe('fixed:' + day + 'T08:00');
    expect(repo().updateTodoItem(db, allDay.id, { dueDate: '2031-04-17' }).reminder).toBe(day + 'T08:00');

    // 原预设负对照 (15:00/15:45/16:00, intent=NULL) -> 改 18:00 顺移且 intent 仍 NULL (0 误锁)
    for (const [rem, moved] of [['15:00', '17:00'], ['15:45', '17:45'], ['16:00', '18:00']] as const) {
      const preset = repo().createTodoItem(db, {
        todoListId: list, title: '原预设-' + rem, description: null, priority: 'none',
        dueDate: day, dueTime: '16:00', reminder: day + 'T' + rem,
        tags: null, parentId: null, attachments: null, repeatJson: null,
      });
      db.run('UPDATE todo_items SET reminder_intent = NULL WHERE id = ?1', [preset.id]);
      expect(repo().updateTodoItem(db, preset.id, { dueTime: '18:00' }).reminder).toBe(day + 'T' + moved);
      expect(db.pluck<string | null>('SELECT reminder_intent FROM todo_items WHERE id = ?1', [preset.id])).toBeNull();
    }
  });
});
