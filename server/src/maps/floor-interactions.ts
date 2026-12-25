import { FloorInteractions, type Floor } from "@pixeloffice/shared";

// The live coordinator deeply freezes published floors. Share an index among
// rooms and handoff preflight without holding retired publications in memory.
// An editable draft/test floor always gets a fresh index.
const published = new WeakMap<Floor, FloorInteractions>();
export function interactionsFor(floor: Floor): FloorInteractions {
  if (!Object.isFrozen(floor)) return new FloorInteractions(floor);
  let index = published.get(floor);
  if (!index) {
    index = new FloorInteractions(floor);
    published.set(floor, index);
  }
  return index;
}
