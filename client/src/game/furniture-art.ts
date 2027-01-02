import { TILE, WINDOW_WEAVE_TABLE, type FurnitureKind } from "@pixeloffice/shared";
import { WEAVE_PANES } from "../window-weave-panes";
import { px } from "./pixels";
import type { FurnitureFrame } from "./furniture-plan";

// The original art is authored for the native tile sizes below.
function transparent(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.clearRect(0, 0, w, h);
}

function outlineRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  outline = "#20242c",
): void {
  px(ctx, x, y, w, h, outline);
  px(ctx, x + 1, y + 1, w - 2, h - 2, fill);
}

interface FurnSpec {
  w: number; // tiles
  h: number; // tiles
  /** glow=true draws the "lit" frame (screen/LED bright); used for the alt frame. */
  draw(ctx: CanvasRenderingContext2D, W: number, H: number, glow: boolean): void;
  /** If true a second (alt) texture is generated for a 2-frame flicker. */
  flicker?: boolean;
}

export const FURNITURE_SPECS: Record<FurnitureKind, FurnSpec> = {
  desk: {
    w: 2,
    h: 1,
    flicker: true,
    draw(ctx, W, H, glow) {
      transparent(ctx, W, H);
      // Wooden desk top with a sheen and a front apron.
      outlineRect(ctx, 1, 7, W - 2, H - 11, "#9c6b3f");
      px(ctx, 2, 8, W - 4, 2, "#b98a55"); // top sheen
      px(ctx, 2, H - 6, W - 4, 2, "#7c512e"); // apron shadow
      // Monitor.
      const mx = Math.floor(W / 2) - 10;
      outlineRect(ctx, mx, 1, 20, 14, "#1c1e24"); // dark bezel
      const screen = glow ? "#172030" : "#0f141f"; // dark screen
      px(ctx, mx + 2, 3, 16, 9, screen); // screen
      px(ctx, mx + 3, 4, 7, 3, glow ? "#2a3750" : "#1e273a"); // reflection
      px(ctx, mx + 2, 11, 16, 1, "#172030"); // subtle glow foot
      outlineRect(ctx, mx + 8, 15, 4, 3, "#2a2e36"); // stand
      // Keyboard, mouse, papers on the desk top.
      px(ctx, mx - 6, H - 6, 18, 4, "#3a3f48"); // keyboard
      for (let kx = mx - 5; kx < mx + 11; kx += 3) px(ctx, kx, H - 5, 2, 1, "#586070"); // keys
      px(ctx, mx + 13, H - 5, 3, 2, "#454c58"); // mouse
      px(ctx, 4, H - 7, 6, 5, "#e8e2d4"); // paper stack
      px(ctx, 5, H - 6, 4, 1, "#c7c0b0");
    },
  },
  chair: {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      const cx = Math.floor(W / 2);
      outlineRect(ctx, cx - 7, 3, 14, 8, "#3a4252"); // backrest
      px(ctx, cx - 5, 4, 10, 2, "#4a5468"); // backrest highlight
      outlineRect(ctx, cx - 8, 12, 16, 6, "#4a5468"); // seat
      px(ctx, cx - 6, 13, 12, 1, "#5a6480"); // seat sheen
      px(ctx, cx - 1, 18, 2, 7, "#2a2e36"); // post
      px(ctx, cx - 6, H - 4, 12, 2, "#22262e"); // base
      px(ctx, cx - 6, H - 3, 2, 2, "#15171c"); // caster
      px(ctx, cx + 4, H - 3, 2, 2, "#15171c");
    },
  },
  table: {
    w: 3,
    h: 2,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // Meeting table: wood slab with a darker rim + legs.
      outlineRect(ctx, 3, 7, W - 6, H - 16, "#684c39"); // rim
      px(ctx, 5, 9, W - 10, H - 20, "#9b7352"); // inner top
      px(ctx, 6, 10, W - 12, 3, "#c29b70"); // sheen
      // Legs.
      px(ctx, 8, H - 11, 4, 8, "#684c39");
      px(ctx, W - 12, H - 11, 4, 8, "#684c39");
      // Documents + a coffee cup scattered on top.
      px(ctx, 12, 13, 8, 6, "#e8e2d4");
      px(ctx, 13, 14, 6, 1, "#bcb4a2");
      px(ctx, 13, 16, 6, 1, "#bcb4a2");
      px(ctx, W - 24, 14, 7, 5, "#d8d0c0");
      outlineRect(ctx, W - 16, 12, 5, 5, "#e7eef2"); // mug
      px(ctx, W - 14, 13, 1, 3, "#9a6b3f"); // mug coffee
    },
  },
  sofa: {
    w: 3,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      outlineRect(ctx, 1, 4, W - 2, H - 6, "#405c4f"); // body
      px(ctx, 3, 5, W - 6, 5, "#698274"); // backrest
      px(ctx, 3, 5, W - 6, 1, "#9cae92"); // back sheen
      // Cushions with seams.
      const seats = Math.max(1, Math.floor((W - 6) / 18));
      const sw = Math.floor((W - 8) / seats);
      for (let i = 0; i < seats; i++) {
        const sx = 4 + i * sw;
        outlineRect(ctx, sx, 11, sw - 2, H - 16, "#819883");
        px(ctx, sx + 2, 12, sw - 5, 1, "#afbd9f"); // cushion sheen
        px(ctx, sx + sw - 2, 12, 1, H - 18, "#5b7563"); // seam shadow
      }
      // A seat reads as upholstered, not a rack: short timber feet and a
      // folded ochre cushion on the window end.
      px(ctx, 6, H - 4, 4, 3, "#574a37");
      px(ctx, W - 10, H - 4, 4, 3, "#574a37");
      if (W >= 48) {
        px(ctx, 8, 10, 12, 9, "#a98451");
        px(ctx, 9, 10, 10, 1, "#d9b77c");
        px(ctx, 10, 14, 8, 1, "#c7a469");
      }
      // Armrests.
      px(ctx, 1, 6, 3, H - 9, "#3c594c");
      px(ctx, W - 4, 6, 3, H - 9, "#3c594c");
    },
  },
  plant: {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      const cx = Math.floor(W / 2);
      // Terracotta pot with rim + highlight.
      outlineRect(ctx, cx - 6, H - 11, 12, 9, "#9a5b3a");
      px(ctx, cx - 5, H - 10, 10, 2, "#b87248"); // rim
      px(ctx, cx - 4, H - 8, 2, 5, "#b5774f"); // pot highlight
      // Foliage: two leaf shapes (rounded clump + pointed sprigs).
      ctx.fillStyle = "#3e654d";
      ctx.beginPath();
      ctx.arc(cx, H - 16, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#587b53";
      ctx.beginPath();
      ctx.arc(cx - 5, H - 14, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx + 5, H - 15, 5, 0, Math.PI * 2);
      ctx.fill();
      // Separate fronds on one stem: a recognisable upright silhouette at
      // one tile, with the sun on the upper-left leaves and a visible clay pot.
      px(ctx, cx - 1, H - 25, 2, 13, "#395742");
      for (const [dx, dy, length] of [[-8, -24, 7], [2, -22, 8], [-9, -18, 8], [1, -16, 9]]) {
        px(ctx, cx + dx, H + dy, length, 3, "#6f8b58");
        px(ctx, cx + dx + 1, H + dy - 1, length - 2, 1, "#9cac73");
      }
      // Pointed leaf sprigs (the second shape).
      px(ctx, cx - 1, H - 27, 2, 6, "#73905c");
      px(ctx, cx - 6, H - 23, 2, 5, "#587b53");
      px(ctx, cx + 4, H - 24, 2, 5, "#587b53");
      px(ctx, cx - 3, H - 18, 3, 3, "#a7b777"); // leaf highlight
      // Dark base of leaves.
      px(ctx, cx - 9, H - 13, 18, 1, "#1f5e30");
    },
  },
  counter: {
    w: 11,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      outlineRect(ctx, 0, 6, W, H - 8, "#6b4a30"); // cabinet
      px(ctx, 0, 4, W, 4, "#d2cab8"); // light countertop
      px(ctx, 0, 4, W, 1, "#ece6d4"); // counter sheen
      px(ctx, 0, 7, W, 1, "#8a6342"); // under-counter shadow
      // Cabinet door seams + handles.
      for (let x = 16; x < W; x += 16) {
        px(ctx, x, 9, 1, H - 13, "#4d3420");
        px(ctx, x - 4, 11, 2, 1, "#caa06e"); // handle
      }
      // A couple of mugs on the counter.
      outlineRect(ctx, 24, 1, 5, 4, "#e7eef2");
      px(ctx, 28, 2, 2, 2, "#cfd8de"); // mug handle
      outlineRect(ctx, W - 40, 1, 5, 4, "#e0c14c");
      px(ctx, W - 36, 2, 2, 2, "#c9aa3c");
    },
  },
  "coffee-machine": {
    w: 1,
    h: 1,
    flicker: true,
    draw(ctx, W, H, glow) {
      transparent(ctx, W, H);
      outlineRect(ctx, 6, 1, W - 12, H - 8, "#2c2f36"); // body
      px(ctx, 9, 4, W - 18, 5, "#4a4f59"); // panel
      px(ctx, 10, 5, 3, 2, glow ? "#ff6a60" : "#e5544b"); // red LED (flickers)
      px(ctx, 14, 5, 3, 2, "#3ecf6e"); // ready LED
      px(ctx, 9, 9, W - 18, 1, "#1c1e23"); // panel base
      px(ctx, Math.floor(W / 2) - 2, H - 11, 4, 3, "#1a1c20"); // spout
      px(ctx, Math.floor(W / 2) - 3, H - 8, 6, 2, "#15171b"); // drip tray
      // A waiting mug under the spout.
      outlineRect(ctx, Math.floor(W / 2) - 3, H - 6, 6, 4, "#e7eef2");
    },
  },
  "reception-desk": {
    w: 4,
    h: 1,
    flicker: true,
    draw(ctx, W, H, glow) {
      transparent(ctx, W, H);
      outlineRect(ctx, 1, 5, W - 2, H - 7, "#8a5a34"); // desk body
      px(ctx, 1, 3, W - 2, 4, "#d8cba6"); // top
      px(ctx, 1, 3, W - 2, 1, "#ece2c4"); // sheen
      px(ctx, 1, 7, W - 2, 1, "#6b4526"); // under-counter shadow
      // Front panel logo band.
      px(ctx, 6, 12, W - 12, 4, "#a86f40");
      px(ctx, 8, 13, W - 16, 1, "#c08a55"); // band highlight
      // Small monitor on the counter.
      outlineRect(ctx, W - 26, 1, 16, 7, "#1c1e24");
      px(ctx, W - 24, 2, 12, 4, glow ? "#172030" : "#0f141f");
      // Service bell on the counter.
      ctx.fillStyle = "#d9b441";
      ctx.beginPath();
      ctx.arc(8, 4, 3, Math.PI, Math.PI * 2);
      ctx.fill();
      px(ctx, 5, 4, 6, 1, "#a8842c"); // bell base
      px(ctx, 8, 0, 1, 1, "#f0d670"); // bell button
    },
  },
  rug: {
    w: 4,
    h: 3,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      wovenRug(ctx, W, H);

    },
  },
  "door-mat": {
    w: 2,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      outlineRect(ctx, 2, 4, W - 4, H - 8, "#3a4a3a", "#243024"); // mat
      px(ctx, 3, 5, W - 6, 1, "#52684f"); // top bevel highlight
      // Coir weave detail.
      for (let y = 7; y < H - 5; y += 3) px(ctx, 4, y, W - 8, 1, "#46583f");
      for (let x = 6; x < W - 4; x += 4) px(ctx, x, 6, 1, H - 11, "#33422f");
      // "Welcome" hint: a brighter centre band.
      px(ctx, 8, H / 2 - 1, W - 16, 2, "#6b8265");
    },
  },
  "desk-engineering": {
    w: 2,
    h: 1,
    flicker: true,
    draw(ctx, W, H, glow) {
      transparent(ctx, W, H);
      // Sleek tech gray desk top
      outlineRect(ctx, 1, 7, W - 2, H - 11, "#4d5764");
      px(ctx, 2, 8, W - 4, 1, "#647283"); // sheen
      px(ctx, 2, H - 6, W - 4, 2, "#323842"); // apron shadow

      // Center Wide Monitor (Curved screen look)
      const mx = Math.floor(W / 2) - 10;
      outlineRect(ctx, mx, 1, 20, 14, "#1e222b"); // dark bezel
      const screenColor = glow ? "#1c2c26" : "#0d1a15";
      px(ctx, mx + 2, 2, 16, 10, screenColor); // screen
      // Code syntax lines
      px(ctx, mx + 3, 3, 5, 1, "#44df7a"); // green keyword
      px(ctx, mx + 9, 3, 4, 1, "#dfa544"); // yellow function
      px(ctx, mx + 3, 5, 9, 1, "#4492df"); // blue string
      px(ctx, mx + 3, 7, 3, 1, "#df5b5b"); // red tag
      px(ctx, mx + 7, 7, 5, 1, "#44df7a"); // green var
      if (glow) px(ctx, mx + 13, 7, 1, 1, "#ffffff"); // blinking cursor
      px(ctx, mx + 3, 9, 7, 1, "#94a0b2"); // comment
      outlineRect(ctx, mx + 8, 15, 4, 3, "#3a3f48"); // stand

      // Left Vertical Monitor (server status logs)
      outlineRect(ctx, mx - 9, 2, 7, 13, "#1e222b");
      px(ctx, mx - 8, 3, 5, 11, "#11151c");
      px(ctx, mx - 7, 4, 3, 1, "#3ecf6e"); // log line
      px(ctx, mx - 7, 6, 2, 1, "#e5544b"); // error log
      px(ctx, mx - 7, 8, 3, 1, "#3ecf6e");
      px(ctx, mx - 7, 10, 4, 1, "#3ecf6e");
      px(ctx, mx - 7, 12, 1, 1, glow ? "#ffeb60" : "#a8992c"); // blinking warning dot

      // Keyboard & controller
      px(ctx, mx - 2, H - 6, 14, 4, "#2d3139"); // keyboard
      for (let kx = mx - 1; kx < mx + 11; kx += 3) px(ctx, kx, H - 5, 2, 1, "#586070");
      px(ctx, mx + 14, H - 5, 3, 2, "#ff5b5b"); // red gaming mouse

      // Red Coffee Mug
      outlineRect(ctx, 4, H - 6, 4, 4, "#d32f2f");
      px(ctx, 5, H - 5, 2, 2, "#684c39"); // coffee inside
      px(ctx, 8, H - 5, 1, 2, "#d32f2f"); // handle

      // Computer Tower (beside desk)
      outlineRect(ctx, W - 10, 10, 8, 18, "#252830");
      px(ctx, W - 8, 12, 4, 1, glow ? "#3ecf6e" : "#1b5e20"); // power LED
      px(ctx, W - 8, 15, 2, 1, "#4a90e2"); // blue USB glow
    },
  },
  "desk-product": {
    w: 2,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // Warm oak wood desk top
      outlineRect(ctx, 1, 7, W - 2, H - 11, "#b9936b");
      px(ctx, 2, 8, W - 4, 1, "#d9bda3"); // sheen
      px(ctx, 2, H - 6, W - 4, 2, "#967554"); // apron shadow

      // Laptop (open) on the left
      outlineRect(ctx, 5, 5, 15, 10, "#4a4f59", "#1c1e23"); // base & screen lip
      px(ctx, 6, 6, 13, 7, "#0f141f"); // dark screen
      px(ctx, 8, 8, 4, 3, "#e5a154"); // chart bar 1
      px(ctx, 13, 7, 4, 4, "#3ecf6e"); // chart bar 2

      // Secondary monitor showing charts on the right
      outlineRect(ctx, W - 24, 1, 18, 14, "#1c1e24");
      px(ctx, W - 22, 2, 14, 10, "#0f141f"); // dark screen
      px(ctx, W - 20, 4, 4, 6, "#4a90e2"); // blue bar
      px(ctx, W - 15, 6, 4, 4, "#f5a623"); // yellow bar
      px(ctx, W - 10, 8, 2, 2, "#7ed321"); // green bar
      outlineRect(ctx, W - 17, 15, 4, 3, "#2a2e36"); // stand

      // Colorful sticky notes
      px(ctx, 25, H - 6, 3, 3, "#ffe066"); // yellow note
      px(ctx, 29, H - 5, 3, 3, "#ff8787"); // pink note

      // Open planner notebook
      outlineRect(ctx, W - 14, H - 6, 10, 5, "#ffffff", "#4a4f59"); // white pages
      px(ctx, W - 13, H - 5, 3, 1, "#bcb4a2"); // notebook lines
      px(ctx, W - 13, H - 3, 3, 1, "#bcb4a2");
      px(ctx, W - 9, H - 5, 3, 1, "#bcb4a2");
      px(ctx, W - 9, H - 3, 3, 1, "#bcb4a2");
      px(ctx, W - 10, H - 6, 1, 5, "#df5b5b"); // red bookmark thread
    },
  },
  "desk-design": {
    w: 2,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // Clean white desk top
      outlineRect(ctx, 1, 7, W - 2, H - 11, "#f4f6f8", "#cbd2dc");
      px(ctx, 2, 8, W - 4, 1, "#ffffff"); // sheen
      px(ctx, 2, H - 6, W - 4, 2, "#b1b8c2"); // apron shadow

      // Center iMac-style screen
      const mx = Math.floor(W / 2) - 11;
      outlineRect(ctx, mx, 1, 22, 14, "#d0d5dd", "#9aa1a9"); // silver bezel
      px(ctx, mx + 2, 2, 18, 9, "#1e1e1e"); // dark Figma UI canvas
      px(ctx, mx + 5, 3, 12, 6, "#a259ff"); // purple artboard
      px(ctx, mx + 7, 4, 4, 2, "#f24e1e"); // orange box in artboard
      px(ctx, mx + 13, 7, 2, 2, "#1abc9c"); // teal designer cursor arrow
      outlineRect(ctx, mx + 9, 15, 4, 3, "#b0b5bd"); // silver stand

      // Drawing Tablet (Wacom) on the left
      outlineRect(ctx, 3, H - 6, 11, 5, "#252830");
      px(ctx, 4, H - 4, 1, 2, "#1abc9c"); // active indicator
      px(ctx, 6, H - 5, 6, 1, "#ffffff"); // stylus outline

      // Succulent plant in terracotta pot on the right
      outlineRect(ctx, W - 9, H - 7, 5, 5, "#d07d58");
      px(ctx, W - 9, H - 9, 2, 2, "#2ecc71"); // green succulent leaf
      px(ctx, W - 7, H - 10, 2, 3, "#27ae60");
      px(ctx, W - 5, H - 8, 2, 2, "#2ecc71");
    },
  },
  "desk-hr": {
    w: 2,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // Mahogany wood desk top
      outlineRect(ctx, 1, 7, W - 2, H - 11, "#8a5a34");
      px(ctx, 2, 8, W - 4, 1, "#aa7d56"); // sheen
      px(ctx, 2, H - 6, W - 4, 2, "#5c3d22"); // apron shadow

      // Standard office monitor showing candidate portal
      const mx = Math.floor(W / 2) - 8;
      outlineRect(ctx, mx, 2, 16, 13, "#1c1e24");
      px(ctx, mx + 2, 3, 12, 8, "#0f141f"); // dark portal page
      px(ctx, mx + 3, 4, 10, 2, "#1d3a54"); // dark blue header
      px(ctx, mx + 4, 7, 2, 2, "#4a5468"); // placeholder avatar

      // Manila Folder Organizer
      outlineRect(ctx, 4, H - 8, 7, 7, "#35485e");
      px(ctx, 5, H - 7, 2, 2, "#ffd275"); // yellow tab
      px(ctx, 8, H - 7, 2, 2, "#4a90e2"); // blue tab

      // Resume stack (overlapping white pages)
      px(ctx, W - 14, H - 7, 8, 6, "#ffffff");
      px(ctx, W - 15, H - 6, 8, 5, "#f4f6f8"); // page shadow
      px(ctx, W - 12, H - 5, 5, 1, "#cbd2dc"); // document lines
      px(ctx, W - 12, H - 3, 5, 1, "#cbd2dc");
    },
  },
  "chair-engineering": {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      const cx = Math.floor(W / 2);
      // Mesh gaming chair: black with red lining
      outlineRect(ctx, cx - 7, 2, 14, 10, "#1c1e23", "#ff3b30"); // high backrest with red edges
      px(ctx, cx - 5, 4, 10, 4, "#2d3139"); // center mesh
      outlineRect(ctx, cx - 8, 12, 16, 6, "#1c1e23", "#ff3b30"); // seat
      px(ctx, cx - 6, 13, 12, 2, "#2d3139"); // seat padding
      px(ctx, cx - 1, 18, 2, 7, "#2a2e36"); // post
      px(ctx, cx - 7, H - 4, 14, 2, "#1c1e23"); // base
      px(ctx, cx - 7, H - 3, 2, 2, "#111215"); // casters
      px(ctx, cx + 5, H - 3, 2, 2, "#111215");
    },
  },
  "chair-product": {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      const cx = Math.floor(W / 2);
      // Padded blue corporate task chair
      outlineRect(ctx, cx - 6, 3, 12, 8, "#357ab8", "#1c2c3e"); // blue back
      px(ctx, cx - 4, 4, 8, 2, "#4a90e2"); // highlight
      outlineRect(ctx, cx - 7, 12, 14, 6, "#357ab8", "#1c2c3e"); // blue seat
      px(ctx, cx - 5, 13, 10, 2, "#4a90e2");
      px(ctx, cx - 1, 18, 2, 7, "#2a2e36"); // post
      px(ctx, cx - 6, H - 4, 12, 2, "#22262e"); // base
    },
  },
  "chair-design": {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      const cx = Math.floor(W / 2);
      // Minimalist circular wooden stool/chair
      outlineRect(ctx, cx - 6, 4, 12, 2, "#4a3f35"); // low wood back outline
      px(ctx, cx - 1, 6, 2, 6, "#7c848e"); // back support bar
      outlineRect(ctx, cx - 7, 12, 14, 5, "#b9936b", "#5c4e43"); // round wood seat
      px(ctx, cx - 5, 13, 10, 1, "#d9bda3"); // seat sheen
      px(ctx, cx - 1, 17, 2, 8, "#7c848e"); // post
      px(ctx, cx - 6, H - 4, 12, 2, "#4a4f59"); // base
    },
  },
  "chair-hr": {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      const cx = Math.floor(W / 2);
      // Comfortable padded teal fabric chair
      outlineRect(ctx, cx - 7, 3, 14, 9, "#1f6b6b", "#0f3a3a"); // back
      px(ctx, cx - 5, 4, 10, 3, "#2ea0a0");
      outlineRect(ctx, cx - 7, 12, 14, 6, "#1f6b6b", "#0f3a3a"); // seat
      px(ctx, cx - 5, 13, 10, 2, "#2ea0a0");
      px(ctx, cx - 1, 18, 2, 7, "#2a2e36"); // post
      px(ctx, cx - 6, H - 4, 12, 2, "#22262e"); // base
    },
  },
  "ping-pong-table": {
    w: 3,
    h: 2,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // Ping pong green surface
      outlineRect(ctx, 2, 4, W - 4, H - 8, "#3e9c35", "#1b5e20");

      // Boundary lines
      px(ctx, 3, 5, W - 6, 1, "#ffffff"); // top
      px(ctx, 3, H - 5, W - 6, 1, "#ffffff"); // bottom
      px(ctx, 3, 5, 1, H - 10, "#ffffff"); // left
      px(ctx, W - 4, 5, 1, H - 10, "#ffffff"); // right

      // Net
      px(ctx, Math.floor(W / 2), 4, 1, H - 8, "#e0e0e0"); // center white net

      // Paddles and Ball
      px(ctx, 20, 12, 2, 2, "#df5b5b"); // red paddle
      px(ctx, W - 22, 16, 2, 2, "#4a90e2"); // blue paddle
      px(ctx, Math.floor(W / 2) - 4, 10, 1, 1, "#ffeb60"); // yellow ball

      // Legs
      px(ctx, 4, H - 4, 2, 4, "#1b5e20");
      px(ctx, W - 6, H - 4, 2, 4, "#1b5e20");
    },
  },
  "pool-table": {
    w: 3,
    h: 2,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // Wooden rail frame.
      outlineRect(ctx, 0, 2, W, H - 4, "#684c39", "#362214");
      // Green felt playfield.
      outlineRect(ctx, 3, 5, W - 6, H - 10, "#11623a", "#0a3f25");
      // Six pockets (4 corners + 2 mid long-rail).
      const pk = (x: number, y: number) => px(ctx, x, y, 2, 2, "#05080a");
      pk(3, 5);
      pk(Math.floor(W / 2) - 1, 4);
      pk(W - 5, 5);
      pk(3, H - 7);
      pk(Math.floor(W / 2) - 1, H - 6);
      pk(W - 5, H - 7);
      // Racked balls + cue.
      px(ctx, W - 12, Math.floor(H / 2) - 1, 2, 2, "#f2c200");
      px(ctx, W - 10, Math.floor(H / 2) - 2, 2, 2, "#1f6fd8");
      px(ctx, W - 10, Math.floor(H / 2), 2, 2, "#ef6258");
      px(ctx, W - 8, Math.floor(H / 2) - 1, 2, 2, "#15181d"); // eight
      px(ctx, 9, Math.floor(H / 2) - 1, 2, 2, "#f4f1e8"); // cue
      // Legs.
      px(ctx, 3, H - 4, 2, 4, "#362214");
      px(ctx, W - 5, H - 4, 2, 4, "#362214");
    },
  },
  "vending-machine": {
    w: 1,
    h: 1,
    flicker: true,
    draw(ctx, W, H, glow) {
      transparent(ctx, W, H);
      // Red machine cabinet
      outlineRect(ctx, 2, 0, W - 4, H - 2, "#b82626", "#6c1212");
      // Glass viewport
      outlineRect(ctx, 5, 4, W - 10, 15, "#15171c", "#6c1212");
      // Soda cans inside
      px(ctx, 7, 6, 2, 2, "#4a90e2"); // blue
      px(ctx, 11, 6, 2, 2, "#ff5b5b"); // red
      px(ctx, 7, 10, 2, 2, "#3ecf6e"); // green
      px(ctx, 11, 10, 2, 2, "#ffeb60"); // yellow
      px(ctx, 7, 14, 2, 2, "#f5a623"); // orange

      // Glowing logo header banner
      px(ctx, 4, 1, W - 8, 2, glow ? "#ffeb60" : "#a8992c");

      // Dispenser slot at bottom
      outlineRect(ctx, 6, H - 7, 10, 4, "#2d3139");
    },
  },
  "water-cooler": {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // White cabinet base
      outlineRect(ctx, 7, 12, W - 14, H - 14, "#f4f6f8", "#cbd2dc");
      // Dispenser bay
      outlineRect(ctx, 9, 15, W - 18, 7, "#2d3139");
      px(ctx, 11, 16, 2, 2, "#4a90e2"); // cold tap
      px(ctx, 15, 16, 2, 2, "#df5b5b"); // hot tap

      // Blue transparent inverted water bottle
      ctx.fillStyle = "rgba(74, 144, 226, 0.7)";
      ctx.fillRect(8, 2, W - 16, 9);
      // Neck collar
      outlineRect(ctx, 10, 10, W - 20, 2, "#cbd2dc");
      // Water level line inside bottle
      ctx.fillStyle = "rgba(74, 144, 226, 0.35)";
      ctx.fillRect(9, 3, W - 18, 3);
    },
  },
  "bookshelf": {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // Dark wood shelf frame
      outlineRect(ctx, 1, 0, W - 2, H - 2, "#684c39", "#362214");
      // Shelf slats
      px(ctx, 2, 10, W - 4, 1, "#362214");
      px(ctx, 2, 20, W - 4, 1, "#362214");

      // Colorful books
      px(ctx, 3, 3, 2, 7, "#df5b5b"); // red
      px(ctx, 5, 4, 2, 6, "#4a90e2"); // blue
      px(ctx, 8, 3, 2, 7, "#ffeb60"); // yellow
      px(ctx, 11, 4, 2, 6, "#3ecf6e"); // green

      px(ctx, 3, 13, 2, 7, "#b17457"); // purple
      px(ctx, 6, 13, 2, 7, "#f5a623"); // orange
      // Leaning books
      px(ctx, 9, 14, 2, 6, "#4a90e2");
      px(ctx, 12, 15, 2, 5, "#ffffff");
    },
  },
  "beanbag": {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      const cx = Math.floor(W / 2);
      const cy = Math.floor(H / 2) + 2;
      // Burnished terracotta lounge cushion
      ctx.fillStyle = "#b17457";
      ctx.beginPath();
      ctx.arc(cx, cy, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#79533f";
      ctx.stroke();

      // Top light sheen
      ctx.fillStyle = "#d19b72";
      ctx.beginPath();
      ctx.arc(cx - 3, cy - 3, 4, 0, Math.PI * 2);
      ctx.fill();

      // Creases
      px(ctx, cx - 6, cy + 3, 3, 1, "#79533f");
      px(ctx, cx + 4, cy + 2, 2, 1, "#79533f");
    },
  },
  "whiteboard": {
    w: 2,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // Aluminum board frame
      outlineRect(ctx, 2, 2, W - 4, H - 6, "#f5f5f5", "#94a0b2");
      // Marker writing diagrams (nodes, flow arrows)
      px(ctx, 8, 6, 6, 4, "#2a2e36"); // main box sketch
      px(ctx, 10, 7, 2, 2, "#4a90e2");
      px(ctx, 18, 6, 2, 2, "#df5b5b"); // red node
      px(ctx, 22, 10, 8, 4, "#2a2e36"); // second box
      // Connector line
      px(ctx, 15, 8, 6, 1, "#2a2e36");
      px(ctx, 20, 8, 1, 3, "#2a2e36");

      // Tray at bottom
      px(ctx, 4, H - 4, W - 8, 1, "#4a4f59");
    },
  },
  "desk-lamp": {
    w: 1,
    h: 1,
    flicker: true,
    draw(ctx, W, H, glow) {
      transparent(ctx, W, H);
      const cx = Math.floor(W / 2);

      // Warm yellow lamp shade
      outlineRect(ctx, cx - 6, 2, 12, 6, "#ffd54f", "#8f6a40");
      px(ctx, cx - 1, 8, 2, 18, "#7c848e"); // brass stand
      outlineRect(ctx, cx - 5, H - 6, 10, 3, "#4a4f59"); // heavy iron base

      // Yellow light beam cone under the lamp shade (alpha blended)
      if (glow) {
        ctx.fillStyle = "rgba(255, 235, 59, 0.16)";
        ctx.beginPath();
        ctx.moveTo(cx - 3, 8);
        ctx.lineTo(cx - 14, H);
        ctx.lineTo(cx + 14, H);
        ctx.closePath();
        ctx.fill();
      }
    },
  },
  "arcade-cabinet": {
    w: 1,
    h: 1,
    flicker: true,
    draw(ctx, W, H, glow) {
      transparent(ctx, W, H);
      outlineRect(ctx, 3, 0, W - 6, H - 2, "#4a2c8a", "#211042");
      outlineRect(ctx, 6, 4, W - 12, 13, "#1a1c23", "#211042");
      px(ctx, 8, 6, 16, 9, glow ? "#122a18" : "#0a180e");
      px(ctx, 15, 8, 2, 2, "#3ecf6e");
      px(ctx, 12, 12, 1, 1, "#e5544b");
      px(ctx, 19, 11, 1, 1, "#e5544b");

      outlineRect(ctx, 4, 17, W - 8, 5, "#2a2e36");
      px(ctx, 8, 19, 2, 2, "#ff3b30");
      px(ctx, 22, 19, 2, 2, "#4a90e2");

      px(ctx, 5, 1, W - 10, 2, glow ? "#ffeb60" : "#a8992c");

      px(ctx, 10, H - 6, 4, 3, "#1a1c23");
      px(ctx, 18, H - 6, 4, 3, "#1a1c23");
    },
  },
  "window-weave-table": {
    w: WINDOW_WEAVE_TABLE.w,
    h: WINDOW_WEAVE_TABLE.h,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      // A low, two-sided workbench with a brass frame around nine panes.
      for (const x of [6, W - 10]) {
        outlineRect(ctx, x, 20, 4, H - 21, "#935636", "#352638");
        px(ctx, x - 1, H - 4, 6, 2, "#483039");
      }
      outlineRect(ctx, 2, 4, W - 4, 22, "#a16639", "#352638");
      px(ctx, 3, 5, W - 6, 2, "#e6ae60");
      px(ctx, 3, 23, W - 6, 2, "#613535");
      outlineRect(ctx, 17, 1, 30, 23, "#ecc576", "#302637");
      px(ctx, 19, 2, 26, 21, "#423349");
      WEAVE_PANES.forEach(({ color }, i) => {
        const x = 20 + (i % 3) * 8, y = 3 + Math.floor(i / 3) * 7;
        px(ctx, x, y, 7, 6, color);
        px(ctx, x + 1, y + 1, 2, 1, "#fff8dd");
        px(ctx, x + 4, y + 3, 2, 2, "#493b4b");
      });
      for (const x of [8, W - 13]) {
        outlineRect(ctx, x, 10, 5, 8, "#efc472", "#513241");
        px(ctx, x + 1, 12, 3, 1, "#fff8dd");
      }
    },
  },
  "chess-table": {
    w: 1,
    h: 1,
    draw(ctx, W, H) {
      transparent(ctx, W, H);
      outlineRect(ctx, 4, 8, W - 8, H - 16, "#8a5a34", "#4a2f1a");
      px(ctx, 5, 9, W - 10, H - 18, "#9c6b3f");
      for (let y = 10; y < 22; y += 3) {
        for (let x = 7; x < 25; x += 3) {
          const isDark = ((x - 7) / 3 + (y - 10) / 3) % 2 === 0;
          px(ctx, x, y, 3, 3, isDark ? "#4a2f1a" : "#d8cba6");
        }
      }
      px(ctx, 6, H - 8, 2, 8, "#4a2f1a");
      px(ctx, W - 8, H - 8, 2, 8, "#4a2f1a");

      outlineRect(ctx, 0, 10, 3, 10, "#5c3d22");
      px(ctx, 2, 16, 2, 4, "#5c3d22");
      outlineRect(ctx, W - 3, 10, 3, 10, "#5c3d22");
      px(ctx, W - 4, 16, 2, 4, "#5c3d22");
    },
  },
  // The inter-floor portal marker. Rendered as an elevator door set INTO the
  // wall/floor. It is a NON-SOLID walkable tile (a Portal in the shared model);
  // the player steps onto it and the SERVER performs the floor change — the game
  // never decides floor logic, it only draws the door + shows an interact hint.
  // The lit "call" arrow flickers via the alt frame so it reads as active.
  elevator: {
    w: 1,
    h: 1,
    flicker: true,
    draw(ctx, W, H, glow) {
      transparent(ctx, W, H);
      // Brushed-steel surround (the door frame in the wall).
      outlineRect(ctx, 2, 0, W - 4, H - 1, "#8b95a3", "#3a4150");
      px(ctx, 3, 1, W - 6, 1, "#aab4c2"); // top sheen on the frame
      px(ctx, 3, H - 3, W - 6, 1, "#5b6675"); // bottom shade
      // The two sliding doors with a centre seam.
      const dx = 5;
      const dw = W - 10;
      outlineRect(ctx, dx, 3, dw, H - 7, "#b9c2cf", "#525c6b");
      const mid = Math.floor(W / 2);
      px(ctx, mid, 4, 1, H - 9, "#525c6b"); // centre seam
      // Vertical brushed-metal striations on each door leaf.
      for (let x = dx + 2; x < mid - 1; x += 2) px(ctx, x, 4, 1, H - 9, "#c8d1dd");
      for (let x = mid + 2; x < dx + dw - 1; x += 2) px(ctx, x, 4, 1, H - 9, "#c8d1dd");
      // Call panel + up arrow indicator beside the door (lights via glow frame).
      const panelX = dx + dw + 0;
      px(ctx, Math.min(panelX, W - 4), 6, 2, 6, "#2a2e36"); // panel housing
      // Up arrow (a small triangle) — bright amber when "called", dim otherwise.
      ctx.fillStyle = glow ? "#ffd24a" : "#7a6a2c";
      ctx.beginPath();
      ctx.moveTo(mid, 7);
      ctx.lineTo(mid - 3, 11);
      ctx.lineTo(mid + 3, 11);
      ctx.closePath();
      ctx.fill();
      // Floor-level threshold strip so it reads as a doorway on the ground.
      px(ctx, dx, H - 4, dw, 1, "#6b7585");
    },
  },
};

