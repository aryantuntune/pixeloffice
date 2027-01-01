// One native frame painter for both world sprites and the static appearance picker.
// No engine, texture manager, network, animation loop or browser globals at import.
import type { AvatarId, Direction } from "@pixeloffice/shared";
import { px } from "./pixels";

/** Native size of our procedural sprite, independent of its display scale. */
export const AVATAR_FRAME_SIZE = 32;

// --- Avatar palettes --------------------------------------------------------
// GBA-style 4-tone-ish palette per avatar id. Drawing code is data-driven:
// one routine reads this table, never six copies.

/** Distinct hair silhouette per avatar so the cast reads apart at a glance. */
type HairStyle = "spiky" | "bob" | "curly" | "cap" | "long" | "buzz";

interface AvatarPalette {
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

export interface PoseParams {
  /** Static, forward-facing rest on a chair. */
  seated?: true;
  /** Whole-body vertical bob (idle breathe). */
  bob: number;
  /** Forward arm offset (positive = the near arm swings forward), per side. */
  armL: number;
  armR: number;
  /** Leg lift: which foot is forward/up this frame. */
  legL: number;
  legR: number;
}

function drawHair(
  p: (x: number, y: number, w: number, h: number, c: string) => void,
  style: HairStyle,
  dir: Direction,
  hair: string,
  hairLight: string,
  by: number,
): void {
  const back = dir === "up";
  if (style === "buzz") {
    // Close-cropped: thin cap hugging the skull.
    p(9, 3 + by, 14, back ? 9 : 3, hair);
    if (!back) {
      p(9, 6 + by, 2, 1, hair);
      p(21, 6 + by, 2, 1, hair);
    }
    p(10, 3 + by, 12, 1, hairLight);
    return;
  }
  if (style === "cap") {
    // Baseball cap: solid brim + dome.
    p(8, 2 + by, 16, 4, hair);
    p(9, 1 + by, 14, 1, hair);
    p(10, 1 + by, 12, 1, hairLight);
    if (dir === "down") p(8, 6 + by, 16, 2, hair); // brim shadow line
    if (dir === "left") p(6, 6 + by, 4, 2, hair); // brim juts left
    if (dir === "right") p(22, 6 + by, 4, 2, hair); // brim juts right
    if (dir === "up") p(9, 3 + by, 14, 6, hair);
    return;
  }
  if (style === "spiky") {
    p(9, 3 + by, 14, back ? 9 : 4, hair);
    // Spikes poking up across the top.
    for (let sx = 9; sx <= 21; sx += 3) {
      p(sx, 1 + by, 2, 2, hair);
    }
    p(10, 3 + by, 4, 1, hairLight);
    if (!back) {
      p(9, 7 + by, 2, 2, hair);
      p(21, 7 + by, 2, 2, hair);
    }
    return;
  }
  if (style === "bob") {
    // Rounded bob framing the face down to the jaw.
    p(8, 3 + by, 16, back ? 10 : 5, hair);
    p(8, 7 + by, 2, back ? 5 : 6, hair); // left fall
    p(22, 7 + by, 2, back ? 5 : 6, hair); // right fall
    p(10, 3 + by, 10, 1, hairLight);
    return;
  }
  if (style === "curly") {
    // Bumpy curly top via stacked dots.
    p(9, 4 + by, 14, back ? 8 : 4, hair);
    for (let cx = 8; cx <= 22; cx += 3) {
      p(cx, 2 + by, 3, 3, hair);
    }
    p(8, 6 + by, 2, 2, hair);
    p(22, 6 + by, 2, 2, hair);
    p(11, 3 + by, 3, 1, hairLight);
    return;
  }
  // long: shoulder-length hair with side curtains.
  p(8, 3 + by, 16, back ? 12 : 5, hair);
  p(8, 7 + by, 3, back ? 7 : 9, hair); // left curtain
  p(21, 7 + by, 3, back ? 7 : 9, hair); // right curtain
  p(10, 3 + by, 11, 1, hairLight);
}

export function drawAvatarFrame(
  ctx: CanvasRenderingContext2D,
  ox: number,
  oy: number,
  pal: AvatarPalette,
  dir: Direction,
  pose: PoseParams,
): void {
  const p = (x: number, y: number, w: number, h: number, c: string) => px(ctx, ox + x, oy + y, w, h, c);
  const by = pose.bob; // body bob

  const OUT = pal.outline;

  if (!pose.seated) {
    // Standing and walking legs sit behind the shirt.
    p(11, 22 + by, 10, 5, pal.pants);
    p(11, 25 + by, 10, 1, pal.pantsDark);
    p(15, 22 + by, 2, 5, OUT);
    p(11, 27 + by - pose.legL, 4, 2 + pose.legL, pal.shoes);
    p(17, 27 + by - pose.legR, 4, 2 + pose.legR, pal.shoes);
  }

  // --- Body / shirt ---
  p(9, 14 + by, 14, 9, OUT); // torso outline
  p(10, 15 + by, 12, 7, pal.shirt);
  p(10, 15 + by, 12, 2, pal.shirtLight); // top-lit highlight
  p(10, 20 + by, 12, 2, pal.shirtDark); // lower shading

  if (pose.seated) {
    // The knees project in front of the lower shirt. Keep the soles on
    // the same row as the upright rest frame and leave the chair base visible.
    for (const x of [9, 17]) {
      p(x, 23, 6, 5, OUT);
      p(x + 1, 23, 4, 3, pal.pants);
      p(x + 1, 26, 4, 1, pal.pantsDark);
      p(x + 1, 27, 4, 2, pal.shoes);
    }
  }

  // Arms depend on facing + swing.
  if (dir === "down" || dir === "up") {
    const ly = 15 + by - pose.armL;
    const ry = 15 + by - pose.armR;
    p(8, ly, 3, 6, OUT);
    p(21, ry, 3, 6, OUT);
    p(9, ly + 1, 1, 4, pal.shirtDark);
    p(22, ry + 1, 1, 4, pal.shirtDark);
    p(8, ly + 5, 2, 2, pal.skin); // hands
    p(22, ry + 5, 2, 2, pal.skin);
  } else if (dir === "left") {
    const ly = 15 + by - pose.armL;
    p(9, ly, 3, 6, OUT);
    p(10, ly + 1, 1, 4, pal.shirtDark);
    p(9, ly + 5, 2, 2, pal.skin);
  } else {
    const ry = 15 + by - pose.armR;
    p(20, ry, 3, 6, OUT);
    p(21, ry + 1, 1, 4, pal.shirtDark);
    p(21, ry + 5, 2, 2, pal.skin);
  }

  // --- Head (big, ~13px tall ≈ 40% of 32) ---
  p(8, 2 + by, 16, 14, OUT); // outline
  p(9, 3 + by, 14, 12, pal.skin); // face

  // Hair silhouette per avatar style.
  drawHair(p, pal.hairStyle, dir, pal.hair, pal.hairLight, by);

  // Face features by direction.
  if (dir === "down") {
    p(12, 9 + by, 2, 3, OUT); // eyes
    p(18, 9 + by, 2, 3, OUT);
    p(12, 9 + by, 1, 1, "#ffffff"); // eye glints
    p(18, 9 + by, 1, 1, "#ffffff");
    p(15, 11 + by, 2, 1, pal.skinDark); // nose
    p(14, 13 + by, 4, 1, "#8a5a44"); // mouth
  } else if (dir === "up") {
    // Back of head: hair already covers it; add a nape shadow.
    p(10, 14 + by, 12, 1, pal.hair);
  } else if (dir === "left") {
    p(11, 9 + by, 2, 3, OUT); // visible eye
    p(11, 9 + by, 1, 1, "#ffffff");
    p(9, 11 + by, 1, 2, pal.skinDark); // nose at facing edge
    p(11, 13 + by, 3, 1, "#8a5a44"); // mouth
  } else {
    p(19, 9 + by, 2, 3, OUT);
    p(20, 9 + by, 1, 1, "#ffffff");
    p(22, 11 + by, 1, 2, pal.skinDark);
    p(18, 13 + by, 3, 1, "#8a5a44");
  }
}

export const REST_POSE: Readonly<PoseParams> = { bob: 0, armL: 0, armR: 0, legL: 0, legR: 0 };
export const SEATED_POSE: Readonly<PoseParams> = { ...REST_POSE, seated: true, bob: 3, armL: 1, armR: 1 };

/** The same front-facing rest frame registered as frame zero in the world sheet. */
export function paintAvatarPortrait(ctx: CanvasRenderingContext2D, id: AvatarId): void {
  drawAvatarFrame(ctx, 0, 0, AVATAR_PALETTES[id], "down", REST_POSE);
}
