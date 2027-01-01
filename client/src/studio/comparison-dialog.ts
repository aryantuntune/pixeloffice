import { closePanel, ownPanel } from "./panel-lifetime";
import type { BuildingJSON, Floor } from "@pixeloffice/shared";
import type { DraftStore } from "./drafts";
import { ComparisonRequest, type FieldChange, type FloorChange, type LayerChange, type PlanComparison } from "./comparison";
import { drawComparison } from "./comparison-picture";
import { button, element } from "./inspector";
import type { Sprite } from "./surface";
import "../ui/layout-review.css";

function group(name: string, ...children: HTMLElement[]) {
  const box = element("div");
  box.className = "ms-review-" + name;
  box.append(...children);
  return box;
}

function fields(rows: FieldChange[]) {
  const box = group("fields");
  for (const { label, live, draft } of rows) {
    box.append(element("strong", label), element("span", live), element("span", "→"), element("span", draft));
  }
  return box;
}

function picture(change: FloorChange, side: "live" | "draft", sprite: Sprite) {
  const floor = change[side];
  const label = element("strong", side === "live" ? "Live" : "Draft");
  const frame = group("picture");
  const caption = group("caption", label);
  const card = group("card", caption, frame);
  card.dataset.side = side;
  if (floor) {
    caption.append(element("span", floor.width + " × " + floor.height));
    const canvas = element("canvas");
    if (drawComparison(canvas, change, side, sprite)) {
      canvas.setAttribute("aria-label", label.textContent + " floor plan for " + floor.name);
      frame.append(canvas);
    } else {
      canvas.width = 0;
      frame.append(group("unavailable", element("b", "Floor picture unavailable"),
        element("span", "Text changes are still available.")));
    }
    card.append(element("span", floor.name + " · " + floor.desks.length + (floor.desks.length === 1 ? " desk" : " desks")));
  } else {
    frame.append(element("span", side === "live" ? "New floor" : "Floor removed"));
  }
  return card;
}

function layerDetails(layer: LayerChange) {
  const detail = element("details");
  const summary = element("summary");
  const changes = [];
  if (layer.removed.length) changes.push("−" + layer.removed.length);
  if (layer.added.length) changes.push("+" + layer.added.length);
  const orderChanges = layer.orderChanges ?? [];
  if (orderChanges.length) changes.push(orderChanges.length + " reordered");
  if (layer.orderAmbiguity) changes.push(layer.orderAmbiguity === "changed" ? "Order changed (ambiguous)" : "Order uncertain");
  const label = layer.label === "Collision" ? "Blocked tile ranges" : layer.label;
  summary.append(element("strong", label), element("span", changes.join("  ")));
  const entries = group("items");
  const pageSize = 10;
  const placements = layer.removed.length + layer.added.length;
  const total = placements + orderChanges.length;
  let start = 0;
  const previous = button("Previous", () => turn(-1));
  const next = button("Next", () => turn(1));
  const range = element("span");
  range.setAttribute("role", "status");
  const nav = group("nav", previous, range, next);
  function turn(direction: -1 | 1) {
    show(start + direction * pageSize);
    if (previous.disabled || next.disabled) (previous.disabled ? next : previous).focus({ preventScroll: true });
    nav.scrollIntoView({ block: "start" });
  }
  function show(offset: number) {
    entries.replaceChildren();
    start = offset;
    const end = Math.min(total, start + pageSize);
    for (let i = start; i < end; i++) {
      if (i >= placements) {
        const order = orderChanges[i - placements];
        const text = order.live.text === order.draft.text ? order.draft.text : order.live.text + " → " + order.draft.text;
        const positions = "Live position " + order.livePosition + " → Draft position " + order.draftPosition;
        entries.append(group("item", element("strong", "Reordered"), element("span", text + " · " + positions)));
      } else {
        const removed = i < layer.removed.length;
        const item = removed ? layer.removed[i] : layer.added[i - layer.removed.length];
        const row = group("item", element("strong", removed ? "Removed" : "Added"), element("span", item.text));
        row.dataset.side = removed ? "live" : "draft";
        entries.append(row);
      }
    }
    previous.disabled = start === 0;
    next.disabled = end === total;
    range.textContent = (start + 1) + "–" + end + " of " + total;
  }
  detail.append(summary);
  if (orderChanges.length) detail.append(element("p",
    "These retained items changed relative order. Positions refer to the whole layer; affected items are marked on both plans."));
  if (layer.orderAmbiguity) detail.append(element("p", layer.orderAmbiguity === "changed"
    ? "Some retained values changed relative order, but identical additions or removals make exact positions ambiguous."
    : "Identical additions and removals make further order changes uncertain. Their exact positions cannot be inferred."));
  if (total > pageSize) detail.append(nav);
  detail.append(entries);
  detail.ontoggle = () => {
    if (!detail.open) return entries.replaceChildren();
    show(start);
    if (total) summary.scrollIntoView({ block: "start" });
  };
  return detail;
}

