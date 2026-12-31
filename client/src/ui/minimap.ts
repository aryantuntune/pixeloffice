import { PRESENCE_META, type AreaType } from "@pixeloffice/shared";
import { onFloor, type DisplayFloor } from "../floor-display";
import { MapPlaces } from "../map-places";
import { markers, minimapCollapsed, minimapFrame, minimapPreference, minimapWall, nearestMarker, type Marker, type MinimapFrame } from "../minimap-view";
import type { Store } from "./state";
import { hudRows } from "./hud-rows";
import { openPlaces } from "./places";
import { retainLeaveFocus } from "./team-focus";

const COLLAPSE_KEY = "pixeloffice.minimap.collapsed";

// Area fills — muted tints echoing the in-game floor palette. Display-only.
const AREA_FILL: Record<AreaType, string> = {
  RECEPTION: "#536959",
  DEPARTMENT: "#354d46",
  MEETING_ROOM: "#43554f",
  COFFEE: "#68583f",
  LOUNGE: "#554b46",
};
const WALL_FILL = "#162b23";
const BG_FILL = "#24352d";
const PEER_RIM = 1.2;

export interface MinimapCallbacks {
  /** Pan the camera to a player (never moves the avatar). */
  onLocate(sessionId: string): void;
  onPlacesOpenChange?(open: boolean): void;
  /** Live "hide NPCs" toggle — when true, NPC dots are omitted. */
  isNpcHidden(): boolean;
}

export interface MinimapHandle {
  /** Invalidate the map on a store change. One frame reads the latest snapshot. */
  render(): void;
  /** Give an explicitly reopened invitation room without changing the saved Map preference. */
  deferForInvitation(defer: boolean): void;
  destroy(): void;
}

function readCollapsed(): boolean | undefined {
  try {
    return minimapPreference(localStorage.getItem(COLLAPSE_KEY));
  } catch {
    return undefined;
  }
}
function writeCollapsed(v: boolean): void {
  try {
    localStorage.setItem(COLLAPSE_KEY, v ? "1" : "0");
  } catch {
    /* private mode — collapse just won't persist */
  }
}

