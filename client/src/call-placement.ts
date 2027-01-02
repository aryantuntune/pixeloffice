import { intersectRect, rectHeight, rectWidth, safePlayRect, type PlayRect } from "./office-viewport";

interface Size { width: number; height: number }
interface Position { left: number; top: number }

interface MenuCallSpace {
  area: PlayRect;
  offerArea?: PlayRect;
  deferOffer?: boolean;
}

/** Keep the real menu and its outer focus ring clear. Use both pockets
 * when the dock and offer cannot share a column. A short menu can leave
 * space for the safety controls even when a whole decision cannot fit. */
export function menuCallSpace(
  view: PlayRect, occupied: readonly PlayRect[], active: boolean, offerHeight: number,
): MenuCallSpace | null {
  const gap = 4;
  const dock = { width: 150, height: 48 };
  const offer = { width: 160, height: offerHeight };
  function find(blocked: readonly PlayRect[], size: Size) {
    const slot = safePlayRect(view, blocked, size, gap);
    return slot && rectWidth(slot) >= size.width && rectHeight(slot) >= size.height ? slot : null;
  }
  if (!active) {
    const area = find(occupied, offer);
    return area ? { area } : null;
  }
  if (offerHeight) {
    const together = find(occupied, { width: 220, height: offerHeight + gap + dock.height });
    if (together) return { area: together };
    const offerArea = find(occupied, offer);
    const area = offerArea && find([...occupied, offerArea], dock);
    if (area && offerArea) return { area, offerArea };
    // A short, wide band can fit both footprints even when the largest
    // offer slot takes up the entire band. Share its spare width.
    const band = find(occupied, {
      width: offer.width + gap + dock.width,
      height: Math.max(offer.height, dock.height),
    });
    if (band) {
      const split = band.left + offer.width + Math.floor((rectWidth(band) - offer.width - gap - dock.width) / 2);
      return {
        offerArea: { ...band, right: split },
        area: { ...band, left: split + gap },
      };
    }
  }
  const area = find(occupied, dock);
  return area ? { area, deferOffer: !!offerHeight } : null;
}

/** Only clamp the effective position. A drag preference survives temporary
 * keyboard, zoom and orientation changes in layout-viewport coordinates. */
export function boundedCallRect(view: PlayRect, size: Size, position: Position): PlayRect | null {
  const { width, height } = size;
  if (!(width > 0 && height > 0 && width <= rectWidth(view) && height <= rectHeight(view))) return null;
  const left = Math.max(view.left, Math.min(position.left, view.right - width));
  const top = Math.max(view.top, Math.min(position.top, view.bottom - height));
  return { left, top, right: left + width, bottom: top + height };
}

interface CompactControls {
  toggle?: PlayRect;
  drawer?: PlayRect;
  meetingRow?: { rect: PlayRect; minHeight: number; warning?: PlayRect };
  map?: PlayRect;
  mapButton?: PlayRect;
  chat?: PlayRect;
  cards?: PlayRect;
  walk?: PlayRect;
}

/** Keep the path to another profile usable while a second call rings.
 * The drawer scrolls on its own. Its cap must depend on the available
 * space, never its previous (possibly constrained) height. */
