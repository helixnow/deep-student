import type { DisplayMode } from '../core/types';

/** Shared by the drag preview and window announcements. */
export const TILE_ZONE_I18N_KEY: Partial<Record<DisplayMode, string>> = {
  'tiled-left': 'tile.zone.left',
  'tiled-right': 'tile.zone.right',
  'tiled-tl': 'tile.zone.topLeft',
  'tiled-tr': 'tile.zone.topRight',
  'tiled-bl': 'tile.zone.bottomLeft',
  'tiled-br': 'tile.zone.bottomRight',
  'tiled-top': 'tile.zone.top',
  'tiled-bottom': 'tile.zone.bottom',
};
