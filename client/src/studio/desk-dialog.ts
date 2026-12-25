import { DEPARTMENTS, TILE, type BuildingJSON, type Floor, type TilePos } from "@pixeloffice/shared";
import { paintFurniture } from "../game/furniture-art";
import { adjustDesk, deskDefaults, deskFootprint, DeskRow, SEAT_POSITIONS, workstation, type DeskOptions } from "./desks";
import { dimension, field, row, selectField } from "./form";
import { element } from "./inspector";
import { itemKey, type Item } from "./items";
import { openPlacementDialog, type PlacementActions } from "./placement-dialog";

export function openDesks(
  parent: HTMLDialogElement, plan: BuildingJSON, floor: Floor, origin: TilePos, actions: PlacementActions,
  source?: Item, edit = false,
) {
  const current = deskDefaults(source && floor.desks[source.index]);
  const department = selectField(Object.fromEntries(DEPARTMENTS.map(d => [d, d])), current.department);
  const seat = selectField(Object.fromEntries(Object.entries(SEAT_POSITIONS).map(([id, v]) => [id, v.label])), current.seat);
  const amount = dimension(current.count);
  const axis = selectField({ across: "Across", down: "Down" }, current.axis);
  const gap = dimension(current.gap, 0);
  const spacing = row(field("Direction", axis), field("Gap in tiles", gap));
  const sample = element("canvas");
  sample.setAttribute("aria-hidden", "true");
  const details = element("div");
  const size = element("strong");
  details.append(size, element("p", "Each desk blocks two tiles. The seat stays walkable."));
  const visual = row(sample, details);
  visual.classList.add("ms-sample");
  const fields: HTMLElement[] = [visual, row(field("Team", department), field("Seat position", seat))];
  if (!edit) {
    fields.push(field("Number of desks", amount), spacing,
      element("p", "Choose the left tile of the first desk. The gap starts after the chair."));
  }

  const read = (): DeskOptions => ({
    department: department.value as DeskOptions["department"], seat: seat.value as DeskOptions["seat"],
    axis: axis.value as DeskOptions["axis"], count: amount.valueAsNumber, gap: amount.valueAsNumber === 1 ? 0 : gap.valueAsNumber,
  });
  function update() {
    const options = read();
    spacing.hidden = gap.disabled = axis.disabled = options.count === 1;
    size.textContent = "Check row size";
    const { w, h, width, height, left, top } = deskFootprint(options);
    size.textContent = width + " × " + height + " tiles · " + options.count + (options.count === 1 ? " seat" : " seats");
    sample.width = w * TILE;
    sample.height = h * TILE;
    const ctx = sample.getContext("2d");
    if (ctx) for (const part of workstation(options.department, options.seat, -left, -top).furniture) {
      ctx.setTransform(1, 0, 0, 1, part.x * TILE, part.y * TILE);
      paintFurniture(ctx, part.kind, part.w, part.h);
    }
  }
  return openPlacementDialog(parent, {
    title: edit ? "Edit desk" : source ? "Copy desks" : "Add desks",
    floor, origin, fields, update,
    place: edit ? undefined : () => new DeskRow(plan, floor, read()),
    edit: edit && source ? () => {
      const { department, seat } = read();
      const next = adjustDesk(plan, source, department, seat);
      return { plan: next, selection: itemKey(source), message: next === plan ? "Desk unchanged." : "Desk updated." };
    } : undefined,
  }, actions);
}
