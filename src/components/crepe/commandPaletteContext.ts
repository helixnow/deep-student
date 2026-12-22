import { createContext } from 'react';
import type { CrepePluginsOptions } from './plugins/options';

/** Shared by notes, templates and the development editor. Standalone editors may omit it. */
export const CrepeCommandPaletteContext = createContext<CrepePluginsOptions['requestCommandPalette']>(undefined);