// Only these kinds have a drawer that fits every authored aspect ratio. For
// everything else the presentation layer places native art on a fitted base.
const fitted = new Set<FurnitureKind>([
  "table", "sofa", "rug", "door-mat", "counter", "coffee-machine", "bookshelf", "whiteboard",
]);
export const MAX_FRAME_SIDE = 512;

export function canPaintVariant(kind: FurnitureKind, w: number, h: number): boolean {
  return fitted.has(kind) && Number.isInteger(w) && Number.isInteger(h) &&
    w > 0 && h > 0 && Math.max(w, h) * TILE <= MAX_FRAME_SIDE;
}

type Pen = CanvasRenderingContext2D;

function table(c: Pen, w: number, h: number) {
  // Inset top, a two-pixel apron and two feet. A one-tile coffee table
  // only has room for the mug. Wider conference tables get paper and cable ports.
  for (const x of [6, w - 10]) {
    px(c, x, h - 9, 4, 7, "#412c20");
    px(c, x + 1, h - 7, 2, 4, "#735038");
  }
  outlineRect(c, 2, 5, w - 4, h - 11, "#684c39");
  px(c, 3, 6, w - 6, h - 15, "#a57149");
  px(c, 4, 6, w - 8, 2, "#bf885c");
  px(c, 5, 9, w - 10, h - 20, "#855a3a");
  for (let x = 32; x < w - 16; x += 32) {
    px(c, x, 9, 1, h - 20, "#805535");
    if (h > TILE && x % 64 === 0) outlineRect(c, x - 4, h / 2 - 4, 8, 4, "#6d5344");
  }
  if (w >= 2 * TILE) {
    px(c, 10, 12, 9, 7, "#553725");
    px(c, 10, 11, 9, 7, "#efe6d7");
    px(c, 11, 12, 6, 1, "#7ca7bc");
    px(c, 11, 14, 4, 1, "#b7afa2");
  }
  const x = w - 17;
  outlineRect(c, x, 12, 6, 6, "#e7eef2");
  px(c, x + 1, 13, 4, 3, "#8c573c");
  px(c, x + 6, 13, 2, 3, "#dddeda");
}

