// ---------------------------------------------------------------------------
// Pure presentation constants for the Phaser rendering layer.
// Palettes, timing, depth bands. NO business logic lives here — these are
// look-up tables consumed by the texture generator and the scene.
// ---------------------------------------------------------------------------

import type { Department } from "@pixeloffice/shared";
import { TILE } from "@pixeloffice/shared";

export { TILE };

// Phaser indexes keyboard events by keyCode, independent of the active layout.
// Keep the scene and HUD on the same set of walking keys.
export const ARROW_KEYS = { left: 37, up: 38, right: 39, down: 40 } as const;
export const WALK_KEYS = { up: 87, left: 65, down: 83, right: 68 } as const; // W A S D
export const ARROW_KEY_CODES: ReadonlySet<number> = new Set(Object.values(ARROW_KEYS));
export const WALK_KEY_CODES: ReadonlySet<number> = new Set([
  ...ARROW_KEY_CODES, ...Object.values(WALK_KEYS),
]);
export const INTERACT_KEY_CODE = 69; // E

// --- Timing -----------------------------------------------------------------

/** Milliseconds to walk a single tile (Pokémon Emerald grid step feel). */
export const STEP_MS = 150;
/** Default camera zoom level. */
export const CAMERA_ZOOM = 1.5;
/** How long a chat bubble stays on screen. */
export const BUBBLE_MS = 4000;
/** Max characters shown in a chat bubble. */
export const BUBBLE_MAX_CHARS = 60;
/** How long an emote bubble stays on screen before it fades. */
export const EMOTE_MS = 2500;
/** Min/max camera zoom the settings slider may request. */
export const ZOOM_MIN = 1.0;
export const ZOOM_MAX = 2.0;
/** Smooth camera pan/zoom tween duration (ms). */
export const PAN_MS = 600;
export const ZOOM_TWEEN_MS = 300;
/** After a pan-to-player, how long before the camera resumes following self. */
export const PAN_RESUME_MS = 1500;
/** Half-duration of the camera fade out/in when swapping floors (ms). Instant
 *  under reduced-motion. */
export const FLOOR_FADE_MS = 220;

// --- Depth bands ------------------------------------------------------------
// Floors at the bottom, then walls, then y-sorted entities, then UI on top.

export const DEPTH_FLOOR = 0;
export const DEPTH_RUG = 1;
export const DEPTH_AREA_LABEL = 6; // mounted on walls, always under moving people
export const DEPTH_WALL = 5;
/** y-sorted entities (furniture + characters) get setDepth(pixelY + this). */
export const DEPTH_ENTITY_BASE = 10;
/** Bubbles / badges that should float above everything in the world. */
export const DEPTH_OVERLAY = 100000;

// --- Background -------------------------------------------------------------

// Match the HUD parchment where a small floor or an edge pan ends.
export const BG_COLOR_NUM = 0xf7f2e7;

// --- Floor / department palettes -------------------------------------------
// Each area type maps to a base floor + a carpet tint per department.

export type FloorKind = "carpet" | "wood" | "tile" | "checker";

export interface FloorStyle {
  /** How this floor is rendered (woven carpet, wood planks, cool tile, checker). */
  kind: FloorKind;
  /** Lighter base tone. */
  light: string;
  /** Darker base / weave tone. */
  dark: string;
  /** Subtle grain fleck colour. */
  fleck: string;
  /** Occasional accent tile / grout / plank line colour. */
  accent: string;
}

// Desaturated surfaces stay behind the characters. Oak is the shared spine;
// tinted textiles give each neighborhood a quieter, recognizable identity.
export const HALLWAY_FLOOR: FloorStyle = {
  kind: "wood", light: "#cab08e", dark: "#bda383", fleck: "#dbc19c", accent: "#ac9477",
};
export const RECEPTION_FLOOR: FloorStyle = {
  kind: "tile", light: "#d9cbb0", dark: "#d1c2a5", fleck: "#e7dabf", accent: "#bbab91",
};
export const MEETING_FLOOR: FloorStyle = {
  kind: "wood", light: "#b99b76", dark: "#aa8e6c", fleck: "#ceb38e", accent: "#988066",
};
export const COFFEE_FLOOR: FloorStyle = {
  kind: "tile", light: "#c19a7e", dark: "#bc967d", fleck: "#d0ae91", accent: "#a9846b",
};
export const LOUNGE_FLOOR: FloorStyle = {
  kind: "carpet", light: "#91a193", dark: "#8c9b8f", fleck: "#a3af9c", accent: "#879886",
};
export const DEPARTMENT_FLOOR: Record<Department, FloorStyle> = {
  Engineering: { kind: "carpet", light: "#a6b3a4", dark: "#a0ad9e", fleck: "#b5bfae", accent: "#98a995" },
  Product: { kind: "carpet", light: "#c5af99", dark: "#bfa992", fleck: "#d2bba2", accent: "#b8a28b" },
  Design: { kind: "carpet", light: "#b3bba0", dark: "#abb398", fleck: "#c1c7ae", accent: "#a4ad91" },
  HR: { kind: "carpet", light: "#b7adb5", dark: "#b1a7af", fleck: "#c5bcc2", accent: "#a49da4" },
};

/** Number of deterministic variation tiles generated per floor type. */
export const FLOOR_VARIANTS = 3;

// --- Wall palette -----------------------------------------------------------

export const WALL_TOP = "#7f8a99"; // top highlight face
export const WALL_TOP_LIGHT = "#9aa6b5"; // bright lip on the top face
export const WALL_FRONT = "#565f6c"; // front shaded face
export const WALL_FRONT_LIGHT = "#646e7c"; // highlight row below the top lip
export const WALL_FRONT_DARK = "#434b56";
export const WALL_BASEBOARD = "#363d47"; // skirting line at the floor
export const WALL_OUTLINE = "#2e333b";

// --- Window (north outer wall) ---------------------------------------------

export const WINDOW_FRAME = "#cdd4dc";
export const WINDOW_FRAME_DARK = "#9aa3ad";
export const WINDOW_SKY_TOP = "#9fd3f2"; // top of the sky gradient
export const WINDOW_SKY_BOTTOM = "#dbeefb"; // horizon haze
export const WINDOW_GLASS_SHEEN = "#ffffff";
