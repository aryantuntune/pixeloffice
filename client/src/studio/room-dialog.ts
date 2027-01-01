import {
  DEPARTMENTS, EVENT_AREA, TILE, type AreaType, type BuildingJSON, type Floor, type TilePos,
} from "@pixeloffice/shared";
import { paintFurniture } from "../game/furniture-art";
import { furnitureOrder } from "../game/furniture-plan";
import { floorTextureForArea, mapMaterials, TEX } from "../game/textures";
import { dimension, field, row, selectField } from "./form";
import { element } from "./inspector";
import type { Item } from "./items";
import { openPlacementDialog, type PlacementActions } from "./placement-dialog";
import { DOORS, ROOMS, roomLayout, type RoomKind, type RoomLayout, type RoomOptions } from "./room-presets";
import { editRoom, RoomPlacement, RoomSpot, spotsFor, suggestRoomName } from "./rooms";

function sampleRoom(canvas: HTMLCanvasElement, layout: RoomLayout, options: RoomOptions) {
  const { w, h, kind, department } = options;
  const unit = Math.min(104 / w, 86 / h, TILE);
  canvas.width = Math.ceil(unit * w * 2);
  canvas.height = Math.ceil(unit * h * 2);
  canvas.style.width = canvas.width / 2 + "px";
  canvas.style.height = canvas.height / 2 + "px";
  const c = canvas.getContext("2d");
  if (!c) return;
  c.imageSmoothingEnabled = false;

  // Repeat one native tile inside the miniature, even for a 128 × 128 room.
  const scratch = canvas.ownerDocument.createElement("canvas");
  scratch.width = scratch.height = TILE;
  const paint = scratch.getContext("2d");
  const material = floorTextureForArea(ROOMS[kind].type, department);
  const recipe = mapMaterials.get(TEX.floorVariant(material, 0));
  c.fillStyle = "#c3b397";
  if (paint && recipe) {
    recipe(paint);
    c.fillStyle = c.createPattern(scratch, "repeat") ?? c.fillStyle;
  }
  c.save();
  c.scale(2 * unit / TILE, 2 * unit / TILE);
  c.fillRect(0, 0, w * TILE, h * TILE);
  c.restore();

  c.scale(2 * unit, 2 * unit);
  for (const { x, y } of layout.walls) {
    c.fillStyle = "#53637b";
    c.fillRect(x, y, 1, 1);
    c.fillStyle = "#96a5ba";
    c.fillRect(x, y, 1, .3);
  }
  if (layout.passage) {
    const { x, y } = layout.passage.door;
    c.fillStyle = "#61ffbf";
    c.fillRect(x, y, 1, 1);
  }
  // The sprite painters clear their own frames. Composite each one over
  // the floor and any supporting furniture, in the same order as Studio.
  if (paint) {
    for (const { index } of furnitureOrder(layout.artwork)) {
      const art = layout.artwork[index];
      scratch.width = art.w * TILE;
      scratch.height = art.h * TILE;
      paintFurniture(paint, art.kind, art.w, art.h);
      c.drawImage(scratch, art.x, art.y, art.w, art.h);
    }
  }
  for (const { x, y } of layout.spots) {
    c.fillStyle = "#25232b";
    c.fillRect(x + .2, y + .2, .6, .6);
    c.fillStyle = "#fff286";
    c.fillRect(x + .3, y + .3, .4, .4);
  }
}

function note(type: AreaType): string {
  if (type === "MEETING_ROOM") return "Bookable by the office. Anyone can walk in.";
  if (type === "DEPARTMENT") return "Names a team area. Add workstations separately.";
  const name = type === "RECEPTION" ? EVENT_AREA.TOWN_HALL :
    type === "COFFEE" ? EVENT_AREA.COFFEE_BREAK : EVENT_AREA.TEAM_GATHERING;
  return "Events look for the exact name “" + name + "”.";
}