/** A flat woven rug, including a long narrow landing runner. Only darken
 * edges; the middle stays quiet under avatars, seats and coffee tables. */
function wovenRug(c: Pen, w: number, h: number) {
  const runner = Math.max(w, h) >= 1.5 * Math.min(w, h);
  if (!runner || h >= w) return weaveRug(c, w, h, runner);

  // Turn the portrait runner clockwise so its fringe stays at both short ends.
  c.save();
  try {
    c.translate(w, 0);
    c.rotate(Math.PI / 2);
    weaveRug(c, h, w, runner);
  } finally {
    c.restore();
  }
}

function weaveRug(c: Pen, w: number, h: number, runner: boolean) {
  const field = runner ? "#ac7958" : "#7c917b";
  const hem = runner ? "#795d49" : "#566f5c";
  px(c, 3, 3, w - 6, h - 6, hem);
  px(c, 5, 5, w - 10, h - 10, field);
  for (const y of [7, h - 10]) {
    px(c, 6, y, w - 12, 2, "#c0ac86");
    for (let x = 8; x < w - 8; x += 7) px(c, x, y + 2, 2, 1, hem);
  }
  for (let x = 6; x < w - 5; x += 5) {
    px(c, x, 1, 2, 2, "#b9a88b"); px(c, x, h - 3, 2, 2, "#b9a88b");
  }
  for (let y = 13; y < h - 13; y += 9) {
    const offset = (y % 2) * 5;
    for (let x = 10 + offset; x < w - 8; x += 15) px(c, x, y, 3, 1, runner ? "#b58662" : "#889980");
  }
}

