import {
  LAYOUT_LIMITS, deriveCollision, entryFloor, legacyObstacles, parseBuildingDraft, immutableLayoutValidator,
  type BuildingJSON, type Floor,
} from "@pixeloffice/shared";

export function freshId(prefix: string): string {
  // Also available on a development LAN without a secure context.
  const id = crypto.getRandomValues(new Uint32Array(3));
  return prefix + "-" + Array.from(id, n => n.toString(36)).join("-");
}

const encoder = new TextEncoder();
const byteSize = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
const sizes = new WeakMap<Floor, number>();

/** Editing supports unfinished drafts, including broken links. Enforce the
 * structural limits independently of the playability report. */
function checkSize(building: BuildingJSON): void {
  const { floors } = building;
  let bytes = byteSize({ ...building, floors: [] }) + floors.length - 1;
  for (const f of floors) {
    let size = sizes.get(f);
    if (size === undefined) {
      size = byteSize(f);
      if (Object.isFrozen(f)) sizes.set(f, size);
    }
    bytes += size;
  }
  if (bytes > LAYOUT_LIMITS.bytes) throw new Error("This layout exceeds the 4 MiB limit.");
}

// Do not silently strip a future editor's fields during import. The shared
// decoder validates known data first, so traversal stops at the first unknown key.
export class UnsupportedPlanField extends Error {}

function checkFields(source: unknown, parsed: unknown, path = "building"): void {
  if (!source || typeof source !== "object") return;
  for (const [key, value] of Object.entries(source)) {
    if (!parsed || typeof parsed !== "object" || !Object.hasOwn(parsed, key)) {
      throw new UnsupportedPlanField("Unsupported field " + path + "." + key.slice(0, 120) + ". Update Studio before editing.");
    }
    checkFields(value, (parsed as Record<string, unknown>)[key], path + "." + key);
  }
}

export function readPlanFile(text: string): BuildingJSON {
  if (encoder.encode(text).byteLength > LAYOUT_LIMITS.bytes) throw new Error("Choose a file up to 4 MiB.");
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error("Choose a valid JSON file."); }
  return readPlan(data);
}

// Apply the same lossless check to the active office, saved drafts and imports.
function readPlan(data: unknown): BuildingJSON {
  const plan = parseBuildingDraft(data);
  checkFields(data, plan);
  return plan;
}

// Only changed branches are new. Reuse untouched floors, object records and
// collision rows across gestures. Freeze once so a stale drag cannot mutate history.
function seal(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) seal(child);
}

// Conservative storage units for retained deltas, including both sides of an
// edit. Arrays pay for their slots even when their children are shared.
function weight(a: unknown, b: unknown): number {
  if (a === b || a == null) return 0;
  if (typeof a === "string") return 32 + 2 * a.length;
  if (typeof a !== "object") return 16;
  const prior = b as Record<string, unknown> | undefined;
  if (Array.isArray(a)) {
    let size = 64 + 8 * a.length;
    for (let i = 0; i < a.length; i++) size += weight(a[i], prior?.[i]);
    return size;
  }
  let size = 64;
  for (const [k, v] of Object.entries(a)) size += 32 + k.length * 2 + weight(v, prior?.[k]);
  return size;
}

// A reordered floor retains all of its layers even when its array position
// changes. Compare matching IDs to avoid charging for every unrelated tile.
function layoutWeight(plan: BuildingJSON, other: BuildingJSON): number {
  const { floors, ...metadata } = plan;
  const byId = new Map(other.floors.map(f => [f.id, f]));
  let cost = weight(metadata, other) + 64 + 8 * floors.length;
  for (const floor of floors) cost += weight(floor, byId.get(floor.id));
  return cost;
}

export function withCollision(floor: Floor): Floor {
  const solid = deriveCollision(floor).map((row, y) => {
    const old = floor.solid[y];
    return old?.length === row.length && row.every((cell, x) => old[x] === cell) ? old : row;
  });
  return { ...floor, solid };
}

export function replaceFloor(building: BuildingJSON, source: Floor, next: Floor): BuildingJSON {
  if (!building.floors.includes(source)) throw new Error("Select this item again.");
  if (source === next) return building;
  return { ...building, floors: building.floors.map(f => f === source ? next : f) };
}

export interface CollisionReview {
  preserve: number;
  block: number;
  convert: () => BuildingJSON;
}

const collisionCounts = new WeakMap<Floor, { block: number; preserve: number }>();
function countDifferences(f: Floor) {
  const known = collisionCounts.get(f);
  if (known) return known;
  const counts = { block: 0, preserve: 0 };
  deriveCollision(f).forEach((row, y) => row.forEach((blocked, x) => {
    if (blocked && !f.solid[y][x]) counts.block++;
    if (!blocked && f.solid[y][x]) counts.preserve++;
  }));
  if (Object.isFrozen(f)) collisionCounts.set(f, counts);
  return counts;
}

