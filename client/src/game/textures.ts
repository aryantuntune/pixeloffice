// ---------------------------------------------------------------------------
// Runtime texture + animation generation. NO external asset files.
// Everything is drawn into Phaser CanvasTextures via the 2D context, then
// registered in the texture manager. Drawing is data-driven (palette tables
// and the shared sprite painter) so the six avatars share a single draw routine.
//
// Pure presentation: this module knows nothing about presence/meetings/etc.
// All generation happens ONCE at scene preload — no per-frame allocations.
// ---------------------------------------------------------------------------

import type Phaser from "phaser";
import { AVATAR_FRAME_SIZE, AVATAR_PALETTES, drawAvatarFrame, REST_POSE, SEATED_POSE, type PoseParams } from "./avatar-art";
import { px } from "./pixels";
import { OFFICE_SYMBOLS, paintSymbol, SYMBOL_SHEET, SYMBOL_SIZE } from "./office-symbols";
import { FURNITURE_SPECS, paintFurniture } from "./furniture-art";
import { nativeFrame, type FurnitureFrame } from "./furniture-plan";
import type { AreaType, Department, FurnitureKind } from "@pixeloffice/shared";
import { AVATAR_IDS, type AvatarId } from "@pixeloffice/shared";
import {
  COFFEE_FLOOR,
  DEPARTMENT_FLOOR,
  FLOOR_VARIANTS,
  type FloorStyle,
  HALLWAY_FLOOR,
  LOUNGE_FLOOR,
  MEETING_FLOOR,
  RECEPTION_FLOOR,
  TILE,
  WALL_BASEBOARD,
  WALL_FRONT,
  WALL_FRONT_DARK,
  WALL_FRONT_LIGHT,
  WALL_OUTLINE,
  WALL_TOP,
  WALL_TOP_LIGHT,
  WINDOW_FRAME,
  WINDOW_FRAME_DARK,
  WINDOW_GLASS_SHEEN,
  WINDOW_SKY_BOTTOM,
  WINDOW_SKY_TOP,
} from "./constants";

// ---------------------------------------------------------------------------
// Texture key helpers (stable, referenced by the scene).
// ---------------------------------------------------------------------------

export const TEX = {
  hallwayFloor: "floor:hallway",
  receptionFloor: "floor:reception",
  meetingFloor: "floor:meeting",
  coffeeFloor: "floor:coffee",
  loungeFloor: "floor:lounge",
  departmentFloor: (d: Department) => `floor:dept:${d}`,
  /** Variation tile (0..FLOOR_VARIANTS-1) chosen deterministically by position. */
  floorVariant: (baseKey: string, variant: number) => `${baseKey}#${variant}`,
  wall: "tile:wall",
  wallWindow: "tile:wall:window",
  partition: "tile:wall:partition",
  avatarSheet: (id: AvatarId) => `avatar:${id}`,
  /** Soft ellipse drop-shadow shared by every avatar. */
  shadow: "fx:shadow",
  /** Tiny steam wisp particle for coffee machines. */
  steam: "fx:steam",
  /** Dust puff particle for teleports. */
  dust: "fx:dust",
} as const;

/** Resolve the base floor texture key for an area. */
export function floorTextureForArea(type: AreaType, department?: Department): string {
  switch (type) {
    case "RECEPTION":
      return TEX.receptionFloor;
    case "MEETING_ROOM":
      return TEX.meetingFloor;
    case "COFFEE":
      return TEX.coffeeFloor;
    case "LOUNGE":
      return TEX.loungeFloor;
    case "DEPARTMENT":
      return department ? TEX.departmentFloor(department) : TEX.hallwayFloor;
    default:
      return TEX.hallwayFloor;
  }
}

// ---------------------------------------------------------------------------
// Low-level canvas helpers.
// ---------------------------------------------------------------------------

