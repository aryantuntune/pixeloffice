import {
  entryFloor, floorById, FloorNavigation, type BuildingJSON, type Floor, type TilePos,
} from "@pixeloffice/shared";
import type { Box } from "./items";
import { StudioDocument } from "./document";

export interface FieldChange { label: string; live: string; draft: string }
interface Placement { key: string; text: string; boxes: Box[] }
interface OrderChange {
  live: Placement;
  draft: Placement;
  livePosition: number;
  draftPosition: number;
}
export interface LayerChange {
  label: string;
  removed: Placement[];
  added: Placement[];
  reordered: boolean;
  orderChanges?: OrderChange[];
  /** Unequal counts of identical records prevent exact occurrence matching.
   * `changed`: some retained values provably reordered; `possible`: unknown. */
  orderAmbiguity?: "changed" | "possible";
}
export interface FloorChange {
  id: string;
  live?: Floor;
  draft?: Floor;
  state: "Added" | "Removed" | "Changed";
  fields: FieldChange[];
  layers: LayerChange[];
}
export interface PlanComparison {
  fields: FieldChange[];
  floors: FloorChange[];
}

const tile = ({ x, y }: TilePos) => "(" + x + ", " + y + ")";
const size = (w: number, h: number) => w + " × " + h;
const cell = (p: TilePos): Box => ({ x: p.x, y: p.y, w: 1, h: 1 });
const placement = (identity: unknown[], text: string, ...boxes: Box[]): Placement =>
  ({ key: JSON.stringify(identity), text, boxes });

function field(changes: FieldChange[], label: string, live: string, draft: string) {
  if (live !== draft) changes.push({ label, live, draft });
}

interface Pair { live: number; draft: number }

/** Both endpoints of every inversion, in draft order. A prefix maximum and
 * suffix minimum identify them in linear work, even for a full reversal. */
function inversions(pairs: Pair[], liveLength: number): Pair[] {
  const changed = new Uint8Array(pairs.length);
  let max = -1;
  for (const [i, pair] of pairs.entries()) {
    if (pair.live < max) changed[i] = 1;
    max = Math.max(max, pair.live);
  }
  let min = liveLength;
  for (let i = pairs.length - 1; i >= 0; i--) {
    if (pairs[i].live > min) changed[i] = 1;
    min = Math.min(min, pairs[i].live);
  }
  return pairs.filter((_, i) => changed[i]);
}

function subsequence(need: Placement[], source: Placement[]): boolean {
  let index = 0;
  for (const item of source) if (item.key === need[index]?.key) index++;
  return index === need.length;
}

/** Match values and multiplicity; identical repeated placements have no
 * stable object identity. Reordering is not implied by pure insertion or
 * deletion of an occurrence. Never assign an uncertain duplicate a position. */
function compareLayer(label: string, live: Placement[], draft: Placement[]): LayerChange | undefined {
  const byKey = new Map<string, number[]>();
  for (let i = live.length - 1; i >= 0; i--) {
    const key = live[i].key;
    const matches = byKey.get(key);
    if (matches) matches.push(i);
    else byKey.set(key, [i]);
  }
  const liveCount = new Map(Array.from(byKey, ([key, list]) => [key, list.length]));
  const draftCount = new Map<string, number>();
  const retained = new Set<number>();
  const added: Placement[] = [];
  const pairs: Pair[] = [];
  for (const [draftIndex, item] of draft.entries()) {
    draftCount.set(item.key, (draftCount.get(item.key) ?? 0) + 1);
    const index = byKey.get(item.key)?.pop();
    if (index === undefined) added.push(item);
    else {
      retained.add(index);
      pairs.push({ live: index, draft: draftIndex });
    }
  }
  const removed = live.filter((_, i) => !retained.has(i));
  const stableInversions = inversions(pairs, live.length);
  let definite = stableInversions;
  let orderAmbiguity: LayerChange["orderAmbiguity"];
  if (stableInversions.length) {
    const equalCount = (pair: Pair) => liveCount.get(live[pair.live].key) === draftCount.get(live[pair.live].key);
    if (stableInversions.some(pair => !equalCount(pair))) {
      // A stable first-occurrence pairing can falsely reorder [A,B,A] →
      // [B,A]. Either of these witness subsequences covers the entire
      // multiset intersection. If one matches monotonically, addition and
      // removal explain the snapshots; there is no retained order change.
      const chosenLive = live.filter((_, i) => retained.has(i));
      const chosenDraft = pairs.map(pair => draft[pair.draft]);
      if (subsequence(chosenLive, draft) || subsequence(chosenDraft, live)) definite = [];
      else {
        // Equal multiplicities force the relative order of their occurrences
        // in any monotone matching. Inversions among these records are definite.
        definite = inversions(pairs.filter(equalCount), live.length);
        let extraLive = false, extraDraft = false;
        for (const [key, count] of liveCount) {
          const other = draftCount.get(key);
          if (!other) continue;
          if (count > other) extraLive = true;
          if (count < other) extraDraft = true;
        }
        // If all unequal shared multiplicities are on one side, the other
        // witness already contains every retained value. Its failure proves
        // some reorder, but not which identical occurrence. For mixed excess
        // we do not claim certainty without a full (potentially quadratic)
        // alignment; expose the ambiguity separately and only mark proof.
        orderAmbiguity = extraLive && extraDraft ? "possible" : "changed";
      }
    }
  }
  const orderChanges = definite.map(pair => ({
    live: live[pair.live], draft: draft[pair.draft],
    livePosition: pair.live + 1, draftPosition: pair.draft + 1,
  }));
  const reordered = orderChanges.length > 0 || orderAmbiguity === "changed";
  if (!reordered && !orderAmbiguity && !added.length && !removed.length) return;
  return { label, added, removed, reordered,
    ...(orderChanges.length && { orderChanges }), ...(orderAmbiguity && { orderAmbiguity }) };
}