/** Keep the original available for export. Converting legacy grid-only cells
 * and restoring any missing collision is always an explicit undoable action. */
export function reviewCollision(plan: BuildingJSON): CollisionReview | null {
  let block = 0;
  let preserve = 0;
  for (const f of plan.floors) {
    const counts = countDifferences(f);
    block += counts.block;
    preserve += counts.preserve;
  }
  if (!block && !preserve) return null;
  return {
    block, preserve,
    convert() {
      if (plan.schemaVersion !== undefined) throw new Error("Repair the conflicting grid in the source file.");
      const additions = legacyObstacles(plan);
      return {
        ...plan, schemaVersion: 1, entryFloorId: plan.entryFloorId ?? entryFloor(plan)?.id,
        floors: plan.floors.map(f => {
          const extra = additions.get(f.id);
          return withCollision(extra ? { ...f, collisionOnly: [...(f.collisionOnly ?? []), ...extra] } : f);
        }),
      };
    },
  };
}

interface Change {
  before: BuildingJSON;
  after: BuildingJSON;
  cost: number;
}

export class StudioDocument {
  private current: BuildingJSON;
  private saved?: BuildingJSON;
  private changes: Change[] = [];
  private cursor = 0;
  private cost = 0;

  constructor(raw: unknown, private readonly limit = 80, private readonly budget = 12 * 1024 * 1024) {
    this.saved = this.current = readPlan(raw);
    seal(this.current);
    checkSize(this.current);
  }

  /** A new local office has no saved revision, even before its first edit. */
  static unsaved(plan: BuildingJSON): StudioDocument {
    const doc = new StudioDocument(plan);
    doc.saved = undefined;
    return doc;
  }

  get plan(): BuildingJSON { return this.current; }
  get dirty(): boolean { return this.current !== this.saved; }
  get canUndo(): boolean { return this.cursor > 0; }
  get canRedo(): boolean { return this.cursor < this.changes.length; }
  get historyCost(): number { return this.cost; }
  markSaved(snapshot: BuildingJSON): void { this.saved = snapshot; }
  export(): string { return JSON.stringify(this.current); }
  private readonly check = immutableLayoutValidator();
  validate() { return this.check(this.current); }

  /** A pointer move only builds a candidate. Call once on drop, or never on cancel.
   * Validate changed floors using the same codec as import and server drafts. */
  apply(next: BuildingJSON): void {
    if (next === this.current) return;
    this.record(next, this.checkEdit(next));
  }

  /** Preflight a candidate without changing the current plan or the undo stack.
   * As on apply, the proposed snapshot becomes immutable. */
  checkEdit(next: BuildingJSON): number {
    if (this.collision) throw new Error("Review the imported collision grid before editing.");
    return this.editCost(next);
  }

  private lastCheck?: { plan: BuildingJSON; review: CollisionReview | null };
  get collision(): CollisionReview | null {
    if (this.lastCheck?.plan !== this.current) {
      this.lastCheck = { plan: this.current, review: reviewCollision(this.current) };
    }
    return this.lastCheck.review;
  }

  convertCollision(): void {
    const review = this.collision;
    if (!review) return;
    const next = review.convert();
    this.record(next, this.editCost(next));
  }

  private editCost(next: BuildingJSON): number {
    const prior = this.current;
    const changed = next.floors.filter(f => !prior.floors.includes(f));
    // Cheap aggregate checks keep a large plan off the hot path for small edits.
    const ids = new Set(next.floors.map(f => f.id));
    if (ids.size !== next.floors.length || ids.size > LAYOUT_LIMITS.floors ||
        next.floors.reduce((sum, f) => sum + f.width * f.height, 0) > LAYOUT_LIMITS.tiles) {
      throw new Error("Check the floor IDs, count and total tile limit.");
    }
    parseBuildingDraft({ ...next, floors: changed.length ? changed : next.floors.slice(0, 1) });
    seal(next);
    checkSize(next);
    const cost = layoutWeight(next, prior) + layoutWeight(prior, next);
    if (cost > this.budget) throw new Error("This edit is too large to undo. Try smaller changes.");
    return cost;
  }

  private record(next: BuildingJSON, cost: number): void {
    const prior = this.current;
    for (const removed of this.changes.splice(this.cursor)) this.cost -= removed.cost;
    this.changes.push({ before: prior, after: next, cost });
    this.cost += cost;
    while (this.changes.length > this.limit || this.cost > this.budget) {
      this.cost -= this.changes.shift()!.cost;
    }
    this.cursor = this.changes.length;
    this.current = next;
  }

  undo(): void { if (this.canUndo) this.current = this.changes[--this.cursor].before; }
  redo(): void { if (this.canRedo) this.current = this.changes[this.cursor++].after; }
}
