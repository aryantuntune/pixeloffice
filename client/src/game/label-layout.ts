/** One projection, in actual viewport pixels. Neither session data nor a
 * renderer is needed to plan the occupied space. */
export interface Size { w: number; h: number }
export interface Box extends Size { x: number; y: number }
interface Anchor { below: boolean; side: number; rise: number; lateral?: boolean }

export interface LabelInput {
  key: string;
  body: Box;
  name: Size;
  short(): Size | undefined;
  speech?: Size;
  reaction?: Size;
  self: boolean;
  located: boolean;
  previous?: Anchor;
}

export interface Placement {
  anchor: Anchor;
  name: Box;
  stem?: Box;
  join?: Box;
  short: boolean;
  marker: boolean;
  speech?: Box;
  reaction?: Box;
}

const GAP = 3, CELL = 64;
const within = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const center = (b: Box) => Math.round(b.x + b.w / 2);
const right = (b: Box) => b.x + b.w;
const bottom = (b: Box) => b.y + b.h;
const overlaps = (a: Box, b: Box, pad: number) =>
  a.x < right(b) + pad && right(a) > b.x - pad && a.y < bottom(b) + pad && bottom(a) > b.y - pad;

/** Index silhouettes, stems and plates by local cells. Test actual rectangles
 * inside each cell, so two columns of desks can still use the gap between. */
class Occupancy {
  private cells = new Map<number, Box[]>();
  private columns: number;

  constructor(private view: Size) {
    this.columns = Math.ceil(view.w / CELL) + 2;
  }

  private visit(b: Box, add: boolean, ownColumn?: number, pad = add ? 0 : GAP): boolean {
    const lastRow = Math.floor((bottom(b) + pad) / CELL);
    const lastCol = Math.floor((right(b) + pad) / CELL);
    for (let row = Math.floor((b.y - pad) / CELL); row <= lastRow; row++) {
      for (let col = Math.floor((b.x - pad) / CELL); col <= lastCol; col++) {
        const key = row * this.columns + col;
        const cell = this.cells.get(key);
        if (add) {
          if (cell) cell.push(b);
          else this.cells.set(key, [b]);
        } else if (cell) {
          for (const r of cell) {
            if (ownColumn === r.x) continue;
            if (overlaps(b, r, pad)) return true;
          }
        }
      }
    }
    return false;
  }

  add(b: Box) { this.visit(b, true); }

  clear(b: Box, ownColumn?: number, gap = GAP) {
    return b.x >= GAP && b.y >= GAP && right(b) <= this.view.w - GAP &&
      bottom(b) <= this.view.h - GAP && !this.visit(b, false, ownColumn, gap);
  }
}

const priority = (a: LabelInput) => a.self ? 0 : a.located ? 1 : a.speech ? 2 : 3;
const marker = { w: 9, h: 7 };
const above: Anchor[] = [];
const below: Anchor[] = [];
// A 4px stem fits a 22px plate, its two 3px clearances and a 32px
// avatar in a two-tile row at 1×. Keep the longer pointer when possible.
for (const rise of [0, -2, 30, 60]) {
  for (const side of [0, -1, 1]) {
    above.push({ below: false, side, rise });
    below.push({ below: true, side, rise });
  }
}
const anchors = [...above, ...below];
// The Reception elevator has a sign just over the rider and a walk-in
// prompt underfoot. In that gap point to a shoulder and fan speech out.
for (const rise of [8, 24, 40]) {
  for (const side of [-1, 1]) {
    anchors.push({ below: false, side, rise, lateral: true }, { below: true, side, rise, lateral: true });
  }
}

/** Use a straight, owner-aligned stem. A vertical stem always points at
 * its owner's x coordinate. Only use a lateral stem if neither row fits. */
