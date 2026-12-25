// Unified dispatch registry mapping all 21 agent browser tools to cohesive handler modules.

import { handleBatch } from '../batch-action-runner.ts';
import type { BrowserToolHandler } from './context.ts';
import { FILES_LEARNING_HANDLERS } from './files-learning.ts';
import { INSPECTION_HANDLERS } from './inspection.ts';
import { INTERACTION_HANDLERS } from './interaction.ts';
import { NAVIGATION_HANDLERS } from './navigation.ts';

export const BROWSER_TOOL_HANDLERS: Readonly<Record<string, BrowserToolHandler>> = {
  ...NAVIGATION_HANDLERS,
  ...INTERACTION_HANDLERS,
  ...INSPECTION_HANDLERS,
  ...FILES_LEARNING_HANDLERS,
  browser_batch: handleBatch,
};