function counter(c: Pen, w: number, h: number) {
  outlineRect(c, 0, 5, w, h - 7, "#6b4a30");
  const top = h - 24;
  px(c, 0, 3, w, top - 3, "#735640");
  px(c, 1, 4, w - 2, top - 5, "#d2cab8");
  for (let x = 8; x < w - 7; x += 20) {
    for (let y = 10 + (x % 3) * 4; y < top - 3; y += 22) {
      px(c, x, y, 2, 1, "#ada592");
      px(c, x + 3, y + 1, 3, 1, "#eee7d9");
    }
  }
  px(c, 0, 4, w, 1, "#ece6d4");
  px(c, 0, top - 1, w, 1, "#8a6342");
  for (let x = 0; x < w; x += 16) {
    px(c, x + 2, top + 2, 12, 16, "#795238");
    px(c, x + 11, top + 4, 2, 1, "#d9b07c");
    px(c, x + 15, top, 1, 20, "#4d3420");
  }
  for (const x of w > TILE ? [10, w - 19] : [w / 2 - 3]) {
    const gold = x > w / 2;
    outlineRect(c, x, 1, 5, 4, gold ? "#e0c14c" : "#e7eef2");
    px(c, x + 4, 2, 2, 2, gold ? "#c9aa3c" : "#cfd8de");
  }
}

