import type { Floor, TilePos } from "@pixeloffice/shared";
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

interface Actions {
  destinationName(id: string): string;
  pick(item: Item): void;
  apply(point: TilePos | null): void;
  place(): void;
  furniture(item: Item, edit?: boolean): void;
  room(item: Item, spot?: boolean): void;
  desk(item: Item, edit: boolean): void;
  seatCount: number;
}

export function inspect(
  panel: HTMLElement, floor: Floor, layers: Item[], selected: Item | undefined, actions: Actions,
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
    panel.append(element("h2", floor.name), summary, legend, element("p",
      "Select an item on the plan or in the list. Drag to move it, or enter exact coordinates."));
    return;
  }

  const { layer, label, x, y, w, h, seat, index } = selected;
  const desc = selected.obstacle ? "Blocks movement" : layer === "area" ? "Room boundary" : "Walkable";
  panel.append(element("h2", label), element("p", w + " × " + h + " tiles · " + desc));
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
    panel.append(element("p", "To " + actions.destinationName(p.toFloorId) + " at " + p.toX + ", " + p.toY));
  }

  const form = element("form");
  function coordinate(axis: string, current: number, limit: number) {
    const field = element("label", axis);
    const input = element("input");
    input.type = "number";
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
  form.append(element("button", "Apply"));
  form.onsubmit = e => {
    e.preventDefault();
    actions.apply({ x: cx.valueAsNumber, y: cy.valueAsNumber });
  };
  const row = element("div");
  row.className = "ms-row";
  row.append(button("Move on map", actions.place));
  if (layer !== "spawn") {
    const remove = button("Delete", () => actions.apply(null));
    remove.className = "ms-remove";
    row.append(remove);
  }
  panel.append(form, row);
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
  if (layers.length > 1) {
    const list = element("div");
    list.className = "ms-layers";
    list.append(element("h3", "Layers here"));
    for (const item of layers) {
      const pick = button(item.label, () => actions.pick(item));
      pick.setAttribute("aria-pressed", String(selected === item));
      list.append(pick);
    }
    panel.append(list);
  }
}
