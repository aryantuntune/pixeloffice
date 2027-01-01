import { closePanel, ownPanel } from "./panel-lifetime";
import {
  BuildingParseError, LAYOUT_LIMITS, entryFloor, floorById, portalSignage,
  type BuildingValidationError, type Floor, type TilePos,
} from "@pixeloffice/shared";
import type { MapStudioHandle, MapStudioOptions } from "../ui/map-studio";
import { icon, shell } from "./chrome";
import { exportFeedback, requestMapDownload, type MapDownloadResult } from "./map-download";
import { pictureFeedback, requestFloorPicture } from "./floor-picture";
import { showShortcuts, workspaceMenus } from "./workspace-controls";
import { openFurniture } from "./furniture-dialog";
import { usableSeats } from "./desks";
import { openDesks } from "./desk-dialog";
import { openRooms } from "./room-dialog";
import { rectangle, type Placement, type PlacementEdit, type PlacementPreview } from "./placement";
import { DraftSession } from "./drafts";
import { StudioPublisher } from "./publication";
import { HttpDraftStore } from "./draft-http";
import { openDrafts } from "./draft-dialog";
import { openFloors } from "./floor-dialog";
import { WallSketch } from "./walls";
import { wallControls, wallSummary } from "./wall-controls";
import { openComparison } from "./comparison-dialog";
import { LocalStudioArtwork } from "./local-artwork";
import { LinkPlacement, useDestinationName } from "./floor-link";
import { readPlanFile, StudioDocument, UnsupportedPlanField } from "./document";
import { button, element, inspect, type PositionResult } from "./inspector";
import { editItem, hits, itemKey, itemsFor, moveCheck, shifted, type Box, type Item } from "./items";
import { ObjectPicker } from "./object-picker";
import { bindPointer } from "./pointer";
import { PreviewWalk } from "./preview";
import { PlanSurface, type Guide } from "./surface";
import "../ui/map-studio.css";

const directions: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};
const hintText = "Select an item or drag to move it.";
const placeText = "Choose a new tile. Escape cancels.";

