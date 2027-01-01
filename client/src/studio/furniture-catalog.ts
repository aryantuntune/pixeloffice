import { isCoveringKind } from "./floor-covering";
import {
  FURNITURE_KINDS, LAYOUT_LIMITS, STARTER_TABLES, TILE, type Department, type Furniture, type FurnitureKind,
} from "@pixeloffice/shared";
import { GAME_NAMES } from "../station-actions";
import { canPaintVariant, FURNITURE_SPECS, MAX_FRAME_SIDE } from "../game/furniture-art";

export type LooseKind = Exclude<FurnitureKind, "elevator" | "desk" | `desk-${Lowercase<Department>}`>;
export const COLLECTIONS = {
  seating: "Seating", work: "Work & storage", social: "Café", decor: "Plants & décor",
  collaboration: "Collaboration", games: "Games",
};
type Collection = keyof typeof COLLECTIONS;
interface Entry {
  name: string;
  group: Collection;
  hint?: string;
  search?: string;
  walkable?: boolean;
  turn?: boolean;
}

const CATALOG: Record<LooseKind, Entry> = {
  chair: { name: "Chair", group: "seating", walkable: true },
  "chair-engineering": { name: "Engineering chair", group: "seating", walkable: true },
  "chair-product": { name: "Product chair", group: "seating", walkable: true },
  "chair-design": { name: "Design chair", group: "seating", walkable: true },
  "chair-hr": { name: "HR chair", group: "seating", walkable: true },
  beanbag: { name: "Beanbag", group: "seating", walkable: true, search: "bean bag" },
  sofa: { name: "Sofa", group: "seating", turn: true, search: "couch lounge" },
  table: { name: "Table", group: "work", turn: true, search: "meeting conference" },
  "reception-desk": { name: "Reception desk", group: "work", search: "front lobby" },
  bookshelf: { name: "Bookshelf", group: "work", search: "library shelves" },
  "desk-lamp": { name: "Desk lamp", group: "work", search: "light" },
  counter: { name: "Counter", group: "social", turn: true, search: "bar kitchen" },
  "coffee-machine": { name: "Coffee machine", group: "social", search: "espresso",
    hint: "Place it on a counter or a clear tile." },
  "vending-machine": { name: "Vending machine", group: "social", search: "snacks" },
  "water-cooler": { name: "Water cooler", group: "social", search: "drinks" },
  plant: { name: "Plant", group: "decor", search: "greenery pot" },
  rug: { name: "Rug", group: "decor", walkable: true, turn: true, search: "carpet" },
  "door-mat": { name: "Door mat", group: "decor", walkable: true, turn: true, search: "welcome" },
  whiteboard: { name: "Whiteboard", group: "collaboration", search: "white board team",
    hint: "Place the top left in a team area to use that team’s board." },
  "pool-table": { name: "Pool table", group: "games", search: "billiards" },
  "ping-pong-table": { name: "Ping-pong table", group: "games", search: "table tennis" },
  "chess-table": { name: "Board-game table", group: "games", search: "chess table tic tac toe noughts and crosses" },
  "arcade-cabinet": { name: "Arcade cabinet", group: "games", search: "connect four" },
  "window-weave-table": { name: "Window Weave", group: "games", search: "stained glass cooperative puzzle table",
    hint: "Two people rebuild a stained-glass window. Leave a clear approach on the floor." },
};

export function isLooseKind(kind: FurnitureKind): kind is LooseKind {
  return Object.hasOwn(CATALOG, kind);
}

export const MAX_SIZE = MAX_FRAME_SIDE / TILE;
export const CATALOG_ITEMS = FURNITURE_KINDS.filter(isLooseKind).map(kind => {
  const { w, h } = FURNITURE_SPECS[kind];
  const entry = CATALOG[kind];
  const resizable = canPaintVariant(kind, w, h);
  const game = STARTER_TABLES.find(table => table.kind === kind);
  const hint = entry.hint ?? (game ?
    GAME_NAMES[game.type] + " uses " + game.w + " × " + game.h + " tiles. Leave a clear approach. Other sizes are decorative." :
    entry.group === "seating" && entry.walkable ? "Loose seating does not create a workstation or meeting spot." :
    entry.group === "decor" && entry.walkable ? "Sits underneath furniture and walls." : "");
  return { ...entry, kind, w, h, hint, solid: !entry.walkable, resizable, turns: resizable && !!entry.turn };
}).sort((a, b) => Object.keys(COLLECTIONS).indexOf(a.group) - Object.keys(COLLECTIONS).indexOf(b.group));

export function entryFor(kind: FurnitureKind) {
  const item = CATALOG_ITEMS.find(item => item.kind === kind);
  if (!item) throw new Error("Use the desk or floor link tools for this item.");
  return item;
}

const normalize = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[-_]/g, " ").toLowerCase();
export function searchFurniture(group: string, query: string) {
  const words = normalize(query).trim().split(/\s+/);
  return CATALOG_ITEMS.filter(entry => {
    if (group && entry.group !== group) return false;
    const text = normalize([entry.name, COLLECTIONS[entry.group], entry.search ?? ""].join(" "));
    return words.every(word => text.includes(word));
  });
}

export interface FurnitureOptions extends Pick<Furniture, "w" | "h" | "solid"> {
  kind: LooseKind;
  axis: "across" | "down";
  gap: number;
  count: number;
}

export function furnitureDefaults(kind: FurnitureKind, source?: Furniture): FurnitureOptions {
  const entry = entryFor(kind);
  const { w, h, solid } = source ?? entry;
  return { kind: entry.kind, w, h, solid, axis: "across", gap: 0, count: 1 };
}

export function furnitureSize({ kind, w, h, solid, axis, count, gap }: FurnitureOptions, preserveImportedSolid = false) {
  const entry = entryFor(kind);
  if ((entry.w !== w || entry.h !== h) && !canPaintVariant(kind, w, h)) {
    throw new Error(entry.resizable ? `Use whole dimensions from 1 to ${MAX_SIZE} tiles.` :
      "This piece has a fixed footprint.");
  }
  // Only an explicit edit of an existing malformed covering may preserve
  // its solid flag. New catalog rows still require canonical collision.
  const repair = preserveImportedSolid && isCoveringKind(kind) && solid === true;
  if (typeof solid !== "boolean" || (kind !== "beanbag" && solid !== entry.solid && !repair)) {
    throw new Error("Check how this item affects movement.");
  }
  if (!Number.isInteger(count) || count < 1 || count > LAYOUT_LIMITS.side ||
      !Number.isInteger(gap) || gap < 0 || gap > LAYOUT_LIMITS.side || !["across", "down"].includes(axis)) {
    throw new Error("Use whole numbers for quantity and spacing.");
  }
  const dx = axis === "across" ? w + gap : 0, dy = axis === "down" ? h + gap : 0;
  return { dx, dy, width: w + (count - 1) * dx, height: h + (count - 1) * dy };
}

export function turnFurniture(options: FurnitureOptions, preserveImportedSolid = false): FurnitureOptions {
  const { kind, w, h } = options;
  if (!entryFor(kind).turns) throw new Error("This item has no turned artwork.");
  const next = { ...options, w: h, h: w };
  furnitureSize(next, preserveImportedSolid);
  return next;
}
