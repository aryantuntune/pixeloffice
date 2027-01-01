import type { Floor, Portal, TilePos } from "@pixeloffice/shared";
import type { Item } from "./items";
import { entryFor, isLooseKind } from "./furniture-catalog";
import { spotsFor } from "./rooms";

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(text: string, run: () => void) {
  const node = element("button", text);
  node.type = "button";
  node.onclick = run;
  return node;
}

export type PositionResult = "retained" | "retired" | undefined;

interface Actions {
  sample(canvas: HTMLCanvasElement, item: Item): void;
  destinationName(portal: Portal): string | undefined;
  useDestinationName?(): boolean;
  pick(item: Item): void;
  inventory: HTMLSelectElement;
  apply(point: TilePos | null): PositionResult;
  place(): void;
  furniture(item: Item, edit?: boolean): void;
  room(item: Item, spot?: boolean): void;
  desk(item: Item, edit: boolean): void;
  seatCount: number;
}

// A move refreshes the floor, the selection and finally the position form.
// Capture only this submission, never a focus preference for a future render.
function positionFocus(panel: HTMLElement, form: HTMLFormElement) {
  const source = document.activeElement;
  if (!(source instanceof HTMLInputElement || source instanceof HTMLButtonElement) || source.form !== form) return;
  const name = source.name;
  const panes = [panel.closest<HTMLElement>("#ms-panel")!, panel.closest<HTMLElement>("aside")!];
  const offsets = panes.map(pane => pane.scrollTop);
  return (result: PositionResult, inventory: HTMLSelectElement) => {
    if (!result || source.isConnected || document.activeElement !== document.body) return;
    const target = result === "retired" ? inventory : panel.querySelector("form")?.elements.namedItem(name);
    if (!(target instanceof HTMLElement) || !target.isConnected || target.matches(":disabled") ||
      target.closest("[hidden], [inert]") ||
      target.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return;
    target.focus({ preventScroll: true });
    // The neutral picker is outside the old form's scrollport. Keep the
    // reset scroll positions of the newly visible floor summary.
    if (result === "retired" || document.activeElement !== target) return;

    // A different pane scrolls on compact screens. Preserve each position
    // unless the new measurements would clip the control or its outline.
    const style = getComputedStyle(target);
    const gap = Math.max(0, (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0));
    panes.forEach((pane, i) => { pane.scrollTop = offsets[i]; });
    for (const pane of panes) {
      if (pane.scrollHeight <= pane.clientHeight) continue;
      const box = target.getBoundingClientRect();
      const top = pane.getBoundingClientRect().top + pane.clientTop;
      const bottom = top + pane.clientHeight;
      if (box.top - gap < top) pane.scrollTop += Math.floor(box.top - gap - top);
      else if (box.bottom + gap > bottom) pane.scrollTop += Math.ceil(box.bottom + gap - bottom);
    }
  };
}

export function inspect(
  panel: HTMLElement, floor: Floor, layers: { item: Item; label: string }[], selected: Item | undefined, actions: Actions,
) {
  panel.replaceChildren();
  if (!selected) {
    const summary = element("dl");
    for (const [label, count] of [
      ["Desks", floor.desks.length], ["Usable seats", actions.seatCount], ["Rooms & areas", floor.areas.length],
      ["Furniture", floor.furniture.length], ["Floor links", floor.portals.length],
    ] as const) {
      summary.append(element("dt", label), element("dd", String(count)));
    }
    const legend = element("div");
    legend.className = "ms-legend";
    legend.append(element("span", "Arrival point"), element("span", "Floor link"));
    panel.append(element("h2", floor.name), summary, legend);
    return;
  }

  const { layer, label, x, y, w, h, seat, index } = selected;
  const desc = selected.obstacle ? "Blocks movement" : layer === "area" ? "Room boundary" : "Walkable";
  const heading = element("div");
  heading.className = "ms-selection";
  const detail = element("div");
  detail.append(element("h2", label), element("p", w + " × " + h + " tiles · " + desc));
  if (selected.artwork.length || layer === "area" || layer === "wall") {
    const sample = element("canvas");
    sample.setAttribute("aria-hidden", "true");
    actions.sample(sample, selected);
    heading.append(sample);
  }
  heading.append(detail);
  panel.append(heading);
  if (seat) {
    const desk = element("div");
    desk.className = "ms-row ms-desk-actions";
    desk.append(button("Edit desk", () => actions.desk(selected, true)),
      button("Copy desks", () => actions.desk(selected, false)));
    panel.append(element("p", "Seat at " + seat.x + ", " + seat.y + " moves with this desk."), desk);
  }
  if (layer === "area") panel.append(element("p", "Moves the boundary and named spots. Furniture and walls stay in place."));
  if (layer === "portal") {
    const p = floor.portals[index];
    const to = actions.destinationName(p);
    panel.append(element("p", "To " + (to ?? "Missing floor") + " at " + p.toX + ", " + p.toY));
    const useName = actions.useDestinationName;
    if (p.label !== undefined && to && useName) {
      const row = element("div");
      row.className = "ms-row";
      const reset = button("Use destination name", () => {
        if (!reset.isConnected || !panel.contains(reset)) return;
        const focused = document.activeElement === reset;
        if (useName() && focused && !reset.isConnected && document.activeElement === document.body) {
          actions.inventory.focus();
        }
      });
      reset.title = "Replace this saved caption in the draft. Undo restores it.";
      row.append(reset);
      panel.append(row);
    }
  }

  const location = element("div");
  location.className = "ms-position";
  const form = element("form");
  form.setAttribute("aria-label", "Tile position");
  function coordinate(axis: string, current: number, limit: number) {
    const field = element("label", axis);
    const input = element("input");
    input.type = "number";
    input.name = axis;
    input.required = true;
    input.min = "0";
    input.max = String(limit);
    input.value = String(current);
    input.inputMode = "numeric";
    field.append(input);
    form.append(field);
    return input;
  }
  const cx = coordinate("X", x, floor.width - w);
  const cy = coordinate("Y", y, floor.height - h);
  const apply = element("button", "Apply");
  apply.name = "apply";
  form.append(apply);
  form.onsubmit = e => {
    e.preventDefault();
    if (!form.isConnected || !panel.contains(form)) return;
    const restore = positionFocus(panel, form);
    const result = actions.apply({ x: cx.valueAsNumber, y: cy.valueAsNumber });
    restore?.(result, actions.inventory);
  };
  if (layer === "furniture") {
    const { kind } = floor.furniture[index];
    if (isLooseKind(kind)) {
      const entry = entryFor(kind);
      const controls = element("div");
      controls.className = "ms-row";
      controls.append(button("Copy item", () => actions.furniture(selected)));
      if (entry.resizable || kind === "beanbag") controls.append(button("Edit item", () => actions.furniture(selected, true)));
      panel.append(controls);
      if (entry.hint) panel.append(element("p", entry.hint));
    }
  }
  if (layer === "area") {
    const area = floor.areas[index];
    const count = spotsFor(floor, area.name).length;
    const controls = element("div");
    controls.className = "ms-row";
    controls.append(button("Edit area", () => actions.room(selected)));
    if (area.type !== "DEPARTMENT") controls.append(button("Add spot", () => actions.room(selected, true)));
    if (count || area.type !== "DEPARTMENT") {
      panel.append(element("p", count + (count === 1 ? " spot" : " spots") +
        (area.type === "MEETING_ROOM" ? " for scheduling." : " for arrivals.")));
    }
    panel.append(controls);
  }
  const move = button("Move on map", actions.place);
  move.title = "Move on map (M on the plan)";
  location.append(element("h3", "Tile position"), form, move);
  panel.append(location);
  if (layers.length > 1) {
    const list = element("div");
    list.className = "ms-layers";
    list.append(element("h3", "Layers here"));
    for (const { item, label } of layers) {
      const pick = button(label, () => actions.pick(item));
      pick.setAttribute("aria-pressed", String(selected === item));
      list.append(pick);
    }
    panel.append(list);
  }
  if (layer !== "spawn") {
    const remove = button("Delete", () => actions.apply(null));
    remove.className = "ms-remove";
    remove.title = "Delete " + label;
    panel.append(remove);
  }
}