export function openRooms(
  parent: HTMLDialogElement, plan: BuildingJSON, floor: Floor, origin: TilePos, actions: PlacementActions,
  source?: Item, spot = false,
) {
  const area = source && floor.areas[source.index];
  if (area && source && spot) {
    const placement = new RoomSpot(plan, source);
    return openPlacementDialog(parent, {
      title: "Add spot", floor, origin: placement.start,
      fields: [element("p", "Choose a reachable tile or an unassigned chair inside " + area.name +
        ". This adds spot " + (spotsFor(floor, area.name).length + 1) + ".")],
      update() {}, place: () => placement,
    }, actions);
  }
  let kind: RoomKind = "meeting";
  const name = element("input");
  name.required = true;
  name.maxLength = 120;
  name.value = area?.name ?? suggestRoomName(floor, kind);
  const width = dimension(area?.w ?? ROOMS[kind].w, 1, floor.width);
  const height = dimension(area?.h ?? ROOMS[kind].h, 1, floor.height);
  const dimensions = row(field("Width", width), field("Height", height));
  const details = () => ({ name: name.value, w: width.valueAsNumber, h: height.valueAsNumber });
  if (source && area) {
    return openPlacementDialog(parent, {
      title: "Edit area", floor, origin,
      fields: [field("Name", name), dimensions, element("p", note(area.type)),
        element("p", "Resizing changes the boundary from its top left. Spots, walls and furniture stay in place.")],
      update() {}, edit: () => editRoom(plan, source, details()),
    }, actions);
  }

  const type = selectField(Object.fromEntries(Object.entries(ROOMS).map(([k, p]) => [k, p.label])), kind);
  const team = selectField(Object.fromEntries(DEPARTMENTS.map(d => [d, d])), DEPARTMENTS[0]);
  const department = field("Team", team);
  const setup = selectField({ furnished: "Furnished", empty: "Empty" }, "furnished");
  const door = selectField(DOORS, ROOMS[kind].door);
  const offset = dimension(1);
  offset.required = false;
  offset.value = "";
  offset.placeholder = "Center";
  const position = field("Tiles from left", offset);
  const sample = element("canvas");
  sample.setAttribute("aria-hidden", "true");
  const size = element("strong"), description = element("p"), caption = element("div");
  caption.append(size, description);
  const visual = row(sample, caption);
  visual.classList.add("ms-sample");

  const read = (): RoomOptions => ({
    ...details(), kind, department: team.value as RoomOptions["department"], furnished: setup.value === "furnished",
    door: door.value as RoomOptions["door"], offset: offset.value ? offset.valueAsNumber : undefined,
  });
  type.oninput = () => {
    const next = type.value as RoomKind;
    if (name.value === suggestRoomName(floor, kind)) name.value = suggestRoomName(floor, next);
    if (width.valueAsNumber === ROOMS[kind].w && height.valueAsNumber === ROOMS[kind].h) {
      width.value = String(ROOMS[next].w);
      height.value = String(ROOMS[next].h);
    }
    door.value = ROOMS[next].door;
    offset.value = "";
    kind = next;
  };
  return openPlacementDialog(parent, {
    title: "Add room", floor, origin,
    fields: [
      visual, row(field("Room type", type), field("Setup", setup)), field("Name", name), department,
      dimensions, row(field("Door side", door), position),
      element("p", "Dimensions include walls. Tap the top left to place, or drag a rectangle to review its size."),
    ],
    update() {
      const options = read();
      const horizontal = options.door === "top" || options.door === "bottom";
      position.firstChild!.textContent = horizontal ? "Tiles from left" : "Tiles from top";
      position.hidden = offset.disabled = options.door === "open";
      offset.max = String(Math.max(1, (horizontal ? options.w : options.h) - 2));
      department.hidden = team.disabled = kind !== "team";
      description.textContent = kind === "canteen"
        ? (options.furnished ? "Two tables and eight chairs. " : "Dining area. ") +
          "Coffee and tea breaks need the exact name “" + EVENT_AREA.COFFEE_BREAK + "”."
        : note(ROOMS[kind].type);
      size.textContent = "Check the size and door";
      sample.hidden = true;
      const layout = roomLayout(options);
      const count = kind === "team" ? 0 : layout.spots.length || 1;
      size.textContent = options.w + " × " + options.h + " tiles" +
        (count ? " · " + count + (count === 1 ? " spot" : " spots") : "");
      sampleRoom(sample, layout, options);
      sample.hidden = false;
    },
    resize(box) {
      width.value = String(box.w);
      height.value = String(box.h);
    },
    place: () => new RoomPlacement(plan, floor, read()),
  }, actions);
}