export function mountMinimap(parent: HTMLElement, store: Store, cb: MinimapCallbacks): MinimapHandle {
  const wrap = document.createElement("div");
  wrap.className = "minimap";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "minimap-head minimap-toggle";
  const title = document.createElement("span");
  title.className = "minimap-title";
  title.textContent = "Map";
  const caret = document.createElement("span");
  toggle.append(title, caret);
  const controls = document.createElement("div");
  controls.className = "minimap-controls";
  const placesButton = document.createElement("button");
  placesButton.type = "button";
  placesButton.className = "minimap-places";
  placesButton.setAttribute("aria-haspopup", "dialog");
  placesButton.textContent = "Places";
  placesButton.hidden = true;
  controls.append(toggle, placesButton);

  const canvas = document.createElement("canvas");
  canvas.className = "minimap-canvas";
  canvas.setAttribute("role", "img");
  const description = "Current floor. Use Team to locate someone with the keyboard.";
  canvas.setAttribute("aria-label", description);
  const ctx = canvas.getContext("2d");
  const background = document.createElement("canvas");
  const base = background.getContext("2d");
  wrap.append(controls, canvas);
  hudRows(parent).append(wrap);

  let preference = readCollapsed();
  let deferred = false;
  let collapsed = true;
  let current: DisplayFloor | null = null;
  let frame: MinimapFrame | undefined;
  let backgroundFrame: MinimapFrame | undefined;
  let painted: { frame: MinimapFrame; hits: Marker[] } | undefined;
  let pending: number | undefined;
  let measure = false;
  let disposed = false;
  const places = new MapPlaces();
  let closePlaces: (() => void) | undefined;
  const team = parent.querySelector<HTMLElement>(".hud-sidebar");
  const topBar = parent.querySelector<HTMLElement>(".hud-topbar");

  function updateHighlight() {
    const place = places.highlight;
    const label = place ? "Highlighted on map · " + place.name + " · " + places.floorName : "";
    placesButton.toggleAttribute("data-highlight", !!place);
    placesButton.textContent = place ? "Places ✓" : "Places";
    placesButton.setAttribute("aria-label", place ? "Places. " + label : "Places");
    placesButton.title = label;
    canvas.setAttribute("aria-label", place ? label + ". " + description : description);
    schedule();
  }

  placesButton.onclick = () => {
    if (disposed || covered() || placesButton.hidden || closePlaces || !places.floorName ||
        placesButton.closest("[inert]") || !placesButton.isConnected ||
        placesButton.checkVisibility?.({ checkVisibilityCSS: true }) === false) return;
    closePlaces = openPlaces({
      parent, places, changed: updateHighlight,
      closed() {
        closePlaces = undefined;
        cb.onPlacesOpenChange?.(false);
        if (!disposed && !covered() && !placesButton.hidden && !placesButton.closest("[inert]") &&
            document.activeElement === document.body) placesButton.focus({ preventScroll: true });
      },
    });
    cb.onPlacesOpenChange?.(true);
  };

  function drawMap(c: CanvasRenderingContext2D, floor: DisplayFloor, box: MinimapFrame): void {
    const { left, top, width, height, scale } = box;
    c.fillStyle = BG_FILL;
    c.fillRect(0, 0, width, height);
    c.fillStyle = "#2c3d37";
    c.fillRect(left, top, floor.width * scale, floor.height * scale);
    // areaAt returns the first matching area. Paint it last on overlapping plans.
    for (let i = floor.areas.length - 1; i >= 0; i--) {
      const a = floor.areas[i];
      c.fillStyle = AREA_FILL[a.type] ?? "#2c3d37";
      c.fillRect(left + a.x * scale, top + a.y * scale, a.w * scale, a.h * scale);
    }
    c.fillStyle = WALL_FILL;
    // Fill the union once so adjacent tiles meet without darkening the
    // seams or extending either wall into a narrow aisle.
    c.beginPath();
    for (const tile of floor.walls) {
      const wall = minimapWall(box, tile);
      c.rect(wall.left, wall.top, wall.right - wall.left, wall.bottom - wall.top);
    }
    c.fill();
  }

  function layout(): void {
    measure = false;
    const viewport = window.visualViewport;
    const viewportWidth = viewport && Number.isFinite(viewport.width) ? Math.max(0,viewport.width) : window.innerWidth;
    const viewportHeight = viewport && Number.isFinite(viewport.height) ? Math.max(0,viewport.height) : window.innerHeight;
    const rootWidth = Math.min(viewportWidth, parent.clientWidth || viewportWidth);
    const rootHeight = Math.min(viewportHeight, parent.clientHeight || viewportHeight);
    const compact = minimapCollapsed(undefined, viewportWidth, viewportHeight);
    if (!compact) deferred = false;
    collapsed = deferred || minimapCollapsed(preference, viewportWidth, viewportHeight);
    const top = Math.max(viewportWidth <= 820 ? 108 : 64, (topBar?.offsetHeight ?? 0) + 20);
    const usable = rootWidth > 0 && rootHeight > 0;
    const visible = usable && !collapsed && !!current && !!ctx && !!base;
    const next = minimapFrame(current ?? { width: 1, height: 1 }, {
      width: rootWidth, height: rootHeight, dpr: window.devicePixelRatio, top,
    }, !visible, !!places.floorName);
    frame = next;
    parent.style.setProperty("--team-top", top + "px");
    parent.style.setProperty("--team-bottom", next.sidebarBottom + "px");
    wrap.classList.toggle("beside", next.beside);
    wrap.classList.toggle("collapsed", !visible);
    wrap.style.width = next.width + 2 + "px";
    canvas.hidden = !visible;
    placesButton.hidden = !next.showPlaces;
    if (!next.showPlaces) closePlaces?.();
    toggle.setAttribute("aria-expanded", String(visible));
    toggle.setAttribute("aria-label", collapsed ? "Expand minimap" : compact ? "Collapse minimap (walking paused while expanded)" : "Collapse minimap");
    title.textContent = visible && compact ? "Map · walking paused" : "Map";
    toggle.disabled = !current || !usable;
    caret.textContent = !current ? "…" : collapsed ? "▸" : "▾";
    if (visible) {
      canvas.style.width = next.width + "px";
      canvas.style.height = next.height + "px";
    }
  }

  function paint(): void {
    const state = store.get();
    if (!current || current !== state.floor || !frame || canvas.hidden || !ctx || !base) return;
    if (backgroundFrame !== frame) {
      const { width, height, pixelsWide, pixelsHigh } = frame;
      for (const c of [base, ctx]) {
        if (c.canvas.width !== pixelsWide) c.canvas.width = pixelsWide;
        if (c.canvas.height !== pixelsHigh) c.canvas.height = pixelsHigh;
        c.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
      }
      drawMap(base, current, frame);
      backgroundFrame = frame;
    }
    ctx.drawImage(background, 0, 0, frame.width, frame.height);
    const hits = markers(current, frame, state.players.values(), state.selfId, cb.isNpcHidden());
    ctx.save();
    if (places.highlight) {
      const { left, top, scale } = frame;
      ctx.fillStyle = "rgba(255, 225, 140, .35)";
      ctx.strokeStyle = "#fff6d2";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([3, 2]);
      for (const { x, y, w, h } of places.highlight.areas) {
        const dx = left + x * scale, dy = top + y * scale;
        ctx.fillRect(dx, dy, w * scale, h * scale);
        ctx.strokeRect(dx, dy, w * scale, h * scale);
      }
      ctx.setLineDash([]);
    }
    for (const dot of hits) {
      ctx.globalAlpha = dot.npc ? 0.5 : 1;
      ctx.beginPath();
      // Inset the peer stroke to keep its original 5.2 px diameter.
      ctx.arc(dot.x, dot.y, dot.self ? 3.2 : 2.6 - PEER_RIM / 2, 0, Math.PI * 2);
      ctx.fillStyle = PRESENCE_META[dot.presence].color;
      ctx.fill();
      // Keep the bot fill subdued without losing its edge against the floor.
      ctx.globalAlpha = dot.npc ? 0.95 : 1;
      ctx.lineWidth = dot.self ? 1.4 : PEER_RIM;
      ctx.strokeStyle = dot.self ? "#ffffff" : "#fff8e4";
      ctx.stroke();
    }
    ctx.restore();
    painted = { frame, hits };
  }

  // The HUD and Team own these classes. Movement never needs a layout read.
  function covered(): boolean {
    return document.hidden || parent.hidden || parent.classList.contains("hud-hidden") ||
      (parent.classList.contains("compact-office") && !!team && !team.classList.contains("collapsed"));
  }

  function invalidate() {
    if (pending !== undefined) window.cancelAnimationFrame(pending);
    pending = undefined;
    painted = undefined;
  }

  function schedule() {
    if (disposed) return;
    if (covered() || (!measure && canvas.hidden)) return invalidate();
    if (pending !== undefined) return;
    const ticket = window.requestAnimationFrame(() => {
      if (disposed || pending !== ticket) return;
      pending = undefined;
      if (covered()) return invalidate();
      if (measure) layout();
      paint();
    });
    pending = ticket;
  }

  function render(): void {
    if (disposed) return;
    const state = store.get();
    const floor = state.floor;
    const replaced = places.update(state);
    if (current !== floor || !frame || replaced) {
      // Even a new layout for the same floor ID retires all old hit targets.
      const restore = !current && floor ? retainLeaveFocus(parent) : undefined;
      invalidate();
      current = floor;
      layout();
      if (replaced) {
        closePlaces?.();
        updateHighlight();
      }
      restore?.();
    }
    schedule();
  }

  function resize() {
    if (disposed) return;
    layout();
    schedule();
  }
  toggle.onclick = () => {
    deferred = false;
    preference = !collapsed;
    writeCollapsed(preference);
    resize();
  };
  canvas.onclick = e => {
    const state = store.get();
    if (disposed || !painted || covered() || canvas.hidden || current !== state.floor) return;
    // Movement can be queued. Pick from the bitmap on screen, then confirm
    // the selected player is still visible on the current floor.
    const id = nearestMarker(painted.hits, painted.frame, canvas.getBoundingClientRect(), e.clientX, e.clientY);
    const player = id && state.players.get(id);
    if (player && onFloor(current, player) && !(player.isNpc && cb.isNpcHidden())) cb.onLocate(player.sessionId);
  };

  function visibilityChanged() {
    if (covered()) closePlaces?.();
    if (covered() || !painted) schedule();
  }
  const visibility = new MutationObserver(visibilityChanged);
  visibility.observe(parent, { attributes: true, attributeFilter: ["class", "hidden"] });
  if (team) visibility.observe(team, { attributes: true, attributeFilter: ["class"] });
  document.addEventListener("visibilitychange", visibilityChanged);

  // Measure top-bar changes outside observer delivery, using the same frame
  // as any queued markers. The compact HUD also observes these bounds.
  const observer = new ResizeObserver(() => {
    measure = true;
    schedule();
  });
  if (topBar) observer.observe(topBar);
  observer.observe(parent);
  const viewport = window.visualViewport;
  window.addEventListener("resize", resize);
  viewport?.addEventListener("resize", resize);
  render();
  return {
    render,
    deferForInvitation(defer) {
      if (defer === deferred || (defer && collapsed)) return;
      deferred = defer;
      resize();
    },
    destroy() {
      disposed = true;
      closePlaces?.();
      invalidate();
      observer.disconnect();
      visibility.disconnect();
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("resize", resize);
      viewport?.removeEventListener("resize", resize);
      parent.style.removeProperty("--team-top");
      parent.style.removeProperty("--team-bottom");
      canvas.onclick = toggle.onclick = placesButton.onclick = null;
      wrap.remove();
    },
  };
}
