import { createContextActions } from '../contextActions';

export function createContextRefSlice(
  ...args: Parameters<typeof createContextActions>
) {
  return createContextActions(...args);
}
