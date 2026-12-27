/** Checked in the full renderer program so even a type import in an unrelated page is visible. */
import type { Context, Events } from '@deepseek-ai/cordis';

type Absent<T extends never> = T;
export type RendererService = Context['ui'];
export type NoHostServices = Absent<Extract<'commands' | 'backendEvents' | 'uiEvents' | 'app' | 'shell' | 'protocols', keyof Context>>;
export type NoHostEvents = Absent<Extract<'host/window' | 'host/exiting', keyof Events>>;