function makeCanvas(
  scene: Phaser.Scene,
  key: string,
  w: number,
  h: number,
): { tex: Phaser.Textures.CanvasTexture; ctx: CanvasRenderingContext2D } {
  // Re-creating with the same key (e.g. hot reload) would throw; guard it.
  if (scene.textures.exists(key)) scene.textures.remove(key);
  const tex = scene.textures.createCanvas(key, w, h);
  if (!tex) throw new Error("Could not allocate canvas texture");
  try {
    const ctx = tex.getContext();
    ctx.imageSmoothingEnabled = false;
    return { tex, ctx };
  } catch (error) {
    if (scene.textures.exists(key) && scene.textures.get(key) === tex) scene.textures.remove(key);
    throw error;
  }
}

/** Deterministic pseudo-random so the floor grain is stable across redraws. */
function hash(x: number, y: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + seed * 2654435761) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = (h * 1274126177) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Linear blend of two #rrggbb colours, t in [0,1]. */
function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ar = (pa >> 16) & 255, ag = (pa >> 8) & 255, ab = pa & 255;
  const br = (pb >> 16) & 255, bg = (pb >> 8) & 255, bb = pb & 255;
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return `#${((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1)}`;
}

// ---------------------------------------------------------------------------
// Floors: per-kind charming GBA office tiles, 3 deterministic variants each.
// ---------------------------------------------------------------------------

function drawCarpet(ctx: CanvasRenderingContext2D, style: FloorStyle, seed: number, variant: number): void {
  // Woven 2-tone carpet: alternating warp/weft pixels for fabric texture.
  px(ctx, 0, 0, TILE, TILE, style.light);
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      // 2x2 weave block, offset every other row for an interlocked look.
      const on = ((x >> 1) + (y >> 1)) % 2 === 0;
      if (on) px(ctx, x, y, 1, 1, style.dark);
    }
  }
  // Fibre flecks: deterministic sprinkle of the fleck tone.
  for (let y = 0; y < TILE; y += 2) {
    for (let x = 0; x < TILE; x += 2) {
      if (hash(x, y, seed + variant) % 9 === 0) px(ctx, x, y, 1, 1, style.fleck);
    }
  }
  // Occasional accent fleck per variant (a tiny coloured tuft).
  if (variant !== 1) {
    const ax = 6 + (hash(variant, seed, 3) % 18);
    const ay = 6 + (hash(seed, variant, 7) % 18);
    px(ctx, ax, ay, 2, 2, style.accent);
  }
}

function drawWood(ctx: CanvasRenderingContext2D, style: FloorStyle, seed: number, variant: number): void {
  // Wood planks running horizontally with grain flecks + plank seam lines.
  const plankH = 8;
  for (let py = 0; py < TILE; py += plankH) {
    const row = py / plankH;
    const base = row % 2 === 0 ? style.light : mix(style.light, style.dark, 0.5);
    px(ctx, 0, py, TILE, plankH, base);
    // Plank seam (dark grout line at the top of each plank).
    px(ctx, 0, py, TILE, 1, style.accent);
    // Grain flecks streaking along the plank.
    for (let x = 0; x < TILE; x++) {
      const r = hash(x, py + variant * 3, seed);
      if (r % 13 === 0) px(ctx, x, py + 2 + (r % (plankH - 3)), 2, 1, style.dark);
      else if (r % 17 === 0) px(ctx, x, py + 1 + (r % (plankH - 2)), 1, 1, style.fleck);
    }
    // Stagger the vertical plank-end seam per row for a parquet feel.
    const seam = (row * 11 + variant * 7) % TILE;
    px(ctx, seam, py, 1, plankH, mix(style.accent, base, 0.4));
  }
}

