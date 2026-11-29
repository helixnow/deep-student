import { createStreamActions } from '../streamActions';
import type { GetState, SetState } from '../types';

export function createStreamSlice(set: SetState, getState: GetState) {
  return createStreamActions(set, getState);
}
