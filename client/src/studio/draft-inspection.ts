import { entryFloor, floorById, type BuildingJSON, type Floor, type LayoutPlanInfo } from "@pixeloffice/shared";
import { readListedDraft, type DraftStore } from "./drafts";
import { renderFloor, type Sprite } from "./floor-raster";
import { element } from "./inspector";

function describe(floor: Floor) {
  const rooms = floor.areas.filter(area => area.type === "MEETING_ROOM").length;
  const pieces = floor.furniture.length;
  return [
    floor.width + " × " + floor.height + " tiles",
    rooms + (rooms === 1 ? " meeting room" : " meeting rooms"),
    pieces + (pieces === 1 ? " furniture item" : " furniture items"),
  ].join(" · ");
}

/** One explicit read and one reusable bitmap belong to this showing only. */
export function inspectDraft(
  parent: HTMLElement, store: DraftStore, listed: LayoutPlanInfo, storeId: string, texture: Sprite,
  current: () => boolean,
) {
  const request = new AbortController();
  const { signal } = request;
  const status = element("p", "Reading saved draft…");
  status.setAttribute("role", "status");
  const problem = element("p");
  problem.setAttribute("role", "alert");
  const canvas = element("canvas");
  canvas.className = "ms-draft-picture";
  canvas.setAttribute("role", "img");
  const unavailable = "Floor picture unavailable. Choose another floor or refresh the list.";
  parent.append(status, problem);

  function clear() {
    canvas.remove();
    canvas.width = canvas.height = 0;
  }
  function fail(message: string) {
    clear();
    status.textContent = "";
    problem.textContent = message;
  }
  function active() {
    if (signal.aborted || !parent.isConnected) return false;
    if (current() && store.owns?.(storeId) !== false) return true;
    fail("This inspection has ended. Return to Drafts to check the current office.");
    return false;
  }
  canvas.addEventListener("contextlost", () => {
    if (active() && canvas.isConnected) fail(unavailable);
  });

  function show(plan: BuildingJSON) {
    if (!active()) return;
    const picker = element("select");
    for (const floor of plan.floors) picker.add(new Option(floor.index + " · " + floor.name, floor.id));
    picker.value = (entryFloor(plan) ?? plan.floors[0]).id;
    const label = element("label", "Floor");
    label.append(picker);
    const row = element("div");
    row.className = "ms-draft-row";
    row.append(label);
    parent.insertBefore(row, status);

    function draw() {
      if (!active()) return;
      clear();
      const floor = floorById(plan, picker.value);
      if (!floor) return fail(unavailable);
      try {
        if (!renderFloor(canvas, floor, texture)) return fail(unavailable);
      } catch {
        return fail(unavailable);
      }
      problem.textContent = "";
      picker.title = floor.name;
      status.textContent = describe(floor);
      canvas.setAttribute("aria-label", "Saved floor plan for " + floor.name);
      parent.append(canvas);
    }
    picker.onchange = draw;
    draw();
  }

  void readListedDraft(store, listed, storeId, signal).then(show, error => {
    if (active()) fail(error instanceof Error ? error.message : "Cannot read this draft. Refresh the list.");
  });
  return () => {
    request.abort();
    clear();
    parent.replaceChildren();
  };
}