function drawTileFloor(ctx: CanvasRenderingContext2D, style: FloorStyle, seed: number, variant: number): void {
  // Cool meeting-room tiles: large squares with grout lines + corner sheen.
  px(ctx, 0, 0, TILE, TILE, style.light);
  const grout = style.accent;
  // 2x2 grid of 16px tiles.
  const half = TILE / 2;
  for (let gy = 0; gy < 2; gy++) {
    for (let gx = 0; gx < 2; gx++) {
      const shade = (gx + gy + variant) % 2 === 0 ? style.light : style.dark;
      px(ctx, gx * half + 1, gy * half + 1, half - 1, half - 1, shade);
      // Top-left corner sheen on each tile.
      px(ctx, gx * half + 2, gy * half + 2, 4, 1, style.fleck);
      px(ctx, gx * half + 2, gy * half + 2, 1, 4, style.fleck);
    }
  }
  // Grout lines.
  px(ctx, 0, half - 1, TILE, 1, grout);
  px(ctx, half - 1, 0, 1, TILE, grout);
  px(ctx, 0, 0, TILE, 1, mix(grout, style.dark, 0.4));
  px(ctx, 0, 0, 1, TILE, mix(grout, style.dark, 0.4));
  // A couple of deterministic wear specks so tiles aren't perfectly clean.
  for (let i = 0; i < 3; i++) {
    const r = hash(i, variant, seed);
    px(ctx, 3 + (r % (TILE - 6)), 3 + ((r >> 8) % (TILE - 6)), 1, 1, style.fleck);
  }
}

function drawChecker(ctx: CanvasRenderingContext2D, style: FloorStyle, seed: number, variant: number): void {
  // Neutral hallway checker: 4x4 grid with subtle wear flecks.
  px(ctx, 0, 0, TILE, TILE, style.light);
  const cell = TILE / 4;
  for (let cy = 0; cy < 4; cy++) {
    for (let cx = 0; cx < 4; cx++) {
      if ((cx + cy) % 2 === 0) px(ctx, cx * cell, cy * cell, cell, cell, style.dark);
    }
  }
  for (let y = 0; y < TILE; y += 2) {
    for (let x = 0; x < TILE; x += 2) {
      if (hash(x, y, seed + variant) % 12 === 0) px(ctx, x, y, 1, 1, style.fleck);
    }
  }
  // A faint scuff streak that shifts per variant.
  if (variant === 2) px(ctx, 4 + (seed % 16), 20, 8, 1, style.accent);
}

function paintFloorVariant(ctx: CanvasRenderingContext2D, style: FloorStyle, seed: number, variant: number) {
  switch (style.kind) {
    case "carpet":
      drawCarpet(ctx, style, seed, variant);
      break;
    case "wood":
      drawWood(ctx, style, seed, variant);
      break;
    case "tile":
      drawTileFloor(ctx, style, seed, variant);
      break;
    case "checker":
      drawChecker(ctx, style, seed, variant);
      break;
  }
  // Finished textiles and long planks must not expose the collision grid.
  if (style.kind !== "tile" && style.kind !== "checker") return;
  ctx.strokeStyle = "rgba(0,0,0,0.06)";
  ctx.strokeRect(0.5, 0.5, TILE - 1, TILE - 1);
}

// ---------------------------------------------------------------------------
// Wall tiles: top-face / front-face split with highlight + shadow + baseboard.
// A window variant shows a soft sky gradient for the outer north wall.
// ---------------------------------------------------------------------------

function drawWallBase(ctx: CanvasRenderingContext2D): number {
  const topH = Math.floor(TILE * 0.34);
  // Front face (lower, darker).
  px(ctx, 0, 0, TILE, TILE, WALL_FRONT);
  // Subtle vertical brick shading on the front face.
  for (let y = topH; y < TILE; y += 8) px(ctx, 0, y, TILE, 1, WALL_FRONT_DARK);
  for (let x = 0; x < TILE; x += 16) px(ctx, x, topH, 1, TILE - topH, WALL_FRONT_DARK);
  for (let x = 8; x < TILE; x += 16) px(ctx, x, topH + 8, 1, 8, WALL_FRONT_DARK);
  // Highlight row right below the top lip (catches the light).
  px(ctx, 0, topH, TILE, 2, WALL_FRONT_LIGHT);
  // Baseboard / skirting at the floor line.
  px(ctx, 0, TILE - 3, TILE, 3, WALL_BASEBOARD);
  px(ctx, 0, TILE - 3, TILE, 1, mix(WALL_BASEBOARD, WALL_FRONT_LIGHT, 0.5));
  // Top highlight face.
  px(ctx, 0, 0, TILE, topH, WALL_TOP);
  px(ctx, 0, topH - 1, TILE, 1, WALL_TOP_LIGHT); // bright lip
  px(ctx, 0, 0, TILE, 1, mix(WALL_TOP, WALL_TOP_LIGHT, 0.6)); // top sheen
  return topH;
}