export function mountWorkspace(parent: HTMLElement, options: MapStudioOptions): MapStudioHandle {
  const modal = document.createElement("dialog");
  modal.className = "ms-shell";
  modal.setAttribute("aria-label", "Map Studio");
  modal.innerHTML = shell;
  parent.appendChild(modal);

  const find = <T extends HTMLElement = HTMLElement>(query: string) => modal.querySelector<T>(query)!;
  const part = <T extends HTMLElement = HTMLElement>(id: string) => find<T>('[data-id="' + id + '"]');
  const tool = (id: string) => find<HTMLButtonElement>('[data-tool="' + id + '"]');
  const picker = part<HTMLSelectElement>("floor");
  const inventory = part<HTMLSelectElement>("items");
  const objects = new ObjectPicker(inventory);
  const checks = part<HTMLButtonElement>("checks");
  const upload = part<HTMLInputElement>("file");
  const guides = part<HTMLDetailsElement>("guides");
  const closeMenus = workspaceMenus(modal, part<HTMLDetailsElement>("files"), guides);
  let shortcuts: HTMLDialogElement | undefined;
  part("shortcuts").onclick = () => {
    if (!shortcuts?.open) shortcuts = showShortcuts(modal);
  };
  const compare = part<HTMLButtonElement>("compare");
  const canvas = find<HTMLCanvasElement>("canvas");
  const position = part("position");
  const hint = find("#ms-hint");
  const fileResult = part("file-result");
  const picture = tool("picture");
  let pictureAttempt: { retired: boolean } | undefined;
  let artFrame = 0;
  const localArt = options.texture ? undefined : new LocalStudioArtwork(undefined, () => {
    if (artFrame || !modal.open) return;
    artFrame = requestAnimationFrame(() => {
      artFrame = 0;
      if (modal.open) surface.refreshArtwork();
    });
  });
  const texture = options.texture ?? localArt!.texture;
  const surface = new PlanSurface(canvas, texture, label => { part("zoom").textContent = label; },
    { refreshSample, clearHover });
  const visible = new Set<Guide>(["rooms"]);
  const empty = part("empty");

  let doc: StudioDocument | undefined;
  let floor: Floor;
  let items: Item[] = [];
  let seatCount = 0;
  let placementPanel: HTMLDialogElement | undefined;
  let aiming: {
    placement: Placement;
    back(point: TilePos, drawn?: Box): void;
    point?: TilePos;
    preview?: PlacementPreview;
  } | undefined;
  let cursor: TilePos | undefined;
  let selected: Item | undefined;
  let hovered: Item | undefined;
  let hoverTile: TilePos | undefined;
  let ghost: Item | undefined;
  let drag: { item: Item; check: ReturnType<typeof moveCheck> } | undefined;
  let blocked: string | null = null;
  let mode: "select" | "pan" | "place" = "select";
  let preview: PreviewWalk | undefined;
  let floorPanel: HTMLDialogElement | undefined;
  let review: HTMLDialogElement | undefined;
  let link: LinkPlacement | undefined;
  let wall: WallSketch | undefined;
  let wallBar: ReturnType<typeof wallControls> | undefined;
  let wallPan = false;
  let problems: BuildingValidationError[] = [];
  let pending: AbortController | undefined;
  const { base, token, guard, room } = options.storage;
  const storage = new HttpDraftStore(base, token, guard, room);
  const drafts = new DraftSession(storage);
  const publisher = new StudioPublisher(storage, drafts);
  let draftPanel: ReturnType<typeof openDrafts> | undefined;
  let interrupted = false;
  let destroyed = false;
  let generation = 0;

  function message(text: string, error = false) {
    hint.textContent = text;
    if (fileResult.textContent) fileResult.textContent = "";
    if (preview || picking()) hint.scrollTop = 0;
    hint.classList.toggle("ms-alert", error);
  }

  function warn(error: unknown) {
    const msg = error instanceof BuildingParseError ? error.errors[0].message :
      error instanceof Error ? error.message : "Could not read this plan.";
    message(msg, true);
    if (!doc) {
      part("loading").textContent = msg;
      part("retry").hidden = false;
      part("new").hidden = false;
    }
  }

  function draw() {
    const p = preview?.point ?? wall?.cursor ?? aiming?.point ?? ghost ?? cursor;
    if (p) position.textContent = "X " + p.x + "   Y " + p.y;
    else position.textContent = "";
    surface.refresh({
      selected: preview || aiming || wall ? undefined : selected,
      hovered: !preview && !picking() && mode === "select" ? hovered : undefined,
      cursor: preview ? undefined : aiming ? aiming.point : wall?.cursor ?? cursor, wall: wall?.view,
      placement: aiming?.preview,
      ghost, blocked: !!blocked, marker: preview?.point, guides: visible, placed: link?.points,
    });
  }

  function drawer(open: boolean) {
    modal.classList.toggle("ms-expanded", open);
    part("drawer").setAttribute("aria-expanded", String(open));
  }
  part("drawer").onclick = () => drawer(!modal.classList.contains("ms-expanded"));

  function clearHover() {
    hovered = undefined;
    hoverTile = undefined;
  }

  function setMode(next: typeof mode) {
    mode = next;
    clearHover();
    ghost = undefined;
    drag = undefined;
    blocked = null;
    canvas.dataset.mode = preview ? "preview" : mode;
    for (const name of ["select", "pan"]) tool(name).setAttribute("aria-pressed", String(name === mode));
    message(picking() ? "Tap a tile or use arrows and Enter. Drag to pan." : preview ? preview.guidance("start") :
      mode === "pan" ? "Drag the plan to pan." : mode === "place" ? placeText : hintText);
    draw();
  }

  function showInspector() {
    if (!doc || preview || picking()) return;
    objects.show(selected);
    part("drawer-title").textContent = selected?.label ?? "Inspector";
    part("drawer").setAttribute("aria-label", selected ? "Inspector, " + selected.label : "Inspector");
    const layers = cursor ? items.filter(i => hits(i, cursor!)) : [];
    const inspected = selected;
    const plan = doc.plan;
    inspect(part("inspector"), floor, objects.layers(layers), inspected, {
      sample: (canvas, item) => surface.sample(canvas, item),
      desk: (item, edit) => configure(openDesks, item, edit), seatCount,
      room: (item, spot) => configure(openRooms, item, spot),
      furniture: (item, edit) => configure(openFurniture, item, edit),
      destinationName: portal => portalSignage(plan, floor.id, portal).destination,
      useDestinationName: drafts.retained ? undefined : () => {
        if (!inspected || inspected !== selected || inspected.floor !== floor || doc?.plan !== plan ||
            editorBusy() || drafts.busy || drafts.retained || drag || mode === "place") return false;
        try {
          const next = useDestinationName(plan, inspected);
          doc.apply(next);
          sync(floor.id, itemKey(inspected));
          message("This link follows the destination name. Undo restores its saved caption.");
          return !editorBusy() && doc.plan === next && selected === objects.get(itemKey(inspected));
        } catch (error) {
          warn(error);
          return false;
        }
      },
      pick: item => select(item, cursor),
      inventory,
      apply: point => {
        if (inspected && inspected === selected && !editorBusy()) return change(inspected, point, true);
      },
      place: () => { setMode("place"); drawer(false); canvas.focus(); },
    });
    if (!selected || selected.layer === "spawn") {
      const explanation = entryFloor(doc.plan) !== floor ? "The green point anchors paths on this floor." :
        doc.plan.arrivalPolicy === "reception-first" ? "Reception first. New arrivals start near the green point." :
        "Department desk first. The green point is the fallback for new arrivals.";
      part("inspector").append(element("p", explanation));
    }
  }

  function refreshSample() {
    if (!selected || destroyed) return;
    const sample = part("inspector").querySelector("canvas");
    if (sample) surface.sample(sample, selected);
  }

  function select(item?: Item, point?: TilePos) {
    if (selected !== item) {
      find("aside").scrollTop = 0;
      find("#ms-panel").scrollTop = 0;
    }
    selected = item;
    cursor = point ? { x: point.x, y: point.y } : undefined;
    setMode("select");
    showInspector();
  }

  function bindFloor(next: Floor, force = false) {
    // Includes edits and undo. The exact same immutable plan or floor can return.
    if (pictureAttempt) pictureAttempt.retired = true;
    cancelGesture();
    floor = next;
    picker.value = floor.id;
    picker.title = floor.name;
    part("size").textContent = floor.width + " × " + floor.height;
    surface.setFloor(floor, force);
    if (link) return;
    if (preview) {
      draw();
      return;
    }
    items = itemsFor(floor, doc?.plan);
    seatCount = usableSeats(floor);
    objects.bind(items);
    select();
  }

  function goTo(f: Floor, tile?: TilePos) {
    if (preview) {
      preview = new PreviewWalk(doc!.plan, f);
      message(preview.guidance("start"));
    }
    bindFloor(f);
    if (tile && !preview) {
      select(items.find(i => hits(i, tile)), tile);
      surface.reveal(tile);
    }
  }

  function validate() {
    if (!doc) return;
    problems = doc.validate();
    const panel = part("problems");
    checks.disabled = !problems.length;
    checks.classList.toggle("ms-alert", !!problems.length);
    checks.textContent = problems.length ? problems.length + (problems.length === 1 ? " issue" : " issues") : "All checks passed";
    panel.hidden = !problems.length;
    panel.replaceChildren();
    if (doc.collision && !doc.plan.schemaVersion) {
      const { preserve, block } = doc.collision;
      panel.append(element("p", "Keep " + preserve + " hidden obstacles and block " + block +
        " missing solid tiles. Export the original before converting if needed."),
        button("Convert legacy grid", () => {
          try { doc!.convertCollision(); sync(floor.id); } catch (error) { warn(error); }
        }));
    }
    if (doc.collision && doc.plan.schemaVersion) panel.append(element("p", "Repair the grid in the source before editing."));
    if (problems.length) panel.append(element("h3", "Layout checks"));
    const plan = doc.plan;
    for (const issue of problems) {
      const f = issue.floorId && floorById(plan, issue.floorId);
      const at = issue.tile ? " · " + issue.tile.x + ", " + issue.tile.y : "";
      const row = button((f ? f.name + at + " — " : "") + issue.message, () => {
        const current = () => !editorBusy() && doc?.plan === plan && row.isConnected && panel.contains(row);
        if (!current()) return;
        // Without a destination the warning itself is still the useful control.
        if (!f) return message(issue.message, true);
        const owned = document.activeElement === row;
        goTo(f, issue.tile);
        if (!current() || floor !== f) return;
        message(issue.message, true);
        const focused = owned && document.activeElement === row;
        drawer(false);
        // Only the compact drawer hides the row. Some engines blur it to BODY
        // immediately, others still report the hidden button until next paint.
        const active = document.activeElement;
        if (focused && current() && floor === f && (active === row || active === document.body) &&
            !row.getClientRects().length) {
          // The plan can have layout boxes but be scrolled out of the short
          // editor. Keep its warning visible and use the existing checks button.
          const r = canvas.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const target = hit === canvas ? canvas : checks;
          target.focus({ preventScroll: true });
        }
      });
      panel.append(row);
    }
  }

  function updateOrigin() {
    if (!doc) return;
    const source = drafts.source;
    const previous = drafts.retained;
    part("state").textContent = previous ? (doc.dirty ? "Previous office · Unsaved" : "Previous office copy") :
      doc.dirty ? "Unsaved edits" : source?.origin === "live" ? "Live v" + source.activeRevision :
      source?.base ? "Draft " + source.base.draftRevision :
      source?.origin === "file" ? "Imported copy" : "Local copy";
    part("state").classList.toggle("ms-retained", previous);
    part("state").title = part("state").textContent ?? "";
    part("state").classList.toggle("ms-alert", previous || doc.dirty);
    compare.disabled = previous;
    updatePicture();
  }

  function sync(id?: string, key?: string) {
    if (!doc) return;
    const plan = doc.plan;
    empty.hidden = true;
    modal.classList.remove("ms-loading");
    part("name").textContent = plan.name;
    part("name").title = plan.name;
    updateOrigin();
    tool("undo").disabled = !doc.canUndo;
    tool("redo").disabled = !doc.canRedo;
    tool("walls").disabled = tool("add").disabled = tool("floors").disabled = tool("export").disabled = tool("preview").disabled = picker.disabled = false;
    picker.replaceChildren(...[...plan.floors].sort((a, b) => a.index - b.index).map(f => new Option(f.name, f.id)));
    bindFloor((id && floorById(plan, id)) || entryFloor(plan) || plan.floors[0]);
    if (key) {
      const item = objects.get(key);
      if (item) select(item, item);
    }
    validate();
    window.removeEventListener("beforeunload", leave);
    if (doc.dirty) window.addEventListener("beforeunload", leave);
  }

  function change(item: Item, point: TilePos | null, fromInspector = false): PositionResult {
    if (!doc || preview || picking()) return;
    if (!point && item.layer === "area" && !confirm("Remove this room boundary and its named spots?")) return;
    try {
      const owner = doc;
      const next = editItem(owner.plan, item, point);
      // A no-op in the coordinate form needs neither history nor a new field.
      if (fromInspector && next === owner.plan) {
        message("Position unchanged.");
        return "retained";
      }
      owner.apply(next);
      sync(floor.id, point ? itemKey(item) : undefined);
      if (point) surface.reveal(point);
      message(point ? "Moved " + item.label + "." : "Deleted " + item.label + ". Undo restores it.");
      // The item key is meaningful only across this synchronous move in the
      // same document. Never carry it through a later undo, import or switch.
      if (!fromInspector || !point || editorBusy() || doc !== owner || owner.plan !== next ||
          floor.id !== item.floor.id) return;
      const current = objects.get(itemKey(item));
      // Standalone art can become part of a portal. Never select the portal
      // or a different item just because it occupies the same coordinates.
      if (!current && !selected) return "retired";
      if (current && current === selected && current.floor === floor &&
          current.x === point.x && current.y === point.y) return "retained";
    } catch (error) {
      setMode("select");
      warn(error);
    }
  }
  function picking() { return !!(link || aiming || wall); }

  // An async import and every plan dialog share the same ownership check.
  function editorBusy(): boolean {
    return destroyed || !modal.open || !!preview || picking() ||
      !!(draftPanel || review?.open || placementPanel?.open || floorPanel?.open || shortcuts?.open);
  }

  function paintWall(focus = false) {
    if (!wall || !wallBar) return;
    const view = wall.view;
    message(wallBar.update(), !!(view?.problem || view?.newlyTrapped));
    draw();
    if (focus) {
      surface.reveal(wall.cursor);
      canvas.focus();
    }
  }

  function finishWall() {
    cancelGesture();
    wallBar?.destroy();
    wall = wallBar = undefined;
    wallPan = false;
    updatePicking();
    setMode("select");
    canvas.focus();
  }

  function cancelWall() {
    finishWall();
    message("Wall canceled. The draft is unchanged.");
  }

  function applyWall() {
    if (!wall || !doc) return;
    try {
      doc.apply(wall.commit(doc.plan));
      const summary = wallSummary(wall);
      const count = wall.view!.trapped.length;
      if (count) {
        visible.add("trapped");
        find<HTMLInputElement>('input[value="trapped"]').checked = true;
      }
      const point = wall.cursor;
      finishWall();
      sync(floor.id);
      surface.reveal(point);
      message(summary + (count ? ". Unreachable tiles in amber · " + count : ". Undo restores the plan."), !!count);
    } catch (error) { warn(error); }
  }

  tool("walls").onclick = () => {
    if (!doc || editorBusy()) return;
    generation++;
    if (doc.collision) return message("Review the imported collision grid before editing.", true);
    cancelGesture();
    setMode("select");
    wall = new WallSketch(doc.plan, floor, cursor ?? floor.spawn);
    updatePicking();
    wallBar = wallControls(modal, part("wallbar"), wall, {
      render: paintWall, apply: applyWall, cancel: cancelWall,
      pan(active) {
        cancelGesture();
        wallPan = active;
        canvas.dataset.mode = active ? "pan" : "place";
      },
    });
    canvas.dataset.mode = "place";
    paintWall(true);
  };

  function updatePicking() {
    const active = picking();
    modal.classList.toggle("ms-walling", !!wall);
    const connecting = !!(link || aiming);
    modal.classList.toggle("ms-connecting", connecting);
    part("trip").hidden = !connecting;
    if (active) hint.tabIndex = 0;
    else hint.removeAttribute("tabindex");
    compare.disabled = active || drafts.retained;
    updatePicture();
    checks.disabled = active || !problems.length;
    for (const id of ["drafts", "import", "export", "preview", "add", "walls"]) tool(id).disabled = active;
    closeMenus();
    drawer(false);
  }

  function linkMode(next?: LinkPlacement) {
    cancelGesture();
    link = next;
    updatePicking();
  }

  function aimAt(point: TilePos) {
    if (!aiming || (aiming.point?.x === point.x && aiming.point.y === point.y)) return;
    aiming.point = point;
    aiming.preview = aiming.placement.preview(point);
    const { problem } = aiming.preview;
    const hint = aiming.placement.resize ? "Tap or press Enter to place. Drag to draw a rectangle." :
      "Tap or press Enter to place. Drag to pan.";
    message(problem ?? aiming.preview.hint ?? hint, !!problem);
    draw();
  }

  function stopAiming(back = false, drawn?: Box) {
    if (!aiming) return;
    const prior = aiming;
    aiming = undefined;
    cancelGesture();
    updatePicking();
    setMode("select");
    if (back) prior.back(drawn ?? prior.point ?? floor.spawn, drawn);
    else {
      message("Placement canceled. The draft is unchanged.");
      canvas.focus();
    }
  }

  function acceptPlacement(edit: PlacementEdit) {
    if (!doc || !modal.open || destroyed) return;
    doc.apply(edit.plan);
    if (aiming) stopAiming();
    sync(floor.id, edit.selection);
    if (selected) surface.reveal(selected);
    message(edit.message);
    canvas.focus();
  }

  function configure(open: typeof openDesks, source?: Item, edit = false) {
    if (!doc || editorBusy()) return;
    if (doc.collision) {
      message("Review the imported collision grid before editing.", true);
      checks.click();
      return;
    }
    generation++;
    cancelGesture();
    setMode("select");
    const owner = doc, plan = owner.plan, target = floor;
    function checkOwner() {
      if (doc !== owner || owner.plan !== plan || floor !== target || destroyed || !modal.open) {
        throw new Error("The plan changed. Open the tool again.");
      }
    }
    const start = cursor ?? floor.spawn;
    placementPanel = open(modal, plan, floor, start, {
      checkEdit(next) {
        checkOwner();
        owner.checkEdit(next);
      },
      accept(change) {
        checkOwner();
        acceptPlacement(change);
      },
      aim(placement, back) {
        if (doc !== owner || owner.plan !== plan || placement.floor !== floor || destroyed || !modal.open) return;
        aiming = { placement, back };
        updatePicking();
        part("trip-step").textContent = placement.label;
        part("trip-step").title = placement.label;
        part<HTMLButtonElement>("trip-back").disabled = false;
        const point = open === openRooms && edit ? placement.start : cursor ?? placement.start;
        aimAt(point);
        surface.reveal(point);
        canvas.focus();
      },
    }, source, edit);
  }
  tool("add").onclick = () => {
    if (!doc || editorBusy()) return;
    generation++;
    cancelGesture();
    closeMenus();
    const dialog = placementPanel = element("dialog");
    dialog.className = "ms-floors ms-add-menu";
    dialog.setAttribute("aria-labelledby", "ms-add-heading");
    const header = element("div");
    header.className = "ms-floor-row";
    const heading = element("h2", "Add to floor");
    heading.id = "ms-add-heading";
    header.append(heading, button("Cancel", () => closePanel(dialog)));
    dialog.append(header);
    for (const [label, note, symbol, open] of [
      ["Room or area", "Meeting rooms, cabins and shared spaces", "room", openRooms],
      ["Desks", "A seat or a row of team desks", "desk", openDesks],
      ["Furniture", "Seating, storage, plants and game tables", "chair", openFurniture],
    ] as const) {
      const item = button("", () => {
        if (!dialog.open || placementPanel !== dialog) return;
        closePanel(dialog);
        configure(open);
      });
      item.innerHTML = icon(symbol);
      item.append(element("strong", label), element("span", note));
      dialog.append(item);
    }
    dialog.onkeydown = event => event.stopPropagation();
    dialog.oncancel = event => event.stopPropagation();
    ownPanel(dialog, () => {
      if (placementPanel === dialog) placementPanel = undefined;
    });
    modal.append(dialog);
    dialog.showModal();
  };
  tool("add").setAttribute("aria-haspopup", "dialog");

  function showStep(at?: TilePos) {
    if (!link) return;
    const step = link.step;
    bindFloor(step.floor);
    const instruction = (link.index + 1) + "/" + link.count + " · " + step.label + " on " + floor.name;
    part("trip-step").textContent = instruction;
    part("trip-step").title = instruction;
    part<HTMLButtonElement>("trip-back").disabled = !link.index;
    selected = undefined;
    cursor = at ?? step.floor.spawn;
    setMode("select");
    surface.reveal(cursor);
    canvas.focus();
  }

  function cancelLink() {
    if (!link) return;
    const start = link.options.from;
    linkMode();
    bindFloor(start);
    message("Connection canceled. The draft is unchanged.");
    canvas.focus();
  }

  function choosePoint(point: TilePos) {
    if (!doc || !link || link.plan !== doc.plan) return;
    try {
      const proposal = link.place(point);
      if (!proposal) return showStep();
      const { from, paired } = link.options;
      doc.apply(proposal);
      linkMode();
      sync(from.id);
      const entrance = items.find(i => i.layer === "portal" && i.index === from.portals.length);
      select(entrance, entrance);
      if (selected) surface.reveal(selected);
      message(paired ? "Return trip added. Undo removes both directions." : "One-way link added. Check the route back.");
      canvas.focus();
    } catch (error) { warn(error); }
  }
  part("trip-back").onclick = () => aiming ? stopAiming(true) : showStep(link?.back());
  part("trip-cancel").onclick = () => aiming ? stopAiming() : cancelLink();

  function manageFloors() {
    if (pending || editorBusy()) return;
    cancelGesture();
    setMode("select");
    const current = doc?.plan;
    const opened = openFloors(modal, current, current ? floor : undefined, {
      apply(next, id, note) {
        if (!doc || doc.plan !== current) throw new Error("The plan changed. Open Floors again.");
        doc.apply(next);
        sync(id);
        message(note);
      },
      replace(next) {
        if (doc?.plan !== current) throw new Error("The plan changed. Open Floors again.");
        const fresh = StudioDocument.unsaved(next);
        if (doc?.dirty && !confirm("Replace your unsaved edits with this local office?")) return false;
        generation++;
        doc = fresh;
        drafts.local(doc, "new");
        interrupted = false;
        sync();
        message("New local office. Save a draft or export a copy.");
        return true;
      },
      connect(options) {
        if (!doc || doc.plan !== current) return;
        const at = floor === options.from ? cursor : undefined;
        linkMode(new LinkPlacement(doc.plan, options));
        showStep(at);
      },
      inspect({ from, portal }) {
        if (!doc || doc.plan !== current) return;
        bindFloor(from);
        const index = from.portals.indexOf(portal);
        select(items.find(i => i.layer === "portal" && i.index === index), portal);
        surface.reveal(portal);
        drawer(true);
      },
    });
    floorPanel = opened;
    opened.addEventListener("close", () => {
      if (floorPanel === opened) floorPanel = undefined;
    }, { once: true });
  }
  tool("floors").onclick = manageFloors;
  part("new").onclick = manageFloors;

  function walk(dx: number, dy: number) {
    if (!preview) return;
    if (!preview.step(dx, dy)) {
      surface.reveal(preview.point);
      return message(preview.guidance("blocked"), true);
    }
    const crossed = preview.floor !== floor;
    if (crossed) bindFloor(preview.floor);
    message(preview.guidance(crossed ? "arrival" : "step"));
    draw();
  }

  function pickAt(point: TilePos) {
    if (wall) { wall.choose(point); return paintWall(); }
    if (aiming) {
      if (!doc || aiming.placement.plan !== doc.plan || aiming.placement.floor !== floor) return stopAiming();
      aimAt(point);
      try { acceptPlacement(aiming.placement.place(point)); } catch (error) { warn(error); }
      return;
    }
    if (link) return choosePoint(point);
    if (preview) return walk(point.x - preview.point.x, point.y - preview.point.y);
    if (!floor || point.x < 0 || point.y < 0 || point.x >= floor.width || point.y >= floor.height) return select();
    select(items.find(i => hits(i, point)), point);
  }

  function previewMove(item: Item, point: TilePos) {
    if (!doc || (drag?.item === item && ghost?.x === point.x && ghost.y === point.y)) return;
    if (drag?.item !== item) drag = { item, check: moveCheck(doc.plan, item, items) };
    ghost = shifted(item, point);
    blocked = drag.check(ghost);
  }

  const cancelGesture = bindPointer(surface, {
    mode() {
      if (wall) return wallPan ? "pan" : "draw";
      if (aiming?.placement.resize) return "draw";
      return preview || picking() ? "preview" : mode;
    },
    draw(origin, end, done) {
      if (wall) {
        wall.draw(origin, end, done);
        return paintWall();
      }
      if (!aiming?.placement.resize) return;
      const box = rectangle(origin, end);
      const inside = box.x >= 0 && box.y >= 0 && box.x + box.w <= floor.width && box.y + box.h <= floor.height;
      if (done && inside) return stopAiming(true, box);
      aiming.point = undefined;
      if (done) {
        aimAt(origin);
        message("Draw both corners on this floor.", true);
        return;
      }
      aiming.preview = aiming.placement.resize(box);
      const { problem } = aiming.preview;
      message(box.w + " × " + box.h + " · " + (problem ?? "Release to review."), !!problem);
      draw();
    },
    hit(point) {
      if (mode === "place") return selected;
      const top = items.find(i => hits(i, point));
      if (selected && hits(selected, point) && (selected.layer !== "area" || selected === top)) return selected;
      return top?.layer !== "area" ? top : undefined;
    },
    highlight(point) {
      if (point?.x === hoverTile?.x && point?.y === hoverTile?.y) return;
      hoverTile = point;
      const next = point && items.find(item => hits(item, point));
      if (next !== hovered) {
        hovered = next;
        draw();
      }
    },
    hover(point, item) {
      if (wall) {
        if (!wallPan && wall.hover(point)) paintWall();
        return;
      }
      if (aiming) return aimAt(point);
      if (link && point.x >= 0 && point.y >= 0 && point.x < floor.width && point.y < floor.height) {
        cursor = point;
        draw();
      }
      if (!item) return;
      previewMove(item, point);
      message(blocked ?? "Release or tap to place " + item.label + ".", !!blocked);
      draw();
    },
    select: pickAt,
    drop: change,
    cancel: () => {
      if (wall) {
        wall.cancelDrag();
        paintWall();
      } else if (aiming) {
        aiming.point = undefined;
        aimAt(aiming.placement.start);
      } else setMode("select");
    },
  });

  function togglePreview() {
    if (!doc || picking()) return;
    closeMenus();
    if (!preview && problems.length) {
      message("Fix layout issues before walking the draft.", true);
      checks.click();
      return;
    }
    cancelGesture();
    preview = preview ? undefined : new PreviewWalk(doc.plan, floor);
    const active = !!preview;
    modal.classList.toggle("ms-preview", active);
    find(".ms-pad").hidden = !active;
    compare.disabled = active || drafts.retained;
    updatePicture();
    // Long destination names can wrap below the visible directions.
    if (active) hint.tabIndex = 0;
    else hint.removeAttribute("tabindex");
    for (const name of ["drafts", "import", "export", "floors", "add", "walls"]) tool(name).disabled = active;
    const label = active ? "Exit preview" : "Preview";
    const toggle = tool("preview");
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    toggle.querySelector("span")!.textContent = label;
    toggle.setAttribute("aria-pressed", String(active));
    drawer(false);
    setMode("select");
    if (!active) bindFloor(floor);
    surface.fit();
    canvas.focus();
  }

  function history(redo: boolean) {
    if (!doc || preview || picking() || !(redo ? doc.canRedo : doc.canUndo)) return;
    if (redo) doc.redo(); else doc.undo();
    sync(floor.id);
    message(redo ? "Edit restored." : "Edit undone.");
  }

  async function load() {
    if (pending || doc || destroyed) return;
    const controller = pending = new AbortController();
    const request = ++generation;
    part("loading").textContent = "Loading office…";
    part("retry").hidden = true;
    part("new").hidden = true;
    try {
      const raw = await storage.active(controller.signal);
      if (!destroyed && generation === request) {
        doc = drafts.live(raw);
        sync();
      }
    } catch (error) {
      if (!controller.signal.aborted && generation === request && !destroyed) {
        warn(error instanceof UnsupportedPlanField ? error : new Error("Office unavailable. Retry or import a JSON file."));
      }
    } finally {
      if (pending === controller) pending = undefined;
    }
  }

  function leave(e: BeforeUnloadEvent) {
    if (!doc?.dirty) return;
    e.preventDefault();
    e.returnValue = true;
  }

  upload.onchange = async () => {
    const file = upload.files?.[0];
    upload.value = "";
    if (!file || editorBusy()) return;
    const current = doc?.plan;
    const epoch = ++generation;
    // A local import may supersede the initial active-plan fetch.
    pending?.abort();
    pending = undefined;
    try {
      if (file.size > LAYOUT_LIMITS.bytes) throw new Error("Choose a file up to 4 MiB.");
      const text = await file.text();
      if (editorBusy() || doc?.plan !== current || epoch !== generation) return;
      const next = new StudioDocument(readPlanFile(text));
      if (doc?.dirty && !confirm("Replace your unsaved edits with this file?")) return;
      doc = next;
      drafts.local(doc, "file");
      interrupted = false;
      sync();
      message("Imported a local copy. The live office is unchanged.");
    } catch (error) { if (epoch === generation) warn(error); }
  };
  tool("import").onclick = () => { closeMenus(true); upload.click(); };
  function exportCopy(): MapDownloadResult {
    const current = doc;
    return current ? requestMapDownload(() => current.export()) : "preparation-failed";
  }
  tool("export").onclick = () => {
    if (!modal.open || destroyed || preview || !doc) return;
    closeMenus(true);
    const current = doc;
    const result = exportCopy();
    if (destroyed || !modal.open || current !== doc) return;
    fileMessage(exportFeedback[result], result !== "requested");
  };

  function fileMessage(text: string, failed = false) {
    // Requesting a local file does not confirm a previous save or publication.
    const warning = publisher.unconfirmed ? " Publication unconfirmed." : interrupted ? " Save unconfirmed." : "";
    const alert = failed || !!warning;
    message(text + warning, alert);
    // In the shortest scrollable layout the File button and footer cannot
    // fit together. Mirror this one result visually, with one live region.
    fileResult.textContent = hint.textContent;
    fileResult.classList.toggle("ms-alert", alert);
    hint.scrollTop = 0;
  }

  function updatePicture() {
    picture.disabled = !!pictureAttempt || !doc || !!preview || picking() || drafts.retained;
    picture.setAttribute("aria-busy", String(!!pictureAttempt));
  }

  picture.onclick = async () => {
    if (pictureAttempt || !doc || editorBusy() || drafts.busy || drafts.retained) return;
    const owner = doc, plan = doc.plan, target = floor, epoch = generation;
    const admission = room?.current, lease = guard?.lifetime();
    const attempt = pictureAttempt = { retired: false };
    function current() {
      if (destroyed || !modal.isConnected || pictureAttempt !== attempt) return false;
      try {
        guard?.check();
        return !attempt.retired && epoch === generation && !editorBusy() &&
          !drafts.busy && !drafts.retained && doc === owner && doc.plan === plan && floor === target &&
          (!room || (!!admission && room.current === admission)) &&
          (!guard || (lease === guard.lifetime() && !lease.aborted));
      } catch { return false; }
    }
    closeMenus(true);
    updatePicture();
    fileMessage("Preparing floor picture…");
    const notice = hint.textContent;
    const result = await requestFloorPicture(target, texture, current);
    pictureAttempt = undefined;
    if (destroyed) return;
    updatePicture();
    if (modal.open && hint.textContent === notice) {
      fileMessage(pictureFeedback[result], result !== "requested");
    }
  };

  function manageDrafts() {
    if (pending || editorBusy()) return;
    closeMenus(true);
    generation++;
    cancelGesture();
    setMode("select");
    const opened = openDrafts(modal, storage, drafts, publisher, {
      texture,
      exportCopy,
      published: note => message(note),
      accept(next, note) {
        interrupted = false;
        const same = doc === next;
        doc = next;
        sync(same ? floor.id : undefined, same && selected ? itemKey(selected) : undefined);
        message(note);
      },
      closed(uncertain) {
        if (draftPanel !== opened) return;
        draftPanel = undefined;
        if (uncertain) interrupted = true;
        if (publisher.unconfirmed) message("Publication unconfirmed. Check the live version in Drafts.", true);
        else if (interrupted) message("Save unconfirmed. Export a copy and check the latest draft before saving again.", true);
      },
    });
    draftPanel = opened;
  }
  tool("drafts").onclick = manageDrafts;
  tool("drafts").setAttribute("aria-haspopup", "dialog");

  picker.onchange = () => {
    if (picking()) return;
    const next = doc && floorById(doc.plan, picker.value);
    if (next) goTo(next);
  };
  inventory.onchange = () => {
    if (picking()) return;
    const item = objects.get(inventory.value);
    select(item, item);
    if (item) surface.reveal(item);
  };
  compare.onclick = () => {
    if (!doc || drafts.retained || editorBusy()) return;
    const source = doc.plan;
    generation++;
    cancelGesture();
    closeMenus();
    setMode("select");
    compare.focus();
    const opened = review = openComparison(modal, source, floor.id, { texture, storage }, selected => {
      if (doc?.plan !== source || !modal.open) return;
      goTo(selected);
      drawer(false);
      surface.fit();
      canvas.focus();
    });
    opened.addEventListener("close", () => { if (review === opened) review = undefined; }, { once: true });
  };
  guides.onchange = e => {
    const input = e.target as HTMLInputElement;
    if (input.checked) visible.add(input.value as Guide);
    else visible.delete(input.value as Guide);
    draw();
  };
  tool("select").onclick = () => setMode("select");
  tool("pan").onclick = () => setMode("pan");
  tool("undo").onclick = () => history(false);
  tool("redo").onclick = () => history(true);
  tool("fit").onclick = () => surface.fit();
  tool("minus").onclick = () => surface.zoom(false);
  tool("plus").onclick = () => surface.zoom(true);
  tool("preview").onclick = togglePreview;
  part("retry").onclick = () => void load();
  for (const [key, delta] of Object.entries(directions)) {
    tool(key.slice(5).toLowerCase()).onclick = () => walk(...delta);
  }
  checks.onclick = () => {
    drawer(true);
    const first = part("problems").querySelector("button");
    first?.focus();
  };

  // An Enter held on a check may start repeating on the newly focused plan.
  let enterFromCheck = false;
  modal.onkeyup = e => { if (e.key === "Enter") enterFromCheck = false; };
  modal.onkeydown = e => {
    // Keep keyboard controls, form input and shortcuts out of Phaser and the HUD.
    e.stopPropagation();
    if (e.key === "Enter") {
      if (!e.repeat) enterFromCheck = e.target instanceof HTMLButtonElement && part("problems").contains(e.target);
      else if (enterFromCheck && (e.target === canvas || e.target === checks)) {
        e.preventDefault();
        return;
      }
    }
    if (e.key === "Tab") {
      const stops = Array.from(modal.querySelectorAll<HTMLElement>(
        "button:enabled, select:enabled, input:enabled, summary, [tabindex='0']",
      )).filter(node => node.getClientRects().length);
      const first = stops[0], last = stops.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (closeMenus(true)) return;
      if (wall) cancelWall();
      else if (aiming) stopAiming();
      else if (link) cancelLink();
      else if (cancelGesture() || mode === "place") setMode("select");
      else if (preview) togglePreview();
      else if (modal.classList.contains("ms-expanded") && part("drawer").getClientRects().length) {
        drawer(false);
        part("drawer").focus();
      }
      else handle.close();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      manageDrafts();
      return;
    }
    if (!doc || e.target === hint || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (key === "z" || key === "y")) {
      e.preventDefault();
      history(key === "y" || e.shiftKey);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (Object.hasOwn(directions, e.key) && (e.target === canvas || preview)) {
      e.preventDefault();
      const [dx, dy] = directions[e.key];
      if (preview) return walk(dx, dy);
      const p = wall?.cursor ?? aiming?.point ?? ghost ?? (mode === "place" ? selected : cursor) ?? floor.spawn;
      const next = { x: Math.max(0, Math.min(floor.width - 1, p.x + dx)),
        y: Math.max(0, Math.min(floor.height - 1, p.y + dy)) };
      if (wall) {
        wall.hover(next, true);
        paintWall();
      } else if (aiming) {
        aimAt(next);
      } else if (link) {
        cursor = next;
        draw();
      } else if (mode === "place" && selected) {
        previewMove(selected, next);
        message(blocked ?? "Enter to place. Escape cancels.", !!blocked);
        draw();
      } else {
        select(undefined, next);
      }
      surface.reveal(next);
      return;
    }
    if (!link && e.target === canvas && (key === "+" || key === "-" || key === "0")) {
      e.preventDefault();
      if (key === "0") surface.fit();
      else surface.zoom(key === "+");
      return;
    }
    if (preview) return;
    if (picking()) {
      if (e.target === canvas && e.key === "Enter" && !e.repeat) {
        e.preventDefault();
        if (!aiming || aiming.point) pickAt(wall?.cursor ?? aiming?.point ?? cursor ?? floor.spawn);
      }
      return;
    }
    if (e.key === "Delete" && selected && selected.layer !== "spawn") {
      e.preventDefault();
      change(selected, null);
    }
    if (e.target !== canvas) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (mode === "place" && selected) change(selected, ghost ?? selected);
      else pickAt(cursor ?? floor.spawn);
    }
    if (key === "m" && selected) setMode("place");
  };

  // Teardown is best effort per resource. A failed cleanup must not strand
  // an input lock, leave a modal up or interrupt the room's leave callback.
  function release(dispose: () => void) {
    try { dispose(); } catch { /* Continue with the remaining resources. */ }
  }

  function closePanels() {
    const children = [shortcuts, review, floorPanel, placementPanel];
    shortcuts = review = floorPanel = placementPanel = undefined;
    const currentDrafts = draftPanel;
    for (const panel of children) {
      if (panel) release(() => closePanel(panel));
    }
    if (currentDrafts) release(currentDrafts.close);
  }

  function closeShell() {
    if (!modal.open) return;
    try { modal.close(); }
    catch {
      // Remove a failed native modal from the top layer. A matching owner
      // can still deliberately reopen this document after a compatible rejoin.
      modal.remove();
      modal.removeAttribute("open");
    }
    release(() => options.onOpenChange(false));
  }

  const handle: MapStudioHandle = {
    get isOpen() { return modal.open; },
    get dirty() { return doc?.dirty ?? false; },
    exportCopy,
    refreshArtwork() { if (modal.open) surface.refreshArtwork(); },
    open() {
      if (destroyed || modal.open) return;
      if (!modal.parentNode) parent.append(modal);
      modal.showModal();
      options.onOpenChange(true);
      if (!doc) void load();
      else {
        updateOrigin();
        surface.setFloor(floor, true);
      }
      if (drafts.retained) message("Previous office copy. Open Drafts to export it or switch to the current office.", true);
      else if (publisher.unconfirmed) message("Publication unconfirmed. Check the live version in Drafts.", true);
      else if (interrupted) message("Save unconfirmed. Check the latest draft before saving again.", true);
      canvas.focus();
    },
    close() {
      if (!modal.open) return;
      generation++;
      closePanels();
      if (!doc) {
        release(() => pending?.abort());
        pending = undefined;
      }
      // Closing retains the local document. Clear transient tools before hiding.
      release(() => {
        if (wall) finishWall();
        if (aiming) stopAiming();
        if (link) cancelLink();
        cancelGesture();
        if (preview) togglePreview();
        closeMenus();
        drawer(false);
        setMode("select");
      });
      closeShell();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      generation++;
      window.removeEventListener("beforeunload", leave);
      // No redraw or reset needed when the whole document is retiring.
      closePanels();
      release(() => wallBar?.destroy());
      closeShell();
      modal.remove();
      release(() => pending?.abort());
      release(() => drafts.cancel());
      release(() => cancelAnimationFrame(artFrame));
      release(() => localArt?.destroy());
      release(() => surface.destroy());
    },
  };
  tool("close").onclick = handle.close;
  modal.oncancel = e => { e.preventDefault(); handle.close(); };
  modal.classList.add("ms-loading");
  tool("undo").disabled = tool("redo").disabled = tool("export").disabled = picture.disabled = tool("preview").disabled = true;
  checks.disabled = picker.disabled = tool("walls").disabled = tool("add").disabled = tool("floors").disabled = true;
  return handle;
}