function place(
  a: LabelInput, size: Size, speech: Size | undefined, width: number,
  space: Occupancy, heads: Occupancy,
): Placement | undefined {
  const x = within(center(a.body), GAP + 3, width - GAP - 3);
  if (Math.max(size.w, speech?.w ?? 0) > width - GAP * 2) return;
  function attempt(anchor: Anchor): Placement | undefined {
    const { below, side, rise, lateral } = anchor;
    const aligned = (w: number, at: number) => Math.round(within(
      at - w / 2 + side * Math.max(0, w / 2 - 12), GAP, width - GAP - w,
    ));
    let stem: Box, name: Box, tail = x;
    if (lateral) {
      if (size === marker) return;
      const y = a.body.y + GAP;
      stem = { x: side > 0 ? right(a.body) + GAP : a.body.x - GAP - rise,
        y: y + Math.floor(size.h / 2) - 3, w: rise, h: 6 };
      if (!space.clear(stem)) return;
      name = { x: side > 0 ? right(stem) : stem.x - size.w, y, w: size.w, h: size.h };
      if (!space.clear(name)) return;
      tail = side > 0 ? right(name) - 7 : name.x + 7;
    } else {
      const edge = below ? bottom(a.body) : a.body.y;
      stem = { x: x - 3, y: below ? edge + GAP : edge - rise - 9, w: 6, h: rise + 6 };
      if (!space.clear(stem)) return;
      name = { x: aligned(size.w, x), y: below ? bottom(stem) : stem.y - size.h, w: size.w, h: size.h };
      if (x < name.x + 3 || x > right(name) - 3 || !space.clear(name)) return;
      // Leave the first row available to adjacent heads.
      if (!below && rise <= 0 && size !== marker && !heads.clear(name, center(a.body))) return;
    }
    let bubble: Box | undefined, join: Box | undefined;
    if (speech) {
      bubble = { x: aligned(speech.w, tail), y: below ? bottom(name) + 5 : name.y - 5 - speech.h,
        w: speech.w, h: speech.h };
      if (!space.clear(bubble)) return;
      join = { x: tail - 3, y: below ? bottom(name) : bottom(bubble), w: 6, h: 5 };
      if (!space.clear(join)) return;
      space.add(join);
    }
    space.add(name);
    space.add(stem);
    if (bubble) space.add(bubble);
    return { anchor, name, stem, join, speech: bubble, short: size !== a.name, marker: size === marker };
  }
  if (a.previous && (a.previous.below || a.previous.side || a.previous.rise)) {
    // Return to the natural anchor only once there's breathing room on
    // both sides. A one-pixel camera nudge must not toggle the alignment.
    const w = Math.max(size.w, speech?.w ?? 0) + 18;
    const h = size.h + (speech ? speech.h + 5 : 0);
    const normal = { x: x - w / 2, y: a.body.y - h - 15, w, h: h + 6 };
    if (space.clear(normal) && heads.clear(normal, center(a.body))) {
      const natural = attempt(above[0]);
      if (natural) return natural;
    }
    const last = attempt(a.previous);
    if (last) return last;
  }
  for (const anchor of anchors) {
    const result = attempt(anchor);
    if (result) return result;
  }
}

/** In a solid block of avatars there may be less than a line of clearance
 * between rows. Fit a narrow tick beside the shoulder instead of covering
 * a face. A taller amber/mint tick distinguishes self and Locate. */
const tickSizes = [[4, GAP], [3, GAP], [3, 2]] as const;
function shoulder(a: LabelInput, space: Occupancy, accept?: (box: Box, gap: number) => boolean): Box | undefined {
  const h = a.self || a.located ? 12 : 6;
  // At 1.1× there are nine pixels between adjacent shoulders. During a
  // zoom tween that can drop to eight. Keep at least one coloured pixel
  // inside the outline, and only tighten the margin as a last resort.
  for (const [w, gap] of tickSizes) {
    for (const x of [right(a.body) + gap, a.body.x - gap - w]) {
      const name = { x, y: a.body.y + 6, w, h };
      if (space.clear(name, undefined, gap) && (!accept || accept(name, gap))) return name;
    }
  }
}

function pin(a: LabelInput, space: Occupancy, locate?: LabelInput): Placement | undefined {
  // Only Self looks ahead, at most six shoulder choices per person. Leave
  // Locate one legal option if possible, otherwise keep Self's first choice.
  const leavesRoom = locate && ((self: Box) =>
    !!shoulder(locate, space, (other, gap) => !overlaps(self, other, gap)));
  const name = shoulder(a, space, leavesRoom) ?? (locate && shoulder(a, space));
  if (!name) return;
  space.add(name);
  return { name, anchor: above[0], marker: true, short: true };
}

/** Stable order is independent of arrival order. The optional short plate
 * is measured lazily and cached by the owner. Reactions get remaining space. */
export function layoutLabels<T extends LabelInput>(view: Size, visible: T[], signs: Box[] = []): Map<T, Placement> {
  const space = new Occupancy(view), heads = new Occupancy(view);
  const result = new Map<T, Placement>();
  for (const sign of signs) space.add(sign);
  for (const { body } of visible) {
    space.add(body);
    // The first-row check ignores the owner’s own column.
    heads.add({ x: center(body), y: body.y - 17, w: 1, h: 2 });
  }
  visible.sort((a, b) => priority(a) - priority(b) || a.body.y - b.body.y ||
    a.body.x - b.body.x || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const a of visible) {
    const fit = (size: Size, speech?: Size) => place(a, size, speech, view.w, space, heads);
    let p = fit(a.name, a.speech);
    if (!p) {
      const short = a.short();
      if (short) p = fit(short, a.speech);
      if (!p && a.speech) p = fit(a.name) ?? (short && fit(short));
      if (!p) p = fit(marker) ?? pin(a, space, a.self && visible[1]?.located ? visible[1] : undefined);
    }
    if (p) result.set(a, p);
  }
  for (const [a, p] of result) {
    if (!a.reaction) continue;
    const { w, h } = a.reaction;
    const tag = p.name;
    const edge = p.speech ?? tag;
    const y = Math.round(tag.y + (tag.h - h) / 2);
    const ends = [
      { x: Math.max(right(tag), right(edge)) + GAP, y },
      { x: Math.min(tag.x, edge.x) - GAP - w, y },
      { x: center(edge) - Math.round(w / 2), y: p.anchor.below ? bottom(edge) + GAP : edge.y - GAP - h },
    ];
    for (const position of ends) {
      const r = { ...position, w, h };
      if (!space.clear(r)) continue;
      p.reaction = r;
      space.add(r);
      break;
    }
  }
  return result;
}