function paintWall(ctx: CanvasRenderingContext2D): void {
  drawWallBase(ctx);
  ctx.strokeStyle = WALL_OUTLINE;
  ctx.strokeRect(0.5, 0.5, TILE - 1, TILE - 1);
}

function paintWindowWall(ctx: CanvasRenderingContext2D): void {
  drawWallBase(ctx);
  // Carve a window into the front face: sky gradient behind a frame.
  const fx = 4, fy = 4, fw = TILE - 8, fh = TILE - 11;
  px(ctx, fx - 1, fy - 1, fw + 2, fh + 2, WINDOW_FRAME_DARK); // outer frame shadow
  px(ctx, fx, fy, fw, fh, WINDOW_FRAME); // frame
  const gx = fx + 2, gy = fy + 2, gw = fw - 4, gh = fh - 4;
  // Sky gradient (top darker blue -> hazy horizon), one row at a time.
  for (let y = 0; y < gh; y++) {
    px(ctx, gx, gy + y, gw, 1, mix(WINDOW_SKY_TOP, WINDOW_SKY_BOTTOM, y / gh));
  }
  // Mullion cross.
  px(ctx, gx + (gw >> 1), gy, 1, gh, WINDOW_FRAME);
  px(ctx, gx, gy + (gh >> 1), gw, 1, WINDOW_FRAME);
  // Diagonal glass sheen.
  ctx.globalAlpha = 0.35;
  px(ctx, gx + 2, gy + 1, 2, gh - 2, WINDOW_GLASS_SHEEN);
  px(ctx, gx + 5, gy + 1, 1, gh - 2, WINDOW_GLASS_SHEEN);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = WALL_OUTLINE;
  ctx.strokeRect(0.5, 0.5, TILE - 1, TILE - 1);
}

/** Canvas2D recipes shared by the live game and the standalone map editor.
 * Only keys, closures and styles are allocated here, never canvas backings. */
function materialPainters() {
  const painters = new Map<string, (ctx: CanvasRenderingContext2D) => void>();
  function floor(key: string, style: FloorStyle, seed: number) {
    for (let v = 0; v < FLOOR_VARIANTS; v++) {
      painters.set(TEX.floorVariant(key, v), ctx => paintFloorVariant(ctx, style, seed, v));
    }
  }
  floor(TEX.hallwayFloor, HALLWAY_FLOOR, 1);
  floor(TEX.receptionFloor, RECEPTION_FLOOR, 2);
  floor(TEX.meetingFloor, MEETING_FLOOR, 3);
  floor(TEX.coffeeFloor, COFFEE_FLOOR, 4);
  floor(TEX.loungeFloor, LOUNGE_FLOOR, 5);
  let seed = 6;
  for (const dept of Object.keys(DEPARTMENT_FLOOR) as Department[]) {
    floor(TEX.departmentFloor(dept), DEPARTMENT_FLOOR[dept], seed++);
  }
  painters.set(TEX.wall, paintWall);
  painters.set(TEX.wallWindow, paintWindowWall);
  painters.set(TEX.partition, ctx => {
    // Crittall-style glazing: graphite posts, light from the top left, oak sill.
    px(ctx, 0, 0, TILE, TILE, "#3b524b");
    px(ctx, 2, 3, 28, 22, "#aabeb1");
    px(ctx, 3, 4, 26, 3, "#c8d5c5");
    px(ctx, 3, 20, 26, 4, "#9cae9f");
    for (let i = 0; i < 9; i++) px(ctx, 5 + i, 14 - i, 2, 1, "#dae2d0");
    for (let i = 0; i < 5; i++) px(ctx, 19 + i, 14 - i, 1, 1, "#d5decc");
    px(ctx, 15, 3, 2, 22, "#586d62");
    px(ctx, 0, 26, TILE, 2, "#c1a57e");
    px(ctx, 0, 28, TILE, 3, "#876f55");
  });
  return painters;
}

