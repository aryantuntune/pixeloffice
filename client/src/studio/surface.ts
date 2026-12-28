import {
  FloorNavigation, TILE, type Floor, type Furniture, type Portal, type TilePos,
} from "@pixeloffice/shared";
import { floorKeys, floorTiles } from "../game/floor-tiles";
import { fitSign, signPlanner } from "../game/room-signs";
import { wallFinish } from "../game/wall-faces";
import { TEX } from "../game/textures";
import { canPaintVariant, paintFurniture } from "../game/furniture-art";
import { availablePiece, furniturePlan, nativeFrame, type FurniturePiece } from "../game/furniture-plan";
import { trappedTiles, type WallPreview } from "./walls";
import { changedTiles, touchesTiles } from "./redraw";
import type { Box, Item } from "./items";
import type { PlacementPreview } from "./placement";

export type Sprite = (key: string) => HTMLCanvasElement | null;
export type Guide = "grid" | "rooms" | "collision" | "seats" | "access" | "trapped";
export interface Overlay {
  selected?: Item;
  hovered?: Item;
  cursor?: TilePos;
  ghost?: Item;
  blocked?: boolean;
  marker?: TilePos;
  placed?: TilePos[];
  wall?: WallPreview;
  placement?: PlacementPreview;
  guides: Set<Guide>;
}

function makeArtwork({ kind, w, h }: Pick<Furniture, "kind" | "w" | "h">) {
  const art = document.createElement("canvas");
  art.width = w * TILE;
  art.height = h * TILE;
  const context = art.getContext("2d");
  if (!context) throw new Error("No variant drawing context");
  paintFurniture(context, kind, w, h);
  return art;
}

/** One static bitmap, refreshed only for changed floor geometry. Cap at
 * 2048 per side so opening a large floor does not allocate a 4k canvas. */
export function renderFloor(canvas: HTMLCanvasElement, floor: Floor, sprite: Sprite, maxSide = 2048) {
  return raster(canvas, floor, sprite, maxSide);
}