function placements(plan: BuildingJSON, floor: Floor, routes: Map<Floor, FloorNavigation>) {
  function landingWarning(target: Floor | null, x: number, y: number) {
    if (!target) return "Missing floor";
    let nav = routes.get(target);
    if (!nav) routes.set(target, nav = new FloorNavigation(target));
    return nav.canStand(x, y) ? "" : "Unusable landing";
  }
  const points = (list: TilePos[]) => list.map(p => placement([p.x, p.y], tile(p), cell(p)));
  const links = floor.portals.map(p => {
    const target = floorById(plan, p.toFloorId);
    const landing = { x: p.toX, y: p.toY };
    const status = landingWarning(target, p.toX, p.toY);
    const destination = target ? describe(target) + " [" + target.id + "]" : p.toFloorId;
    const text = (p.kind === "stairs" ? "Stairs " : "Elevator ") + tile(p) + " → " + destination + " " +
      tile(landing) + (p.label ? " · " + p.label : "") + (status ? " · " + status : "");
    return placement([p.x, p.y, p.kind, p.toFloorId, p.toX, p.toY, p.label, status], text, cell(p));
  });
  const rooms = floor.areas.map(a => placement(
    [a.name, a.type, a.department, a.x, a.y, a.w, a.h],
    a.name + " · " + a.type.toLowerCase().replaceAll("_", " ") + (a.department ? " · " + a.department : "") +
    " · " + size(a.w, a.h) + " at " + tile(a), a,
  ));
  const anchors = Object.keys(floor.anchors).sort().flatMap(name => {
    const spots = floor.anchors[name];
    return spots.length ? spots.map((p, i) =>
      placement([name, i, p.x, p.y], name + " · spot " + (i + 1) + " at " + tile(p), cell(p))) :
      [placement([name], name + " · empty spot list")];
  });
  const desks = floor.desks.map(d => {
    const seat = { x: d.seatX, y: d.seatY };
    return placement([d.x, d.y, d.seatX, d.seatY, d.department],
      d.department + " · " + tile(d) + " · seat " + tile(seat), { ...d, w: 2, h: 1 }, cell(seat));
  });
  const furniture = floor.furniture.map(f => placement(
    [f.kind, f.x, f.y, f.w, f.h, f.solid],
    f.kind.replaceAll("-", " ") + " · " + size(f.w, f.h) + " at " + tile(f) +
    (f.solid ? " · blocked" : " · non-blocking"), f,
  ));
  return new Map([
    ["Floor links", links], ["Rooms", rooms], ["Spots", anchors], ["Desks", desks],
    ["Furnishings", furniture], ["Walls", points(floor.walls)],
    ["Extra blocked tiles", points(floor.collisionOnly ?? [])],
  ]);
}

function describe(floor: Floor) {
  return floor.index + " · " + floor.name;
}

function entrance(plan: BuildingJSON) {
  const floor = entryFloor(plan);
  if (!floor) return plan.entryFloorId ? "Missing floor · " + plan.entryFloorId : "Missing entrance";
  return floor.name + " · " + floor.id + " " + tile(floor.spawn);
}