function removePictures(parent: HTMLElement) {
  parent.querySelectorAll("canvas").forEach(canvas => { canvas.width = 0; });
  parent.replaceChildren();
}

export function renderComparison(parent: HTMLElement, comparison: PlanComparison, floorId: string,
  sprite: Sprite, inspect: (floor: Floor) => void) {
  const { floors, fields: settings } = comparison;
  removePictures(parent);
  if (!floors.length && !settings.length) {
    parent.append(element("h3", "No layout changes"), element("p", "Your draft matches the live office at this revision."));
    return;
  }
  if (settings.length) parent.append(fields(settings));
  if (!floors.length) return;
  const counts = ["Removed", "Added", "Changed"].flatMap(state => {
    const count = floors.filter(f => f.state === state).length;
    return count ? [count + " " + state.toLowerCase()] : [];
  });
  parent.append(element("h3", "Floors · " + counts.join(" · ")));
  const selector = element("select");
  selector.setAttribute("aria-label", "Compare floor");
  for (const change of floors) {
    const floor = (change.draft ?? change.live)!;
    selector.add(new Option(change.state + " · " + floor.index + " · " + floor.name, change.id));
  }
  if (floors.some(f => f.id === floorId)) selector.value = floorId;
  const selected = () => floors[selector.selectedIndex];
  const edit = button("Show in plan", () => {
    const floor = selected().draft;
    if (floor) inspect(floor);
  });
  const stage = group("selected");
  function draw() {
    removePictures(stage);
    const change = selected();
    edit.disabled = !change.draft;
    stage.append(group("identity", element("span", "Floor ID · " + change.id)));
    if (change.fields.length) stage.append(fields(change.fields));
    stage.append(group("plans", picture(change, "live", sprite), picture(change, "draft", sprite)));
    if (change.layers.length) {
      const layers = group("layers", ...change.layers.map(layerDetails));
      stage.append(layers);
    }
  }
  selector.onchange = draw;
  parent.append(group("picker", selector, edit), stage);
  draw();
}

/** A private read-only snapshot. Returning to the plan keeps the current
 * editor, revision, selection and history unless the user explicitly jumps. */
export function openComparison(parent: HTMLDialogElement, plan: BuildingJSON, floorId: string,
  options: { texture: Sprite; storage: Pick<DraftStore, "active"> }, inspect: (floor: Floor) => void) {
  const dialog = element("dialog");
  dialog.className = "ms-review";
  dialog.setAttribute("aria-labelledby", "ms-review-title");
  const title = element("h2", "Compare with live");
  title.id = "ms-review-title";
  const close = button("Close", () => closePanel(dialog));
  const request = new ComparisonRequest(signal => options.storage.active(signal));
  const status = element("span");
  status.setAttribute("role", "status");
  const body = group("body");
  const refresh = element("button", "Refresh");
  refresh.type = "button";
  let reading = false;
  let busyPress = false;
  const current = () => dialog.open && dialog.isConnected && parent.open;

  // Space and pointer clicks can finish after a read settles. Check the
  // press as well as the activation. Keyboard and AT clicks stand alone.
  refresh.onkeydown = event => {
    if ((reading || event.repeat) && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  };
  refresh.addEventListener("pointerdown", event => {
    busyPress = reading;
    if (reading && document.activeElement === refresh) event.preventDefault();
  });
  refresh.onclick = event => {
    if (!(event.detail > 0 && busyPress)) void load();
  };
  dialog.append(group("header", title, close), group("status", status, refresh), body);
  parent.append(dialog);
  dialog.onkeydown = event => event.stopPropagation();
  dialog.oncancel = event => event.stopPropagation();
  ownPanel(dialog, () => request.cancel(), () => removePictures(body));

  async function load() {
    if (reading || !current()) return;
    reading = true;
    refresh.setAttribute("aria-disabled", "true");
    const selected = body.querySelector("select")?.value ?? floorId;
    removePictures(body);
    dialog.scrollTop = 0;
    status.textContent = "Reading the live office…";
    try {
      const result = await request.run(plan);
      if (!result || !current()) return;
      status.textContent = "Live revision " + result.revision + " → Your draft";
      renderComparison(body, result.changes, selected, options.texture, floor => {
        if (!current()) return;
        closePanel(dialog);
        inspect(floor);
      });
    } catch {
      if (!current()) return;
      removePictures(body);
      status.textContent = "Couldn’t compare with the live office.";
      body.append(element("p", "Your draft is unchanged. Check your connection and try again."));
    } finally {
      if (current()) {
        reading = false;
        refresh.removeAttribute("aria-disabled");
      }
    }
  }
  dialog.showModal();
  void load();
  return dialog;
}
