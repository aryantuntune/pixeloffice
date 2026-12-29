import { PRESENCE_META, type AreaType } from "@pixeloffice/shared";
import type { DisplayFloor } from "../floor-display";
import { markers, minimapCollapsed, minimapFrame, minimapPreference, minimapWall, nearestMarker, type Marker, type MinimapFrame } from "../minimap-view";
import type { Store } from "./state";
import { hudRows } from "./hud-rows";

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
  /** Live "hide NPCs" toggle — when true, NPC dots are omitted. */
  isNpcHidden(): boolean;
}

export interface MinimapHandle {
  /** Redraw from the current store snapshot (call on every store change). */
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

  const canvas = document.createElement("canvas");
  canvas.className = "minimap-canvas";
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Current floor. Use Team to locate someone with the keyboard.");
  const ctx = canvas.getContext("2d");
  const background = document.createElement("canvas");
  const base = background.getContext("2d");
  wrap.append(toggle, canvas);
  hudRows(parent).append(wrap);

  let preference = readCollapsed();
  let deferred = false;
  let collapsed = true;
  let current: DisplayFloor | null = null;
  let frame: MinimapFrame | undefined;
  let hits: Marker[] = [];
  const topBar = parent.querySelector<HTMLElement>(".hud-topbar");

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
    }, !visible);
    frame = next;
    parent.style.setProperty("--team-top", top + "px");
    parent.style.setProperty("--team-bottom", next.sidebarBottom + "px");
    wrap.classList.toggle("beside", next.beside);
    wrap.classList.toggle("collapsed", !visible);
    wrap.style.width = next.width + 2 + "px";
    canvas.hidden = !visible;
    toggle.setAttribute("aria-expanded", String(visible));
    toggle.setAttribute("aria-label", collapsed ? "Expand minimap" : compact ? "Collapse minimap (walking paused while expanded)" : "Collapse minimap");
    title.textContent = visible && compact ? "Map · walking paused" : "Map";
    toggle.disabled = !current || !usable;
    caret.textContent = !current ? "…" : collapsed ? "▸" : "▾";
    hits = [];
    if (!visible || !current || !ctx || !base) {
      canvas.width = background.width = 0;
      return;
    }
    const { width, height, pixelsWide, pixelsHigh } = next;
    for (const c of [base, ctx]) {
      c.canvas.width = pixelsWide;
      c.canvas.height = pixelsHigh;
      c.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
    }
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";
    drawMap(base, current, next);
  }

  function render(): void {
    const state = store.get();
    if (current !== state.floor || !frame) {
      current = state.floor;
      layout();
    }
    if (!current || !frame || canvas.hidden || !ctx) return;
    ctx.drawImage(background, 0, 0, frame.width, frame.height);
    hits = markers(current, frame, state.players.values(), state.selfId, cb.isNpcHidden());
    ctx.save();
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
  }

  function resize() {
    frame = undefined;
    render();
  }
  toggle.onclick = () => {
    deferred = false;
    preference = !collapsed;
    writeCollapsed(preference);
    resize();
  };
  canvas.onclick = e => {
    if (canvas.hidden || !frame || current !== store.get().floor) return;
    const id = nearestMarker(hits, frame, canvas.getBoundingClientRect(), e.clientX, e.clientY);
    if (id) cb.onLocate(id);
  };

  // Opening an invitation changes the top bar height. Resizing the minimap
  // during that delivery invalidates the compact HUD's own observed bounds.
  let pending: number | undefined;
  let disposed = false;
  const observer = new ResizeObserver(() => {
    if (disposed || pending !== undefined) return;
    pending = window.requestAnimationFrame(() => {
      pending = undefined;
      if (!disposed) resize();
    });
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
      observer.disconnect();
      if (pending !== undefined) window.cancelAnimationFrame(pending);
      window.removeEventListener("resize", resize);
      viewport?.removeEventListener("resize", resize);
      parent.style.removeProperty("--team-top");
      parent.style.removeProperty("--team-bottom");
      canvas.onclick = toggle.onclick = null;
      wrap.remove();
    },
  };
}