function espresso(c: Pen, w: number, h: number, glow: boolean) {
  // Stainless case, a continuous drip tray and one brewing head per tile.
  outlineRect(c, 3, 1, w - 6, h - 3, "#505967");
  px(c, 4, 2, w - 8, 1, "#939dad");
  px(c, 6, 4, w - 12, 8, "#202735");
  px(c, 6, 14, w - 12, h - 20, "#222936");
  px(c, 7, h - 6, w - 14, 2, "#a6acb3");
  for (let x = 16; x < w; x += TILE) {
    px(c, x - 7, 7, 3, 2, glow ? "#ff796d" : "#c65043");
    px(c, x - 2, 7, 3, 2, "#58d795");
    outlineRect(c, x + 3, 5, 6, 6, "#e2e4d9");
    px(c, x + 5, 6, 1, 2, "#36404a");
    px(c, x - 5, 12, 10, 4, "#aab1b8");
    px(c, x - 3, 16, 6, 2, "#929ca9");
    px(c, x + 4, 14, 6, 2, "#667083");
    for (let y = 19; y < h - 16; y += 9) px(c, x - 2, y, 1, 4, "#915b38");
    outlineRect(c, x - 5, h - 13, 10, 7, "#ede8dc");
    px(c, x - 3, h - 12, 6, 1, "#905935");
    px(c, x + 5, h - 12, 2, 4, "#dfdbcf");
  }
}

