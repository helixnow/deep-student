import type { GetState, SetState } from './types';
import { createMessageSlice } from './slices/messageSlice';
import { createMessageRegenerateSlice } from './slices/messageRegenerateSlice';

/**
 * Chat V2 消息操作组合入口（具体实现已拆分至 `./slices/messageSlice` 与 `./slices/messageRegenerateSlice`）。
 */
export function createMessageActions(
  set: SetState,
  getState: GetState,
) {
  return {
    ...createMessageSlice(set, getState),
    ...createMessageRegenerateSlice(set, getState),
  };
}