function policy(plan: BuildingJSON) {
  return plan.arrivalPolicy === "reception-first" ? "Reception first" : "Department desk first";
}

function floorReview(live: BuildingJSON, draft: BuildingJSON, id: string,
  routes: Map<Floor, FloorNavigation>): FloorChange | undefined {
  const a = floorById(live, id) ?? undefined;
  const b = floorById(draft, id) ?? undefined;
  const fields: FieldChange[] = [];
  if (a && b) {
    field(fields, "Floor", describe(a), describe(b));
    field(fields, "Size", size(a.width, a.height), size(b.width, b.height));
    field(fields, "Arrival", tile(a.spawn), tile(b.spawn));
  }
  const before = a && placements(live, a, routes), after = b && placements(draft, b, routes);
  const layers: LayerChange[] = [];
  for (const name of (before ?? after)!.keys()) {
    const changes = compareLayer(name, before?.get(name) ?? [], after?.get(name) ?? []);
    if (changes) layers.push(changes);
  }
  if (a && b) {
    // Include raw grid-only changes, even on an unfinished import whose
    // collision doesn't yet match its objects. No need to list each tile
    // again when a floor is entirely new or has been removed.
    const removed: Placement[] = [], added: Placement[] = [];
    // Group runs on the same row instead of allocating one description per tile.
    const width = Math.max(a.width, b.width);
    for (let y = 0; y < Math.max(a.height, b.height); y++) {
      const row = (x: number) => Number(!!b.solid[y]?.[x]) - Number(!!a.solid[y]?.[x]);
      for (let x = 0; x < width;) {
        const start = x, change = row(x++);
        if (!change) continue;
        while (x < width && row(x) === change) x++;
        const w = x - start;
        const note = tile({ x: start, y }) + (w === 1 ? "" : " to " + tile({ x: x - 1, y }) + " · " + w + " tiles");
        (change > 0 ? added : removed).push(placement([start, y, w], note, { x: start, y, w, h: 1 }));
      }
    }
    if (added.length || removed.length) layers.push({ label: "Collision", removed, added, reordered: false });
    if (!fields.length && !layers.length) return;
  }
  return { id, live: a, draft: b, state: !a ? "Added" : !b ? "Removed" : "Changed", fields, layers };
}

/** Compare immutable plans without reading live occupants or editor state. */
export function compareLayouts(live: BuildingJSON, draft: BuildingJSON): PlanComparison {
  const fields: FieldChange[] = [];
  field(fields, "Office", live.name, draft.name);
  field(fields, "Plan ID", live.id, draft.id);
  // Renaming a floor doesn't move the entrance.
  const a = entryFloor(live), b = entryFloor(draft);
  if (a?.id !== b?.id || a?.spawn.x !== b?.spawn.x || a?.spawn.y !== b?.spawn.y ||
      (!a && !b && live.entryFloorId !== draft.entryFloorId)) {
    fields.push({ label: "Entrance", live: entrance(live), draft: entrance(draft) });
  }
  field(fields, "New arrivals", policy(live), policy(draft));
  const ids = new Set([live, draft].flatMap(plan => [...plan.floors].sort((a, b) => a.index - b.index).map(f => f.id)));
  const floors: FloorChange[] = [];
  const routes = new Map<Floor, FloorNavigation>();
  for (const id of ids) {
    const change = floorReview(live, draft, id, routes);
    if (change) floors.push(change);
  }
  return { fields, floors };
}

type ActiveReader = (signal: AbortSignal) => Promise<{ building: unknown; revision?: number }>;

/** Reads only a snapshot. There is deliberately no reference to a draft save
 * token, a write endpoint or a live game session. */
export class ComparisonRequest {
  private pending?: AbortController;

  constructor(private readonly load: ActiveReader) {}

  cancel() {
    this.pending?.abort();
    this.pending = undefined;
  }

  async run(draft: BuildingJSON) {
    this.cancel();
    const current = this.pending = new AbortController();
    try {
      const result = await this.load(current.signal);
      if (current.signal.aborted) return null;
      const { revision } = result;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
        throw new Error("Unversioned layout");
      }
      const live = new StudioDocument(result.building);
      if (live.validate().length) throw new Error("Invalid live layout");
      return { revision, changes: compareLayouts(live.plan, draft) };
    } catch (error) {
      if (current.signal.aborted) return null;
      throw error;
    } finally {
      if (this.pending === current) this.pending = undefined;
    }
  }
}