function shelves(c: Pen, w: number, h: number) {
  const covers = ["#db6460", "#5595d9", "#ffcf70", "#50be96", "#976cc0", "#edddc4"];
  outlineRect(c, 1, 0, w - 2, h - 2, "#482e21", "#362214");
  for (let x = 2; x < w - 2; x += TILE) {
    const span = Math.min(TILE - 2, w - x - 2);
    for (let y = 2; y < h - 10; y += 10) {
      let book = 0;
      for (let sx = x + 1; sx < x + span - 3; sx += 3) {
        const index = x + y + book++;
        const height = 5 + index % 4;
        px(c, sx, y + 8 - height, 2, height, covers[index % covers.length]);
        if (index % 3 === 0) px(c, sx, y + 3, 2, 1, "#eadabf");
      }
      px(c, x, y + 8, span, 1, "#9c6d49");
      px(c, x, y + 9, span, 1, "#362214");
    }
    px(c, x + span - 1, 1, 1, h - 4, "#896042");
  }
}

function board(c: Pen, w: number, h: number) {
  outlineRect(c, 2, 2, w - 4, h - 6, "#f4f6f5", "#8293a8");
  px(c, 4, h - 4, w - 8, 1, "#4a4f59");
  for (let x = 7; x < w - 20; x += 40) {
    px(c, x, 7, 12, 2, "#62788d");
    px(c, x, 12, 5, 4, "#e2a745");
    px(c, x + 7, 12, 5, 4, "#5ca3df");
    px(c, x + 14, 12, 5, 4, "#63aa87");
    if (x + 28 < w - 4) {
      px(c, x + 21, 8, 1, 11, "#c8d4df");
      px(c, x + 24, 9, 4, 1, "#607489");
      px(c, x + 24, 12, 3, 1, "#e17e6f");
    }
  }
  for (let y = 24; y < h - 16; y += 24) {
    for (let x = 8; x < w - 14; x += 32) {
      px(c, x, y, 12, 1, "#93a7b8");
      px(c, x, y + 3, 7, 1, "#b0bfca");
      px(c, x + 8, y + 8, 6, 5, "#ffd57f");
      px(c, x + 9, y + 10, 3, 1, "#bd895e");
    }
  }
  px(c, w - 16, h - 6, 6, 2, "#317dc4");
}