export const mapMaterials: ReadonlyMap<string, (ctx: CanvasRenderingContext2D) => void> = materialPainters();

export function installMapMaterials(scene: Phaser.Scene) {
  for (const [key, paint] of mapMaterials) {
    const { tex, ctx } = makeCanvas(scene, key, TILE, TILE);
    paint(ctx);
    tex.refresh();
  }
}

// ---------------------------------------------------------------------------
// Furniture textures. Each kind draws into a w*TILE x h*TILE canvas.
// Some kinds expose a 2-frame variant (glow on/off) for a cheap flicker.
// ---------------------------------------------------------------------------

/** Draw before registration. Phaser.createCanvas claims a pooled slot before
 * a context exists, and CanvasTexture can fail after creating the GL source
 * but before registering the key. A private canvas identifies our upload even
 * across that gap, without relying on wrapper order or deleting other keys. */
function registerFurniture(scene: Phaser.Scene, frame: FurnitureFrame, key: string) {
  const canvas = document.createElement("canvas");
  const { textures } = scene;
  try {
    canvas.width = frame.w * TILE;
    canvas.height = frame.h * TILE;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Missing furniture canvas context");
    ctx.imageSmoothingEnabled = false;
    paintFurniture(ctx, frame.kind, frame.w, frame.h, key === frame.alt);
    ctx.getImageData(0, 0, 1, 1); // reject unavailable readback before upload
    const texture = textures.addCanvas(key, canvas);
    if (!texture) throw new Error("Could not register furniture");
    return texture;
  } catch (error) {
    // The add event can also throw after insertion or replace this key.
    if (textures.exists(key) && textures.get(key).getSourceImage() === canvas) textures.remove(key);
    const renderer = scene.game.renderer;
    if ("glTextureWrappers" in renderer) {
      for (const upload of renderer.glTextureWrappers.filter(w => w.pixels === canvas)) {
        renderer.deleteTexture(upload);
      }
    }
    canvas.width = 0;
    throw error;
  }
}

/** Install frames once per texture manager. Cleanup removes only textures
 * created by this invocation, after the last dependent sprite is destroyed. */
