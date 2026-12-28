// ---------------------------------------------------------------------------
// Pure presentation constants for the Phaser rendering layer.
// Palettes, timing, depth bands. NO business logic lives here — these are
// look-up tables consumed by the texture generator and the scene.
// ---------------------------------------------------------------------------

import type { AvatarId, Department } from "@pixeloffice/shared";
import { TILE } from "@pixeloffice/shared";

export { TILE };

// Phaser indexes keyboard events by keyCode, independent of the active layout.
// Keep the scene and HUD on the same set of walking keys.
export const ARROW_KEYS = { left: 37, up: 38, right: 39, down: 40 } as const;
export const WALK_KEYS = { up: 87, left: 65, down: 83, right: 68 } as const; // W A S D
export const WALK_KEY_CODES: ReadonlySet<number> = new Set([
  ...Object.values(ARROW_KEYS), ...Object.values(WALK_KEYS),
]);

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

// --- Avatar palettes --------------------------------------------------------
// GBA-style 4-tone-ish palette per avatar id. Drawing code is data-driven:
// one routine reads this table, never six copies.

/** Distinct hair silhouette per avatar so the cast reads apart at a glance. */
export type HairStyle = "spiky" | "bob" | "curly" | "cap" | "long" | "buzz";

export interface AvatarPalette {
  /** Main shirt / hair accent colour. */
  shirt: string;
  /** Lighter shade of the shirt for top-lit highlight. */
  shirtLight: string;
  /** Darker shade of the shirt for shading. */
  shirtDark: string;
  /** Hair colour. */
  hair: string;
  /** Hair highlight (top sheen). */
  hairLight: string;
  /** Trousers colour. */
  pants: string;
  /** Darker trousers shade. */
  pantsDark: string;
  /** Shoe colour. */
  shoes: string;
  /** Skin tone. */
  skin: string;
  /** Darker skin tone for shading (nose/jaw). */
  skinDark: string;
  /** Outline colour (near-black). */
  outline: string;
  /** Hair silhouette shape for this avatar. */
  hairStyle: HairStyle;
}

const SKIN = "#e8b58c";
const SKIN_DARK = "#cf9468";
const SKIN_ALT = "#d49a6a";
const SKIN_ALT_DARK = "#b87c4f";
const OUTLINE = "#1a1a22";

export const AVATAR_PALETTES: Record<AvatarId, AvatarPalette> = {
  ruby: {
    shirt: "#d8324b",
    shirtLight: "#ef5870",
    shirtDark: "#9c1f33",
    hair: "#3a2a26",
    hairLight: "#523a32",
    pants: "#36405a",
    pantsDark: "#272f44",
    shoes: "#22262e",
    skin: SKIN,
    skinDark: SKIN_DARK,
    outline: OUTLINE,
    hairStyle: "spiky",
  },
  sapphire: {
    shirt: "#2f6fd0",
    shirtLight: "#5b93ec",
    shirtDark: "#1e4a93",
    hair: "#231f2e",
    hairLight: "#383145",
    pants: "#2b3346",
    pantsDark: "#1d2433",
    shoes: "#22262e",
    skin: SKIN,
    skinDark: SKIN_DARK,
    outline: OUTLINE,
    hairStyle: "bob",
  },
  emerald: {
    shirt: "#2faa5e",
    shirtLight: "#52c97f",
    shirtDark: "#1c7741",
    hair: "#2c2420",
    hairLight: "#443730",
    pants: "#384055",
    pantsDark: "#28303f",
    shoes: "#22262e",
    skin: SKIN_ALT,
    skinDark: SKIN_ALT_DARK,
    outline: OUTLINE,
    hairStyle: "curly",
  },
  amber: {
    shirt: "#e08a2a",
    shirtLight: "#f5a948",
    shirtDark: "#a85f17",
    hair: "#4a3220",
    hairLight: "#67492f",
    pants: "#3a3548",
    pantsDark: "#2a2636",
    shoes: "#22262e",
    skin: SKIN,
    skinDark: SKIN_DARK,
    outline: OUTLINE,
    hairStyle: "cap",
  },
  violet: {
    shirt: "#8a52d8",
    shirtLight: "#a877ee",
    shirtDark: "#5f339c",
    hair: "#2a2230",
    hairLight: "#403448",
    pants: "#33304a",
    pantsDark: "#242238",
    shoes: "#22262e",
    skin: SKIN_ALT,
    skinDark: SKIN_ALT_DARK,
    outline: OUTLINE,
    hairStyle: "long",
  },
  slate: {
    shirt: "#73808f",
    shirtLight: "#94a1af",
    shirtDark: "#4d5764",
    hair: "#2a2e34",
    hairLight: "#3f454d",
    pants: "#363b44",
    pantsDark: "#262a31",
    shoes: "#22262e",
    skin: SKIN,
    skinDark: SKIN_DARK,
    outline: OUTLINE,
    hairStyle: "buzz",
  },
};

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
