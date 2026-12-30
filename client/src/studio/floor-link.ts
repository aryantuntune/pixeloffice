import { FloorNavigation, type BuildingJSON, type Floor, type Portal, type PortalKind, type TilePos } from "@pixeloffice/shared";
import { replaceFloor } from "./document";
import { FloorAccess, linksTo } from "./placement";
import { hits, itemsFor, type Item } from "./items";
import { isCoveringKind, isWalkableCovering } from "./floor-covering";

const same = (a: TilePos, b: TilePos) => a.x === b.x && a.y === b.y;

/** Only an explicit edit removes a saved caption. The reverse link, landing
 * and any floors sharing the same immutable portal records stay untouched. */
export function useDestinationName(plan: BuildingJSON, item: Item): BuildingJSON {
  const { floor, layer, index } = item;
  const portal = floor.portals[index];
  if (layer !== "portal" || !portal || !plan.floors.includes(floor)) throw new Error("Select the floor link again.");
  if (portal.label === undefined) return plan;
  const portals = floor.portals.slice();
  portals[index] = { ...portal };
  delete portals[index].label;
  return replaceFloor(plan, floor, { ...floor, portals });
}

function addEntrance(plan: BuildingJSON, from: Floor, portal: Portal): BuildingJSON {
  const next = { ...from, portals: [...from.portals, portal] };
  if (portal.kind === "elevator") {
    next.furniture = [...from.furniture, { x: portal.x, y: portal.y, w: 1, h: 1, solid: false, kind: "elevator" }];
  }
  return replaceFloor(plan, from, next);
}

export interface LinkOptions {
  from: Floor;
  to: Floor;
  kind: PortalKind;
  paired: boolean;
}

interface LinkStep {
  floor: Floor;
  label: string;
  entrance: boolean;
}

/** An incomplete connection only records tentative points. Nothing is written
 * to the document until both ends (and the requested return trip) are valid. */
export class LinkPlacement {
  private readonly steps: LinkStep[];
  private readonly chosen: TilePos[] = [];

  constructor(readonly plan: BuildingJSON, readonly options: LinkOptions) {
    const { from, to, kind, paired } = options;
    if (!plan.floors.includes(from) || !plan.floors.includes(to) || from === to) {
      throw new Error("Choose two different floors in this office.");
    }
    const name = kind === "stairs" ? "stairs" : "elevator";
    this.steps = [
      { floor: from, label: "Place the " + name, entrance: true },
      { floor: to, label: "Choose the landing", entrance: false },
    ];
    if (paired) this.steps.push(
      { floor: to, label: "Place the return " + name, entrance: true },
      { floor: from, label: "Choose the return landing", entrance: false },
    );
  }

  get step(): LinkStep { return this.steps[this.chosen.length]; }
  get count(): number { return this.steps.length; }
  get index(): number { return this.chosen.length; }
  get points(): TilePos[] { return this.chosen.filter((_, i) => this.steps[i].floor === this.step.floor); }

  back(): TilePos | undefined { return this.chosen.pop(); }

  place({ x, y }: TilePos): BuildingJSON | null {
    const point = { x, y };
    const { floor, entrance } = this.step;
    const { from, to, kind, paired } = this.options;
    const access = new FloorAccess(this.plan, floor);
    const items = itemsFor(floor);
    // A legacy/imported grid might open this malformed solid covering.
    // Protect its actual footprint at either end, without changing the
    // existing rules for legitimate walkable underlays.
    const solidCovering = items.find(i => i.layer === "furniture" && hits(i, point) &&
      isCoveringKind(floor.furniture[i.index]?.kind) && !isWalkableCovering(floor.furniture[i.index]));
    if (solidCovering) throw new Error("Keep " + solidCovering.label + " clear.");
    if (!access.before.canStand(x, y)) throw new Error("Choose a reachable tile away from other entrances.");
    if (this.points.some(p => same(p, point))) throw new Error("Use separate tiles for the entrance and landing.");
    if (entrance) {
      const reserved = items.find(i => hits(i, point) && (i.layer === "spawn" || i.layer === "anchor" ||
        i.layer === "desk" || (i.layer === "furniture" && !isWalkableCovering(floor.furniture[i.index]))));
      if (reserved) throw new Error("Keep " + reserved.label + " clear.");
      if (linksTo(this.plan, floor).some(({ portal: p }) => p.toX === x && p.toY === y)) {
        throw new Error("This tile is already a landing.");
      }
      // Use a temporary target only to inspect the walkable component.
      // The actual landing is picked independently on the other floor.
      const target = floor === from ? to : from;
      const portal = { x, y, kind, toFloorId: target.id, toX: target.spawn.x, toY: target.spawn.y };
      const nav = new FloorNavigation({ ...floor, portals: [...floor.portals, portal] });
      if (!nav.canApproach(x, y)) throw new Error("Choose an entrance with a clear approach.");
      const conflict = access.conflict(nav, "This entrance");
      if (conflict) throw new Error(conflict);
      if (this.points.some(p => !nav.canStand(p.x, p.y))) throw new Error("Keep a path to the chosen landing.");
    }
    if (this.index + 1 < this.count) {
      this.chosen.push(point);
      return null;
    }
    const [out, landing, back] = [...this.chosen, point];
    const first = addEntrance(this.plan, from, {
      ...out, kind, toFloorId: to.id, toX: landing.x, toY: landing.y,
    });
    if (!paired) return first;
    const updated = first.floors.find(f => f.id === from.id)!;
    if (!new FloorNavigation(updated).canStand(x, y)) throw new Error("Choose a landing reachable past the entrance.");
    return addEntrance(first, to, { ...back, kind, toFloorId: from.id, toX: x, toY: y });
  }
}