export function installFurniture(scene: Phaser.Scene, frames: readonly FurnitureFrame[]) {
  const owned = new Map<string, Phaser.Textures.CanvasTexture>();
  function release() {
    for (const [key, texture] of owned) {
      if (scene.textures.exists(key) && scene.textures.get(key) === texture) scene.textures.remove(key);
    }
    owned.clear();
  }
  try {
    for (const frame of frames) {
      for (const key of [frame.key, frame.alt]) {
        if (!key || scene.textures.exists(key)) continue;
        owned.set(key, registerFurniture(scene, frame, key));
      }
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** A variant and its glow frame succeed or roll back together. Native
 * frames stay available even when the browser refuses another canvas. */
export function installVariants(scene: Phaser.Scene, variants: readonly FurnitureFrame[]) {
  const unavailable = new Set<string>();
  const releases: Array<() => void> = [];
  for (const frame of variants) {
    try {
      releases.push(installFurniture(scene, [frame]));
    } catch {
      unavailable.add(frame.key);
    }
  }
  return { unavailable, release: () => { for (const release of releases) release(); } };
}

// ---------------------------------------------------------------------------
// FX textures: avatar drop-shadow, steam wisp, dust puff.
// ---------------------------------------------------------------------------

function drawShadow(scene: Phaser.Scene): void {
  const w = 22, h = 10;
  const { tex, ctx } = makeCanvas(scene, TEX.shadow, w, h);
  // Soft ellipse via two stacked alpha ellipses (cheap, no blur filter).
  ctx.fillStyle = "rgba(0,0,0,0.18)";
  ctx.beginPath();
  ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "rgba(0,0,0,0.16)";
  ctx.beginPath();
  ctx.ellipse(w / 2, h / 2, w / 2 - 3, h / 2 - 2, 0, 0, Math.PI * 2);
  ctx.fill();
  tex.refresh();
}

function drawSteam(scene: Phaser.Scene): void {
  const s = 6;
  const { tex, ctx } = makeCanvas(scene, TEX.steam, s, s);
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.beginPath();
  ctx.arc(s / 2, s / 2, s / 2 - 1, 0, Math.PI * 2);
  ctx.fill();
  tex.refresh();
}

/** Shared by all avatars and reaction bubbles for the life of this game. */
export function installOfficeSymbols(scene: Phaser.Scene): void {
  if (scene.textures.exists(SYMBOL_SHEET)) return;
  const { tex, ctx } = makeCanvas(scene, SYMBOL_SHEET, OFFICE_SYMBOLS.length * SYMBOL_SIZE, SYMBOL_SIZE);
  OFFICE_SYMBOLS.forEach((symbol, i) => {
    const left = i * SYMBOL_SIZE;
    paintSymbol(symbol, (x, y, width, { color }) => {
      ctx.fillStyle = color;
      ctx.fillRect(left + x, y, width, 1);
    });
    tex.add(symbol, 0, left, 0, SYMBOL_SIZE, SYMBOL_SIZE);
  });
  tex.refresh();
}

function drawDust(scene: Phaser.Scene): void {
  const s = 6;
  const { tex, ctx } = makeCanvas(scene, TEX.dust, s, s);
  ctx.fillStyle = "rgba(220,212,190,0.9)";
  ctx.fillRect(1, 1, s - 2, s - 2);
  ctx.fillStyle = "rgba(190,180,158,0.9)";
  ctx.fillRect(2, 2, 2, 2);
  tex.refresh();
}

// ---------------------------------------------------------------------------
// Avatar spritesheets. One data-driven routine renders all six palettes.
// Layout: 4 rows (down, left, right, up) x 6 columns:
//   col 0..1 = idle breathe (bob 0, bob 1)
//   col 2..5 = walk cycle (contact, passing, contact, passing) with arm swing
// 32x32 frames, GBA-ish proportions: head ~40% height, 2px outline.
// ---------------------------------------------------------------------------

const FRAME = AVATAR_FRAME_SIZE;
const DIRS_ORDER = ["down", "left", "right", "up"] as const;
type SheetDir = (typeof DIRS_ORDER)[number];

const COLS = 6;
const ROWS = 4;
// Leave the original direction rows and all 24 animation indices intact.
export const SEATED_FRAME = COLS * ROWS;

/** Column ranges within a direction row. */
const IDLE_COLS = [0, 1] as const;
const WALK_COLS = [2, 3, 4, 5] as const;

/** Frame index in the sheet for (dir, column). */
function sheetFrame(dir: SheetDir, col: number): number {
  return DIRS_ORDER.indexOf(dir) * COLS + col;
}

/**
 * Back-compat helper kept for the scene's initial static frame: the idle "rest"
 * frame for a direction. (Older signature took a pose; we expose the first idle.)
 */
export function frameIndex(dir: SheetDir, _pose?: string): number {
  return sheetFrame(dir, IDLE_COLS[0]);
}

// Pose tables. Idle = gentle breathe bob; walk = 4-frame contact/passing cycle
// with opposing arm/leg swing. Defined once (module scope) — no per-frame alloc.
const IDLE_POSES: PoseParams[] = [
  REST_POSE,
  { bob: 1, armL: 0, armR: 0, legL: 0, legR: 0 },
];
const WALK_POSES: PoseParams[] = [
  { bob: 0, armL: 1, armR: -1, legL: 1, legR: 0 }, // left foot forward
  { bob: 1, armL: 0, armR: 0, legL: 0, legR: 0 }, // passing
  { bob: 0, armL: -1, armR: 1, legL: 0, legR: 1 }, // right foot forward
  { bob: 1, armL: 0, armR: 0, legL: 0, legR: 0 }, // passing
];

function drawAvatarSheet(scene: Phaser.Scene, id: AvatarId): void {
  const pal = AVATAR_PALETTES[id];
  const { tex, ctx } = makeCanvas(scene, TEX.avatarSheet(id), COLS * FRAME, (ROWS + 1) * FRAME);
  for (let r = 0; r < ROWS; r++) {
    const dir = DIRS_ORDER[r];
    // Idle columns.
    for (let i = 0; i < IDLE_COLS.length; i++) {
      drawAvatarFrame(ctx, IDLE_COLS[i] * FRAME, r * FRAME, pal, dir, IDLE_POSES[i]);
    }
    // Walk columns.
    for (let i = 0; i < WALK_COLS.length; i++) {
      drawAvatarFrame(ctx, WALK_COLS[i] * FRAME, r * FRAME, pal, dir, WALK_POSES[i]);
    }
  }
  drawAvatarFrame(ctx, 0, ROWS * FRAME, pal, "down", SEATED_POSE);
  tex.refresh();
  // Register the frame grid so the texture is usable as a spritesheet.
  const phaserTex = scene.textures.get(TEX.avatarSheet(id));
  let i = 0;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      phaserTex.add(i, 0, c * FRAME, r * FRAME, FRAME, FRAME);
      i++;
    }
  }
  phaserTex.add(SEATED_FRAME, 0, 0, ROWS * FRAME, FRAME, FRAME);
}

// ---------------------------------------------------------------------------
// Animations: 4-frame walk + 2-frame idle breathe per avatar + direction.
// ---------------------------------------------------------------------------

export function animKey(id: AvatarId, dir: SheetDir, kind: "walk" | "idle"): string {
  return `${id}:${kind}:${dir}`;
}

function registerAnimations(scene: Phaser.Scene, id: AvatarId): void {
  const sheet = TEX.avatarSheet(id);
  for (const dir of DIRS_ORDER) {
    if (!scene.anims.exists(animKey(id, dir, "walk"))) {
      scene.anims.create({
        key: animKey(id, dir, "walk"),
        frames: WALK_COLS.map((c) => ({ key: sheet, frame: sheetFrame(dir, c) })),
        frameRate: 9,
        repeat: -1,
      });
    }
    if (!scene.anims.exists(animKey(id, dir, "idle"))) {
      scene.anims.create({
        key: animKey(id, dir, "idle"),
        frames: IDLE_COLS.map((c) => ({ key: sheet, frame: sheetFrame(dir, c) })),
        frameRate: 1.6, // slow breathe bob
        repeat: -1,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Public entrypoint: build every texture + animation once at scene preload.
// ---------------------------------------------------------------------------

export function buildAllTextures(scene: Phaser.Scene): void {
  installMapMaterials(scene);

  // Furniture (+ flicker alt frames where applicable).
  installFurniture(scene, (Object.keys(FURNITURE_SPECS) as FurnitureKind[]).map(nativeFrame));

  // FX.
  drawShadow(scene);
  drawSteam(scene);
  drawDust(scene);
  installOfficeSymbols(scene);

  // Avatars + animations.
  for (const id of AVATAR_IDS) {
    drawAvatarSheet(scene, id);
    registerAnimations(scene, id);
  }
}

export type { SheetDir };
