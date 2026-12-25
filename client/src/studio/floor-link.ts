import { FloorNavigation, type Area, type BuildingJSON, type Floor, type Portal, type PortalKind, type TilePos } from "@pixeloffice/shared";
import { replaceFloor } from "./document";
import { linksTo } from "./floor-edits";
import { hits, itemsFor } from "./items";

const same = (a: TilePos, b: TilePos) => a.x === b.x && a.y === b.y;

function addEntrance(plan: BuildingJSON, from: Floor, portal: Portal): BuildingJSON {
  const next = { ...from, portals: [...from.portals, portal] };
  if (portal.kind === "elevator") {
    next.furniture = [...from.furniture, { x: portal.x, y: portal.y, w: 1, h: 1, solid: false, kind: "elevator" }];
  }
  return replaceFloor(plan, from, next);
}

function accessible(nav: FloorNavigation, area: Area): boolean {
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      if (nav.canStand(x, y)) return true;
    }
  }
  return false;
}

function checkApproach(plan: BuildingJSON, from: Floor, portal: Portal, prior: FloorNavigation) {
  const nav = new FloorNavigation({ ...from, portals: [...from.portals, portal] });
  if (!nav.canApproach(portal.x, portal.y)) throw new Error("Choose an entrance with a clear approach.");
  // Placing a pad ends a walking route. Keep existing usable seats, links
  // and standing points on the reachable side of it.
  const protectedTiles = [
    ...from.desks.map(d => ({ x: d.seatX, y: d.seatY })),
    ...Object.values(from.anchors).flat(),
    ...linksTo(plan, from).map(({ portal: p }) => ({ x: p.toX, y: p.toY })),
  ];
  if (protectedTiles.some(p => prior.canStand(p.x, p.y) && !nav.canStand(p.x, p.y)) ||
      from.portals.some(p => prior.canApproach(p.x, p.y) && !nav.canApproach(p.x, p.y))) {
    throw new Error("This entrance would cut off an existing seat, spot or link.");
  }
  // Departments can be empty. Require one surviving place to stand in
  // each previously accessible area, including those without named spots.
  const cutOff = from.areas.find(area => !accessible(nav, area) && accessible(prior, area));
  if (cutOff) throw new Error("This entrance would cut off " + cutOff.name + ".");
  return nav;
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
    const prior = new FloorNavigation(floor);
    if (!prior.canStand(x, y)) throw new Error("Choose a reachable tile away from other entrances.");
    if (this.points.some(p => same(p, point))) throw new Error("Use separate tiles for the entrance and landing.");
    if (entrance) {
      const reserved = itemsFor(floor).find(i => hits(i, point) && (i.layer === "spawn" || i.layer === "anchor" ||
        i.layer === "desk" || (i.layer === "furniture" && !["rug", "door-mat"].includes(floor.furniture[i.index].kind))));
      if (reserved) throw new Error("Keep " + reserved.label + " clear.");
      if (linksTo(this.plan, floor).some(({ portal: p }) => p.toX === x && p.toY === y)) {
        throw new Error("This tile is already a landing.");
      }
      // Use a temporary target only to inspect the walkable component.
      // The actual landing is picked independently on the other floor.
      const target = floor === from ? to : from;
      const nav = checkApproach(this.plan, floor, {
        x, y, kind, toFloorId: target.id, toX: target.spawn.x, toY: target.spawn.y,
      }, prior);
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
