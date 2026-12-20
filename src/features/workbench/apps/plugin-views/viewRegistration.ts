import type { SlotEntry } from '@/ui-kernel/slots';

// 撤销后立即重注册时，插件、视图、版本和组件都可能相同，只有槽位条目是新对象。
const ids = new WeakMap<SlotEntry<unknown>, string>();
let nextId = 0;

export function viewRegistrationId(entry: SlotEntry<unknown>): string {
  let id = ids.get(entry);
  if (!id) {
    id = String(++nextId);
    ids.set(entry, id);
  }
  return id;
}
