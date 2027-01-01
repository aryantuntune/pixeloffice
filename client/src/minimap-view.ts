import type { OfficeMap, PlayerSnapshot, TilePos } from "@pixeloffice/shared";
import { onFloor, type DisplayFloor } from "./floor-display";
import { compactOffice } from "./office-viewport";

/** Legacy stored "1"/"0" choices remain explicit. An absent/invalid choice
 * follows the current viewport without ever writing a preference. */
export function minimapPreference(raw: string | null): boolean | undefined {
  return raw === "1" ? true : raw === "0" ? false : undefined;
}
export function minimapCollapsed(preference: boolean | undefined, width: number, height: number): boolean {
  return preference ?? compactOffice(width,height);
}

const MARGIN = 5; // 3.2px self marker plus outline and anti-aliasing
const HEAD = 34; // 32px header and the two outer borders
const MIN_PICTURE_HEIGHT = 20;
export const MIN_OPEN_MAP_HEIGHT = HEAD + MIN_PICTURE_HEIGHT;
const BOTTOM = 104; // keep the two admin controls clear
const GAP = 10;
const TEAM = 320; // Header, presence group, three full rows and two empty summaries.

export interface MinimapFrame {
  width: number;
  height: number;
  left: number;
  top: number;
  scale: number;
  pixelsWide: number;
  pixelsHigh: number;
  beside: boolean;
  showPlaces: boolean;
  sidebarBottom: number;
}

export function minimapFrame(
  floor: Pick<OfficeMap, "width" | "height">,
  viewport: { width: number; height: number; dpr: number; top: number },
  folded = false,
  withPlaces = false,
): MinimapFrame {
  // Keep the original collapse control and picture when the two 44px
  // targets cannot fit above the existing dock and launchers.
  const space = viewport.height - viewport.top - BOTTOM - GAP;
  const showPlaces = withPlaces && !folded && space >= MIN_OPEN_MAP_HEIGHT + 12;
  const head = showPlaces ? HEAD + 12 : HEAD;
  const available = space - head;
  // Short desktop windows put the map next to Team. On phones Team is
  // a drawer and replaces the minimap while the drawer is open.
  const drawer = compactOffice(viewport.width, viewport.height);
  // A side map must clear a 3-tile corridor at the camera centre even
  // at 2x zoom. Below that width keep a shorter map underneath Team.
  const besideWidth = Math.floor(viewport.width / 2) - 96 - 288 - 2; // rail, gutter and borders
  const beside = !drawer && available < TEAM + 64 && besideWidth >= 112;
  const budget = drawer || beside ? available : Math.max(64, available - TEAM);
  const limit = beside ? Math.min(176, besideWidth) : drawer && folded ? 112 : 176;
  const width = Math.max(48, Math.min(limit, Math.floor(viewport.width) - 26));
  const max = Math.max(MIN_PICTURE_HEIGHT, Math.min(152, Math.floor(budget)));
  const height = Math.min(max, Math.max(36, Math.ceil((width - 2 * MARGIN) * floor.height / floor.width) + 2 * MARGIN));
  const scale = Math.min((width - 2 * MARGIN) / floor.width, (height - 2 * MARGIN) / floor.height);
  const dpr = Math.max(1, Math.min(3, viewport.dpr || 1));
  return {
    width, height, scale, beside, showPlaces,
    left: (width - floor.width * scale) / 2,
    top: (height - floor.height * scale) / 2,
    pixelsWide: Math.round(width * dpr),
    pixelsHigh: Math.round(height * dpr),
    sidebarBottom: BOTTOM + GAP + (beside || drawer ? 0 : head + (folded ? 0 : height)),
  };
}

/** Adjacent tiles share exactly the same edge, even at subpixel scales. */
export function minimapWall(frame: MinimapFrame, tile: TilePos) {
  const { left, top, scale } = frame;
  return {
    left: left + tile.x * scale, right: left + (tile.x + 1) * scale,
    top: top + tile.y * scale, bottom: top + (tile.y + 1) * scale,
  };
}

export interface Marker {
  sessionId: string;
  presence: PlayerSnapshot["presence"];
  npc: boolean;
  self: boolean;
  x: number;
  y: number;
}

export function markers(
  floor: DisplayFloor, frame: MinimapFrame, players: Iterable<PlayerSnapshot>, selfId: string, hideNpcs: boolean,
): Marker[] {
  const out: Marker[] = [];
  let self: Marker | undefined;
  for (const player of players) {
    if ((hideNpcs && player.isNpc) || !onFloor(floor, player)) continue;
    const marker: Marker = {
      sessionId: player.sessionId, presence: player.presence, self: player.sessionId === selfId, npc: !!player.isNpc,
      x: frame.left + (player.x + 0.5) * frame.scale,
      y: frame.top + (player.y + 0.5) * frame.scale,
    };
    if (marker.self) self = marker;
    else out.push(marker);
  }
  if (self) out.push(self);
  return out;
}

export function nearestMarker(
  points: Marker[], frame: MinimapFrame, rect: Pick<DOMRect, "width" | "height" | "left" | "top">,
  clientX: number, clientY: number,
): string | undefined {
  if (rect.width <= 0 || rect.height <= 0) return;
  const x = (clientX - rect.left) * frame.width / rect.width;
  const y = (clientY - rect.top) * frame.height / rect.height;
  if (x < 0 || x > frame.width || y < 0 || y > frame.height) return;
  let best: string | undefined;
  let distance = 8 * 8;
  for (const point of points) {
    const d = (point.x - x) ** 2 + (point.y - y) ** 2;
    if (d <= distance) {
      distance = d;
      best = point.sessionId;
    }
  }
  return best;
}