/** The grid and seat marks replace the inset only. The generic table is
 * also the catalog swatch and the fallback for unsupported placements. */
export function paintFurnitureFrame(
  ctx: Pen, frame: Pick<FurnitureFrame, "kind" | "w" | "h" | "ticTacToe">, glow = false,
) {
  paintFurniture(ctx, frame.kind, frame.w, frame.h, glow);
  if (!frame.ticTacToe) return;
  px(ctx, 7, 10, 18, 12, "#9c6b3f");
  px(ctx, 10, 10, 11, 11, "#e5d6b2");
  for (const axis of [13, 17]) {
    px(ctx, axis, 10, 1, 11, "#77583a");
    px(ctx, 10, axis, 11, 1, "#77583a");
  }
  for (const [x, y] of [
    [6, 14], [8, 14], [7, 15], [6, 16], [8, 16],
    [23, 14], [24, 14], [25, 14], [23, 15], [25, 15], [23, 16], [24, 16], [25, 16],
  ]) px(ctx, x, y, 1, 1, "#4a2f1a");
}

/** Draw a checked frame into its own canvas. Rotating an integer-pixel drawing
 * preserves upholstery detail and leaves the authored coordinates untouched. */
export function paintFurniture(c: Pen, kind: FurnitureKind, w: number, h: number, glow = false) {
  const spec = FURNITURE_SPECS[kind];
  const W = w * TILE, H = h * TILE;
  if (w === spec.w && h === spec.h) return spec.draw(c, W, H, glow);
  if (!canPaintVariant(kind, w, h)) throw new RangeError("Unsupported furniture frame");
  c.clearRect(0, 0, W, H);
  switch (kind) {
    case "counter": return counter(c, W, H);
    case "coffee-machine": return espresso(c, W, H, glow);
    case "bookshelf": return shelves(c, W, H);
    case "whiteboard": return board(c, W, H);
    case "table": return table(c, W, H);
    case "sofa":
      if (w < h) {
        c.save();
        c.translate(W, 0);
        c.rotate(Math.PI / 2);
        spec.draw(c, H, W, glow);
        c.restore();
        return;
      }
      break;
    case "rug": return wovenRug(c, W, H);
  }
  // These drawers scale panel spans, repeated slats or safe ellipse radii.
  spec.draw(c, W, H, glow);
}