function raster(
  canvas: HTMLCanvasElement, floor: Floor, sprite: Sprite, maxSide: number, tiles?: ReadonlySet<number>,
): boolean {
  if (tiles?.size === 0) return true;
  const { width, height } = floor;
  const t = Math.min(TILE, Math.floor(maxSide / Math.max(width, height)));
  if (!tiles) {
    canvas.width = width * t;
    canvas.height = height * t;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.imageSmoothingEnabled = false;
  if (!tiles) return paintBase(ctx, floor, sprite, t);

  // Redraw the composite once within the union of old and new tile bounds.
  // Clipping avoids blending a translucent neighbor twice outside the patch.
  ctx.save();
  try {
    ctx.beginPath();
    for (const cell of tiles) ctx.rect(cell % width * t, Math.floor(cell / width) * t, t, t);
    ctx.clip();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return paintBase(ctx, floor, sprite, t, tiles);
  } finally {
    ctx.restore();
  }
}

function paintBase(
  ctx: CanvasRenderingContext2D, floor: Floor, sprite: Sprite, t: number, tiles?: ReadonlySet<number>,
): boolean {
  const { width } = floor;
  let complete = true;
  const images = new Map<string, HTMLCanvasElement>();
  function draw(key: string, x: number, y: number, w = 1, h = 1) {
    const image = images.get(key) ?? sprite(key);
    if (!image || image.width === 0 || image.height === 0) { complete = false; return; }
    images.set(key, image);
    ctx.drawImage(image, x * t, y * t, w * t, h * t);
  }
  const ground = floorTiles(floor);
  if (tiles) {
    for (const cell of tiles) {
      const x = cell % width, y = Math.floor(cell / width);
      draw(floorKeys[ground[y][x]], x, y);
    }
  } else {
    ground.forEach((row, y) => row.forEach((id, x) => draw(floorKeys[id], x, y)));
  }
  if (!images.size) return false;
  const plan = furniturePlan(floor.furniture);
  const pieces = tiles ? plan.pieces.filter(piece => touchesTiles(piece, tiles, width)) : plan.pieces;
  const needed = tiles && new Set(pieces.map(piece => piece.frame.key));
  const temporary: HTMLCanvasElement[] = [];
  const unavailable = new Set<string>();
  function place(piece: FurniturePiece) {
    const { frame, footprint, image, backing } = availablePiece(piece, unavailable);
    if (backing !== undefined) {
      const { x, y, w, h } = footprint;
      const k = t / TILE;
      ctx.fillStyle = "#232632";
      ctx.fillRect(x * k, y * k, w * k, h * k);
      ctx.fillStyle = "#" + backing.toString(16).padStart(6, "0");
      ctx.fillRect((x + 2) * k, (y + 2) * k, (w - 4) * k, (h - 4) * k);
    }
    draw(frame.key, image.x / TILE, image.y / TILE, image.w / TILE, image.h / TILE);
  }
  try {
    // The active game already owns some of these. Produce missing draft-only
    // sizes locally, with no GPU upload and no changes to the live scene.
    for (const frame of plan.variants) {
      if (needed && !needed.has(frame.key)) continue;
      let art = sprite(frame.key);
      if (!art) {
        try {
          art = makeArtwork(frame);
          temporary.push(art);
        } catch {
          complete = false;
          unavailable.add(frame.key);
          continue;
        }
      }
      images.set(frame.key, art);
    }
    for (const piece of pieces) if (piece.ground) place(piece);
    const finish = wallFinish(floor);
    for (const { x, y } of floor.walls) {
      if (tiles && !tiles.has(y * width + x)) continue;
      draw(finish(x, y), x, y);
    }
    for (const piece of pieces) if (!piece.ground) place(piece);
    return complete;
  } finally {
    for (const art of temporary) art.width = 0;
  }
}

/** Use the editor's room treatment. On a static picture, reserve an open
 * span clear of furniture and links and fit whole graphemes to the sign. */
function roomNames(c: CanvasRenderingContext2D, floor: Floor, t: number, picture = false) {
  const place = picture ? signPlanner(floor, floor.portals) : undefined;
  c.textAlign = "center";
  c.font = "600 " + Math.min(14, Math.max(10, t * .52)) + "px system-ui";
  for (const area of floor.areas) {
    const limit = area.w * t - 6;
    if (limit < 35) continue;
    let text = area.name;
    let x = (area.x + area.w / 2) * t, y = (area.y + .5) * t;
    if (place) {
      const label = {
        get text() { return text; },
        get width() { return c.measureText(text).width; },
        setText(value: string) { text = value; },
      };
      if (!fitSign(label, limit)) continue;
      const point = place(area, (label.width + 6) * TILE / t);
      if (!point) continue;
      x = point.x * t / TILE;
      y = point.y * t / TILE;
    }
    c.lineWidth = 4;
    c.lineJoin = "round";
    c.strokeStyle = "#151a21ed";
    c.fillStyle = "#fff9ee";
    c.strokeText(text, x, y + 3, limit);
    c.fillText(text, x, y + 3, limit);
  }
}

/** Clean plan marks only. Include walk links even without elevator art. */
export function pictureMarks(c: CanvasRenderingContext2D, floor: Floor, tile: number) {
  roomNames(c, floor, tile, true);
  for (const link of floor.portals) walkLink(c, link, tile);
}

/** Preview also needs to depict links with no associated furniture. */
function walkLink(c: CanvasRenderingContext2D, link: Portal, tile: number) {
  const x = link.x * tile, y = link.y * tile;
  const stairs = link.kind === "stairs";
  const color = stairs ? "#8ce2ff" : "#ffda78";
  const unit = Math.min(5, Math.floor(tile / 12));
  if (!unit) {
    const inset = Math.floor(tile / 5);
    const border = tile >= 5 ? 1 : 0;
    c.fillStyle = "#102333";
    c.fillRect(x + inset, y + inset, tile - 2 * inset, tile - 2 * inset);
    c.fillStyle = color;
    c.fillRect(x + inset + border, y + inset + border, tile - 2 * (inset + border), tile - 2 * (inset + border));
    return;
  }
  const left = x + Math.floor(tile / 2) - 5 * unit;
  const top = y + Math.floor(tile / 2) - 5 * unit;
  const block = (x: number, y: number, w: number, h: number, ink: string) => {
    c.fillStyle = ink;
    c.fillRect(left + x * unit, top + y * unit, w * unit, h * unit);
  };
  block(0, 0, 10, 10, "#102333");
  if (stairs) {
    block(1, 7, 3, 2, color);
    block(3, 4, 3, 3, color);
    block(5, 1, 4, 3, color);
  } else {
    block(1, 3, 8, 6, color);
    block(4, 4, 2, 5, "#102333");
    block(3, 1, 4, 1, color);
  }
}

/** Keep a desk and its recorded seat together in both the plan and its sample. */
function footprint(item: Item): Box {
  const x = Math.min(item.x, item.seat?.x ?? item.x);
  const y = Math.min(item.y, item.seat?.y ?? item.y);
  const w = Math.max(item.x + item.w, (item.seat?.x ?? item.x) + 1) - x;
  const h = Math.max(item.y + item.h, (item.seat?.y ?? item.y) + 1) - y;
  return { x, y, w, h };
}

/** A row may extend in either direction from the target, including seats. */
function placementBounds(point: TilePos, boxes: Box[]): Box {
  let { x, y } = point;
  let right = x + 1, bottom = y + 1;
  for (const box of boxes) {
    x = Math.min(x, box.x);
    y = Math.min(y, box.y);
    right = Math.max(right, box.x + box.w);
    bottom = Math.max(bottom, box.y + box.h);
  }
  return { x, y, w: right - x, h: bottom - y };
}

export class PlanSurface {
  /** The active pointer binding can retire an edit before the next paint. */
  onTransform?: () => void;
  private readonly base = document.createElement("canvas");
  private readonly observer: ResizeObserver;
  private floor?: Floor;
  private baseReady = false;
  private baseLost = false;
  private readonly onBaseLost = () => {
    this.baseLost = true;
    this.baseReady = false;
    this.events.refreshSample?.();
  };
  private readonly onBaseRestored = () => {
    this.baseLost = false;
    // Dimensions and texture identities survived, but the old pixels did not.
    this.refreshArtwork();
  };
  // Only references to this bitmap's game-owned textures. A null entry is
  // a draft-only variant generated temporarily by paintBase.
  private readonly sources = new Map<string, HTMLCanvasElement | null>();
  private navigation?: FloorNavigation;
  private trapped?: TilePos[];
  private left = 0;
  private top = 0;
  private tile = TILE;
  private fitted = true;
  private frame = 0;
  private variant?: { key: string; image: HTMLCanvasElement };
  private followMarker = false;
  private overlay: Overlay = { guides: new Set() };

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly texture: Sprite,
    private readonly reportScale: (label: string) => void,
    private readonly events: { refreshSample?(): void; clearHover?(): void } = {},
  ) {
    this.base.addEventListener("contextlost", this.onBaseLost);
    this.base.addEventListener("contextrestored", this.onBaseRestored);
    this.observer = new ResizeObserver(() => {
      if (!canvas.clientWidth || !canvas.clientHeight) return;
      this.followMarker = true;
      if (this.fitted) this.fit();
      else {
        this.pan(0, 0);
        this.frameEdit();
      }
    });
    this.observer.observe(canvas);
  }

  private canReuse(): boolean {
    if (!this.baseReady || !this.base.width || !this.base.height) return false;
    for (const [key, source] of this.sources) {
      if (this.texture(key) !== source || source?.width === 0 || source?.height === 0) return false;
    }
    return true;
  }

  private repaint(floor: Floor, tiles?: ReadonlySet<number>) {
    // An interrupted patch cannot become the starting point of another.
    this.baseReady = false;
    if (this.baseLost) return;
    const read: Sprite = key => {
      const source = this.texture(key);
      this.sources.set(key, source);
      return source;
    };
    if (tiles) {
      try {
        this.baseReady = raster(this.base, floor, read, 2048, tiles);
      } catch { /* Recover below with a clean bitmap. */ }
      if (this.baseReady) return;
    }
    this.sources.clear();
    this.baseReady = renderFloor(this.base, floor, read);
  }

  setFloor(floor: Floor, force = false) {
    const reuse = !force && this.canReuse();
    if (this.floor === floor && reuse) return;
    const resize = floor.id !== this.floor?.id || floor.width !== this.floor.width || floor.height !== this.floor.height;
    const patch = this.floor && reuse ? changedTiles(this.floor, floor) : undefined;
    this.floor = floor;
    this.navigation = undefined;
    this.trapped = undefined;
    this.repaint(floor, patch);
    if (resize || this.fitted) this.fit();
    this.refresh();
  }

  /** Game textures are session-scoped. A floor selected during reconnection
   * may have rendered while that provider was empty. Preserve pan and zoom. */
  refreshArtwork() {
    if (!this.floor) return;
    this.repaint(this.floor);
    this.refresh();
    this.events.refreshSample?.();
  }

  /** Reuse the actual floor composite for the inspector. Include a desk's
   * recorded seat, even if its position differs from a standard workstation. */
  sample(target: HTMLCanvasElement, item: Item) {
    target.hidden = true;
    if (!this.baseReady || item.floor !== this.floor) return;
    const c = target.getContext("2d");
    if (!c) return;
    const { x: left, y: top, w: width, h: height } = footprint(item);
    const tile = this.base.width / this.floor.width;
    const side = Math.max(width, height) + .5;
    const x = (left + (width - side) / 2) * tile;
    const y = (top + (height - side) / 2) * tile;
    target.width = target.height = 120;
    c.imageSmoothingEnabled = false;
    c.drawImage(this.base, x, y, side * tile, side * tile, 0, 0, 120, 120);
    target.hidden = false;
  }

  fit() {
    if (!this.floor) return;
    const { clientWidth: w, clientHeight: h } = this.canvas;
    this.tile = Math.max(1, Math.min(64, Math.floor(Math.min(
      (w - Math.min(60, w * .07)) / this.floor.width,
      (h - Math.min(60, h * .07)) / this.floor.height,
    ))));
    // Preserve access to both lower corners at Fit, even when the phone
    // inspector is expanded and the direction pad is showing.
    const controls = this.canvas.parentElement!.querySelectorAll<HTMLElement>(".ms-zoom, .ms-pad");
    let reserve = 0;
    for (const control of Array.from(controls)) {
      if (control.hidden || (w - this.floor.width * this.tile) / 2 > control.offsetWidth + 20) continue;
      reserve = Math.max(reserve, control.offsetHeight + 18);
    }
    this.tile = Math.max(1, Math.min(this.tile, Math.floor((h - reserve - 8) / this.floor.height)));
    this.left = Math.round((w - this.floor.width * this.tile) / 2);
    const spare = h - this.floor.height * this.tile;
    this.top = Math.round(Math.min(spare / 2, Math.max(2, spare - reserve)));
    this.fitted = true;
    this.followMarker = true;
    this.transformed();
  }

  zoom(inward: boolean, x = this.canvas.clientWidth / 2, y = this.canvas.clientHeight / 2) {
    const t = this.tile;
    this.followMarker = true;
    this.tile = Math.min(112, Math.max(1, inward ? Math.ceil(t * 1.3) : Math.floor(t / 1.3)));
    this.pan((x - this.left) * (1 - this.tile / t), (y - this.top) * (1 - this.tile / t));
  }

  pan(dx: number, dy: number) {
    if (!this.floor) return;
    function limit(x: number, size: number, viewport: number) {
      const inset = Math.min(60, size, viewport / 2);
      return Math.round(Math.max(inset - size, Math.min(viewport - inset, x)));
    }
    this.left = limit(this.left + dx, this.floor.width * this.tile, this.canvas.clientWidth);
    this.top = limit(this.top + dy, this.floor.height * this.tile, this.canvas.clientHeight);
    this.fitted = false;
    this.transformed();
  }

  private transformed() {
    // The pointer can still be stationary while a different item moves under it.
    this.events.clearHover?.();
    this.onTransform?.();
    this.refresh({ ...this.overlay, hovered: undefined });
  }

  /** ResizeObserver sees the settled drawer bounds. Keep manual zoom and
   * pan unless they would clip the current edit. Oversized rooms use the
   * chosen tile, and an in-progress move takes priority over its origin. */
  private frameEdit() {
    const { marker, ghost, selected, cursor, placement } = this.overlay;
    // A live placement takes priority. A rectangle being dragged has no
    // keyboard cursor and should not pan away from the pointer.
    const item = placement ? undefined : ghost ?? selected;
    const point = placement ? cursor : ghost ?? cursor ?? selected;
    if (marker || !point || (item && item.floor !== this.floor)) return;
    const { clientWidth: w, clientHeight: h } = this.canvas;
    const t = this.tile;
    const box = placement ? placementBounds(point, placement.boxes) : item && footprint(item);
    const target = box && box.w * t <= w && box.h * t <= h ? box : { ...point, w: 1, h: 1 };
    const x = this.left + target.x * t, y = this.top + target.y * t;
    if (x < 0 || y < 0 || x + target.w * t > w || y + target.h * t > h) {
      this.pan((w - target.w * t) / 2 - x, (h - target.h * t) / 2 - y);
    }
  }

  reveal(p: TilePos) {
    if (this.overlay.marker) {
      this.followMarker = true;
      this.refresh();
      return;
    }
    if (this.overlay.placement) return this.frameEdit();
    const x = this.left + (p.x + .5) * this.tile, y = this.top + (p.y + .5) * this.tile;
    const { clientWidth: w, clientHeight: h } = this.canvas;
    const edge = Math.min(50, this.tile);
    if (x < edge || x > w - edge || y < edge || y > h - edge) this.pan(w / 2 - x, h / 2 - y);
  }

  /** On a walk, the controls cover real tiles. Centre a hidden marker in
   * the available space. A deliberate drag still pans freely until the next
   * step, zoom or resize. Leave edit-mode selection and Fit independent. */
  private frameWalk(p: TilePos, w: number, h: number) {
    const cx = (p.x + .5) * this.tile, cy = (p.y + .5) * this.tile;
    const x = this.left + cx, y = this.top + cy;
    const margin = Math.max(4, Math.ceil(this.tile / 2) + 2);
    let obscured = x < margin || x > w - margin || y < margin || y > h - margin;
    let height = h;
    for (const control of Array.from(this.canvas.parentElement!.querySelectorAll<HTMLElement>(".ms-zoom, .ms-pad"))) {
      if (control.hidden || !control.offsetWidth) continue;
      const left = control.offsetLeft, right = left + control.offsetWidth;
      const top = control.offsetTop;
      const overlaps = (at: number) => at + margin > left && at - margin < right;
      if (overlaps(x) && y + margin > top) obscured = true;
      if (overlaps(w / 2)) height = Math.min(height, top);
    }
    if (obscured) {
      this.left = Math.round(w / 2 - cx);
      this.top = Math.round(height / 2 - cy);
    }
  }

  mapping() {
    const rect = this.canvas.getBoundingClientRect();
    return { left: rect.left + this.left, top: rect.top + this.top, tile: this.tile };
  }

  tileAt(e: MouseEvent, { left, top, tile } = this.mapping()): TilePos {
    return {
      x: Math.floor((e.clientX - left) / tile),
      y: Math.floor((e.clientY - top) / tile),
    };
  }

  refresh(overlay = this.overlay) {
    if (!overlay.placement) this.variant = undefined;
    if (overlay.marker !== this.overlay.marker) this.followMarker = true;
    this.overlay = overlay;
    if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.paint(); });
  }

  destroy() {
    this.onTransform = undefined;
    this.base.removeEventListener("contextlost", this.onBaseLost);
    this.base.removeEventListener("contextrestored", this.onBaseRestored);
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
    this.sources.clear();
    this.baseReady = false;
    this.variant = undefined;
    this.canvas.width = this.base.width = 0;
  }

  /** At most one temporary alternate frame while moving the placement. */
  private artwork(piece: Furniture) {
    const { kind, w, h } = piece;
    const native = nativeFrame(kind);
    if ((native.w !== w || native.h !== h) && canPaintVariant(kind, w, h)) {
      const key = kind + ":" + w + "x" + h;
      if (this.variant?.key === key) return this.variant.image;
      try {
        const image = makeArtwork(piece);
        this.variant = { key, image };
        return image;
      } catch { /* Fall back to the built-in texture while resources are scarce. */ }
    }
    return this.texture(native.key);
  }

  private paint() {
    const { floor, canvas, tile: t } = this;
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!floor || !w || !h) return;
    const { selected, cursor, ghost, blocked, marker, guides } = this.overlay;
    if (this.followMarker && marker) this.frameWalk(marker, w, h);
    this.followMarker = false;
    const { left, top } = this;
    const dpr = Math.min(2, window.devicePixelRatio || 1, 4096 / Math.max(w, h));
    const W = Math.round(w * dpr), H = Math.round(h * dpr);
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    const c = canvas.getContext("2d")!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    c.imageSmoothingEnabled = false;
    c.translate(left, top);
    this.reportScale(Math.round(t * 100 / TILE) + "%");
    const pw = floor.width * t, ph = floor.height * t;
    c.fillStyle = "#33463d";
    c.fillRect(-2, -2, pw + 4, ph + 4);
    c.drawImage(this.base, 0, 0, pw, ph);
    const badge = ({ x, y }: TilePos, color: string, size: number) => {
      const s = Math.max(3, Math.min(t * size, 14));
      c.fillStyle = "#15202a";
      c.fillRect((x + .5) * t - s/2 - 1, (y + .5) * t - s/2 - 1, s + 2, s + 2);
      c.fillStyle = color;
      c.fillRect((x + .5) * t - s/2, (y + .5) * t - s/2, s, s);
    };
    function outline(box: Box, color: string, fill = false) {
      c.strokeStyle = "#14151a";
      c.lineWidth = 4;
      c.strokeRect(box.x * t, box.y * t, box.w * t, box.h * t);
      c.strokeStyle = color;
      c.lineWidth = 2;
      c.strokeRect(box.x * t, box.y * t, box.w * t, box.h * t);
      if (fill) {
        c.fillStyle = color + "60";
        c.fillRect(box.x * t, box.y * t, box.w * t, box.h * t);
      }
    }
    if (guides.has("grid") && t >= 8) {
      c.fillStyle = "#16202b31";
      for (let x = t; x < pw; x += t) c.fillRect(x, 0, 1, ph);
      for (let y = t; y < ph; y += t) c.fillRect(0, y, pw, 1);
    }
    const { wall } = this.overlay;
    if (guides.has("trapped") || wall) {
      const cells = wall?.navigation ? wall.trapped :
        (this.trapped ??= trappedTiles(floor, this.navigation ??= new FloorNavigation(floor)));
      c.fillStyle = "#ed821bc2";
      for (const p of cells) c.fillRect(p.x * t, p.y * t, t, t);
    }
    if (guides.has("collision") || guides.has("access")) {
      const nav = guides.has("access") ? wall?.navigation ?? (this.navigation ??= new FloorNavigation(floor)) : null;
      const solids = guides.has("collision");
      (wall?.next ?? floor).solid.forEach((row, y) => row.forEach((solid, x) => {
        if (solid && solids) c.fillStyle = "#d41d4185";
        else if (nav?.canStand(x, y)) c.fillStyle = "#12d6964b";
        else return;
        c.fillRect(x * t, y * t, t, t);
      }));
    }
    if (guides.has("rooms") && t >= 8) roomNames(c, floor, t);
    if (guides.has("seats")) {
      for (const desk of floor.desks) badge({ x: desk.seatX, y: desk.seatY }, "#ffe77d", .32);
      for (const points of Object.values(floor.anchors)) for (const p of points) badge(p, "#fceeff", .23);
    }
    if (!marker) {
      for (const p of floor.collisionOnly ?? []) badge(p, "#ff6868", .55);
      badge(floor.spawn, "#45ffb3", .52);
      for (const p of floor.portals) badge(p, "#7edbff", .38);
    } else {
      for (const link of floor.portals) walkLink(c, link, t);
    }
    for (const p of this.overlay.placed ?? []) badge(p, "#ffb552", .56);
    const { hovered } = this.overlay;
    if (hovered && hovered !== selected) {
      outline(hovered, "#fffcf5");
      if (hovered.seat) outline({ ...hovered.seat, w: 1, h: 1 }, "#fffcf5");
    }
    if (selected) {
      outline(selected, "#ffda75");
      if (selected.seat) outline({ ...selected.seat, w: 1, h: 1 }, "#ffda75");
    }
    const placement = this.overlay.placement;
    if (placement) {
      const color = placement.problem ? "#ff776a" : "#77ffcf";
      c.globalAlpha = .85;
      if (placement.walls?.length) {
        const wall = this.texture(TEX.wall);
        c.fillStyle = "#667280";
        for (const p of placement.walls) {
          if (wall) c.drawImage(wall, p.x * t, p.y * t, t, t);
          else c.fillRect(p.x * t, p.y * t, t, t);
        }
      }
      for (const art of placement.artwork) {
        const image = this.artwork(art);
        if (image) c.drawImage(image, art.x * t, art.y * t, art.w * t, art.h * t);
      }
      c.globalAlpha = 1;
      for (const box of placement.boxes) outline(box, color, true);
      for (const p of placement.spots ?? []) badge(p, "#fff286", .38);
      if (placement.door) badge(placement.door, color, .72);
    } else if (ghost) {
      const color = blocked ? "#ff776a" : "#77ffcf";
      outline(ghost, color, true);
      if (ghost.seat) outline({ ...ghost.seat, w: 1, h: 1 }, color, true);
    } else if (cursor && !selected) outline({ ...cursor, w: 1, h: 1 }, "#ffffff");
    if (wall) {
      const sprite = wall.added.length ? this.texture(TEX.wall) : null;
      c.globalAlpha = .82;
      if (sprite) for (const p of wall.added) c.drawImage(sprite, p.x * t, p.y * t, t, t);
      c.globalAlpha = 1;
      const color = wall.problem ? "#ff7e72" : "#6affdf";
      for (const p of wall.added) outline({ ...p, w: 1, h: 1 }, color, true);
      for (const p of wall.removed) {
        outline({ ...p, w: 1, h: 1 }, "#ff997c", true);
        c.beginPath();
        c.moveTo((p.x + .2) * t, (p.y + .2) * t);
        c.lineTo((p.x + .8) * t, (p.y + .8) * t);
        c.moveTo((p.x + .2) * t, (p.y + .8) * t);
        c.lineTo((p.x + .8) * t, (p.y + .2) * t);
        c.strokeStyle = "#502c30";
        c.stroke();
      }
      badge(wall.start, "#ffffff", .4);
      badge(wall.end, color, .4);
      if (wall.blocked) {
        outline({ ...wall.blocked, w: 1, h: 1 }, "#ff4444", true);
        badge(wall.blocked, "#ff4444", .68);
      }
    }
    if (marker) {
      outline({ ...marker, w: 1, h: 1 }, "#ffffff");
      badge(marker, "#19ffc0", .7);
    }
  }
}