export function compactCallSpace(
  bounds: PlayRect, controls: CompactControls, active: boolean, incoming: boolean,
): { area: PlayRect; teamHeight?: number; offerArea?: PlayRect } {
  const { toggle, drawer, meetingRow, map, mapButton, chat, cards, walk } = controls;
  const gap = 4;
  const area = { left: bounds.left, right: bounds.right, bottom: bounds.bottom,
    top: toggle ? Math.max(bounds.top, toggle.bottom + gap) : bounds.top };
  const minWidth = Math.min(220, rectWidth(bounds));
  const minHeight = active && incoming ? 100 : 48; // 42px actions, borders, padding and a gap
  // The meeting row stays in the HUD. Fit the dock and the independently
  // scrollable offer below it, even when the toolbar is hidden.
  if ((active || incoming) && meetingRow && intersectRect(area, meetingRow.rect)) {
    const top = Math.ceil(meetingRow.rect.bottom + gap);
    const bottom = Math.floor(chat ? Math.min(area.bottom, chat.top - gap) : area.bottom);
    // Keep the entire column, including the scroll cue, beside Team.
    const right = drawer ? Math.min(area.right, drawer.left - gap) : area.right;
    const below = { left: area.left, right, top, bottom };
    const { warning } = meetingRow;
    const obstacles = [warning, map, cards, walk].filter((r): r is PlayRect => !!r);
    // The walking notice can leave a narrower column beside it. The compact
    // card keeps two readable buttons and a scroll cue within 160px.
    const width = warning && intersectRect(below, warning) ? 160 : minWidth;
    const stripHeight = drawer ? 46 : 48;
    const height = active && incoming
      ? Math.max(minHeight, meetingRow.minHeight + stripHeight + gap)
      : Math.max(minHeight, meetingRow.minHeight);
    const slot = safePlayRect(below, obstacles, { width, height }, gap);
    // A centered walking notice can divide the band into two pockets.
    // Keep the roster in the wider pocket and the safety buttons together.
    if (active && incoming && warning && slot && rectWidth(slot) >= width &&
        rectWidth(slot) < minWidth && rectHeight(slot) >= meetingRow.minHeight) {
      const strip = safePlayRect(below, [...obstacles, slot], { width: 150, height: 58 }, gap);
      if (strip && rectWidth(strip) >= 150 && rectHeight(strip) >= 58) {
        return { area: strip, offerArea: slot };
      }
    } else if (slot && rectWidth(slot) >= width && rectHeight(slot) >= height) {
      return { area: slot };
    }
  }
  if (drawer) {
    const side = { ...area, right: drawer.left - gap };
    if (rectWidth(side) >= minWidth) {
      if (chat && chat.top - gap - side.top >= minHeight) side.bottom = chat.top - gap;
      return { area: side };
    }
    // A short strip above Team also contains the toolbar. Prefer a full
    // invitation below the drawer, keeping Map and the chat editor clear.
    const reserve = (active ? 64 : 0) + (incoming ? 184 : 0) + (active && incoming ? gap : 0);
    const needed = drawer.top + 68 + gap + reserve;
    const above = Math.min(drawer.top, toggle?.top ?? drawer.top) - gap;
    const chatEdge = chat ? Math.min(bounds.bottom, chat.top - gap) : bounds.bottom;
    const mapEdge = mapButton ? Math.min(chatEdge, mapButton.top - gap) : chatEdge;
    if (chatEdge < needed && above - bounds.top >= minHeight) {
      return { area: { ...area, top: bounds.top, bottom: above } };
    }
    // Keep a complete 44px roster action, scroll padding and focus outline.
    const bottom = mapEdge >= needed ? mapEdge : chatEdge >= needed ? chatEdge : bounds.bottom;
    const teamHeight = Math.max(68, bottom - drawer.top - reserve - gap);
    const top = Math.min(drawer.bottom, drawer.top + teamHeight) + gap;
    return { area: { ...area, top, bottom }, teamHeight };
  }

  const play = chat && chat.top - gap - area.top >= minHeight ? { ...area, bottom: chat.top - gap } : area;
  // Two columns leave the editor usable when even the compact controls and
  // an incoming decision cannot stack between the toolbar and chat.
  if (active && incoming && chat && mapButton && chat.top - gap - area.top < minHeight) {
    const strip = { ...area, right: Math.min(area.left + 124, mapButton.left - gap), bottom: chat.top - gap };
    const offerArea = { ...area, left: strip.right + gap, bottom: mapButton.top - 2 };
    if (rectWidth(strip) >= 120 && rectHeight(strip) >= 90 && rectWidth(offerArea) >= 156 && rectHeight(offerArea) >= 32) {
      return { area: strip, offerArea };
    }
  }
  // Prefer a clear Map and optional cards. If the map fills the screen,
  // protect its collapse button even when the remaining map must scroll behind the call.
  for (const obstacles of [[map, cards, walk], [mapButton ?? map, walk]]) {
    const visible = obstacles.filter((r): r is PlayRect => !!r);
    if (!visible.length) return { area: play };
    const free = safePlayRect(play, visible, { width: minWidth, height: minHeight }, gap);
    if (free && rectWidth(free) >= minWidth && rectHeight(free) >= minHeight) return { area: free };
  }
  if (walk) {
    const free = safePlayRect(play, [walk], { width: minWidth, height: minHeight }, gap);
    if (free && rectWidth(free) >= minWidth && rectHeight(free) >= minHeight) return { area: free };
  }
  if (mapButton) {
    const above = { ...area, bottom: mapButton.top - gap };
    if (rectHeight(above) >= minHeight) return { area: above };
    // In a very short landscape window two rows of media buttons can fit
    // beside Map. Placing the camera button below it would cover the editor.
    const side = { ...play, right: mapButton.left - gap };
    if (active && !incoming && rectWidth(side) >= 120 && rectHeight(side) >= 90) return { area: side };
    const below = { ...area, top: mapButton.bottom + gap };
    if (rectHeight(below) >= minHeight) return { area: below };
  }
  return { area: play };
}

/** Try logical sides, then above/below. The dock and the inbox may move
 * independently, so include corners formed by two different surfaces. */
export function fitCallCard(
  view: PlayRect, size: Size, obstacles: readonly PlayRect[], rtl = false,
): PlayRect | null {
  const middle = {
    left: (view.left + view.right - size.width) / 2,
    top: (view.top + view.bottom - size.height) / 2,
  };
  const gap = 12;
  const reserved = obstacles.map(b => ({
    left: b.left - gap, right: b.right + gap, top: b.top - gap, bottom: b.bottom + gap,
  }));
  const xs = reserved.flatMap(b => {
    const sides = [b.left - size.width, b.right];
    return rtl ? sides.reverse() : sides;
  });
  const ys = reserved.flatMap(b => [b.top - size.height, b.bottom]);
  for (const top of [middle.top, ...ys]) {
    for (const left of top === middle.top ? [...xs, middle.left] : [middle.left, ...xs]) {
      const fit = boundedCallRect(view, size, { left, top });
      if (fit && !reserved.some(b => intersectRect(fit, b))) return fit;
    }
  }
  return null;
}
