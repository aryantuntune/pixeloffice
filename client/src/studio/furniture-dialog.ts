import { TILE, type BuildingJSON, type Floor, type TilePos } from "@pixeloffice/shared";
import { paintFurniture } from "../game/furniture-art";
import { dimension, field, row, selectField } from "./form";
import {
  COLLECTIONS, entryFor, furnitureDefaults, furnitureSize, MAX_SIZE, searchFurniture, turnFurniture,
  type FurnitureOptions, type LooseKind,
} from "./furniture-catalog";
import { adjustFurniture, FurnitureRow } from "./furnish";
import { isCoveringKind } from "./floor-covering";
import { button, element } from "./inspector";
import type { Item } from "./items";
import { openPlacementDialog, type PlacementActions } from "./placement-dialog";

function paint(canvas: HTMLCanvasElement, { kind, w, h }: Pick<FurnitureOptions, "kind" | "w" | "h">) {
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = w * TILE;
  canvas.height = h * TILE;
  const context = canvas.getContext("2d");
  if (context) paintFurniture(context, kind, w, h);
}

function catalog(initial: LooseKind, select: (kind: LooseKind) => void) {
  const panel = element("section");
  panel.className = "ms-library";
  panel.setAttribute("aria-label", "Furniture library");
  const search = element("input");
  search.type = "search";
  search.autocomplete = "off";
  search.placeholder = "Search furniture";
  search.setAttribute("aria-label", search.placeholder);
  const group = selectField({ "": "All items", ...COLLECTIONS }, "");
  group.setAttribute("aria-label", "Category");
  const grid = element("div");
  grid.className = "ms-shelf";
  grid.setAttribute("role", "group");
  grid.setAttribute("aria-label", "Furniture choices");
  const summary = element("p");
  summary.setAttribute("role", "status");
  const filters = row(search, group);
  panel.append(filters, grid, summary);

  let active = initial;
  let choices: HTMLButtonElement[] = [];
  function focus(index: number, move = false) {
    for (const [i, card] of choices.entries()) card.tabIndex = index === i ? 0 : -1;
    if (move) choices[index]?.focus();
  }
  function render() {
    const results = searchFurniture(group.value, search.value);
    choices = results.map(entry => {
      const card = button("", () => {
        active = entry.kind;
        for (const option of choices) option.setAttribute("aria-pressed", String(option === card));
        focus(choices.indexOf(card));
        select(entry.kind);
      });
      card.setAttribute("aria-pressed", String(entry.kind === active));
      const canvas = element("canvas");
      paint(canvas, entry);
      const picture = element("span");
      picture.append(canvas);
      const size = entry.w + " × " + entry.h;
      card.append(picture, element("strong", entry.name), element("small", size));
      card.setAttribute("aria-label", entry.name);
      card.title = entry.name + " · " + size + " · " + (entry.solid ? "Blocks movement" : "Walkable");
      return card;
    });
    grid.replaceChildren(...choices);
    const index = results.findIndex(entry => entry.kind === active);
    focus(Math.max(index, 0));
    grid.scrollTop = 0;
    if (!choices.length) grid.append(element("p", "No matches. Try a different category or a shorter name."));
    summary.replaceChildren(choices.length + (choices.length === 1 ? " item" : " items"), element("span", " · Use arrows to browse."));
  }
  grid.onkeydown = e => {
    const i = choices.indexOf(e.target as HTMLButtonElement);
    if (i < 0) return;
    const nextRow = choices.findIndex(node => node.offsetTop !== choices[0].offsetTop);
    const columns = nextRow === -1 ? choices.length : nextRow;
    const delta: Record<string, number> = {
      ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns,
      Home: -i, End: choices.length - 1 - i,
    };
    if (!Object.hasOwn(delta, e.key)) return;
    e.preventDefault();
    focus(Math.max(0, Math.min(choices.length - 1, i + delta[e.key])), true);
  };
  search.onkeydown = e => {
    if (e.defaultPrevented || e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat) choices[0]?.click();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      focus(0, true);
    }
  };
  group.onchange = search.oninput = render;
  render();
  return panel;
}

export function openFurniture(
  parent: HTMLDialogElement, plan: BuildingJSON, floor: Floor, origin: TilePos, actions: PlacementActions,
  source?: Item, edit = false,
) {
  const piece = source && floor.furniture[source.index];
  const importedSolidCovering = !!(piece?.solid === true && isCoveringKind(piece.kind));
  const preserveImportedSolid = edit && importedSolidCovering;
  let current = furnitureDefaults(piece?.kind ?? "chair", piece);
  // A deliberate new catalog copy never duplicates invalid solid-covering
  // metadata. An edit of the original begins with its exact collision flag.
  if (!edit && importedSolidCovering) current = { ...current, solid: false };
  let fallback = false;
  try { furnitureSize(current, preserveImportedSolid); } catch {
    // Fixed and over-budget imported variants remain movable in their
    // original shape. Only a deliberate new copy or resize uses native art.
    current = furnitureDefaults(current.kind);
    if (preserveImportedSolid) current = { ...current, solid: true };
    fallback = true;
  }
  const sample = element("canvas");
  const art = element("div");
  art.append(sample);
  const description = element("div");
  const name = element("strong"), size = element("p"), walk = element("p");
  description.append(name, size, walk);
  const visual = row(art, description);
  visual.classList.add("ms-sample", "ms-furniture");
  const hint = element("p");
  const amount = dimension(1);
  const width = dimension(current.w, 1, MAX_SIZE), height = dimension(current.h, 1, MAX_SIZE);
  const axis = selectField({ across: "Across", down: "Down" }, current.axis);
  const gap = dimension(0, 0);
  const behavior = selectField({ free: "Walkable", solid: "Blocks movement" }, current.solid ? "solid" : "free");
  const movement = field(preserveImportedSolid ? "Imported covering collision" : "Beanbag behavior", behavior);
  const spacing = row(field("Direction", axis), field("Gap in tiles", gap));
  const rotate = button("Rotate", () => {
    const next = turnFurniture(read(), preserveImportedSolid);
    width.value = String(next.w);
    height.value = String(next.h);
    width.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const dimensions = row(field("Width", width), field("Height", height), rotate);
  dimensions.classList.add("ms-sizing");
  const browse = button("Change item", () => {});
  browse.className = "ms-browse";
  const fields: HTMLElement[] = [visual];
  if (!source) fields.push(browse);
  if (fallback) fields.push(element("p",
    "This imported size uses fallback art. These settings start at the standard size. Cancel to keep it unchanged."));
  if (importedSolidCovering) fields.push(element("p", preserveImportedSolid
    ? "This imported covering is solid. Resizing keeps that flag unless you explicitly choose Walkable."
    : "This imported covering is solid. New copies use walkable catalog collision; the original stays unchanged."));
  fields.push(hint, dimensions, movement);
  if (!edit) fields.push(field("Quantity", amount), spacing);
  if (edit) fields.push(element("p", "The top left stays in place."));

  function read(): FurnitureOptions {
    return {
      kind: current.kind, w: width.valueAsNumber, h: height.valueAsNumber,
      solid: current.kind === "beanbag" || preserveImportedSolid ? behavior.value === "solid" : current.solid,
      count: amount.valueAsNumber, axis: axis.value as FurnitureOptions["axis"],
      gap: amount.valueAsNumber === 1 ? 0 : gap.valueAsNumber,
    };
  }
  return openPlacementDialog(parent, {
    title: edit ? "Edit furniture" : source ? "Copy furniture" : "Furnish floor",
    floor, origin, fields,
    catalog: source ? undefined : choose => ({
      browse,
      panel: catalog(current.kind, kind => {
        if (kind !== current.kind) {
          current = furnitureDefaults(kind);
          width.value = String(current.w);
          height.value = String(current.h);
          behavior.value = current.solid ? "solid" : "free";
          amount.value = "1";
          axis.value = "across";
          gap.value = "0";
        }
        choose();
      }),
    }),
    update() {
      const options = read();
      const entry = entryFor(options.kind);
      dimensions.hidden = width.disabled = height.disabled = !entry.resizable;
      movement.hidden = behavior.disabled = options.kind !== "beanbag" && !preserveImportedSolid;
      spacing.hidden = axis.disabled = gap.disabled = options.count === 1;
      rotate.hidden = !entry.turns;
      rotate.disabled = true;
      const advice = preserveImportedSolid && options.solid ? "Blocks movement until explicitly corrected." : entry.hint;
      hint.hidden = !advice;
      hint.textContent = advice;
      name.textContent = entry.name;
      walk.textContent = options.solid ? "Blocks movement" : "Walkable";
      size.textContent = "Check size and quantity";
      const total = furnitureSize(options, preserveImportedSolid);
      rotate.disabled = !entry.turns || options.w === options.h;
      size.textContent = total.width + " × " + total.height +
        (total.width * total.height === 1 ? " tile" : " tiles") + (options.count > 1 ? " in total" : "");
      paint(sample, options);
    },
    place: edit ? undefined : () => new FurnitureRow(plan, floor, read()),
    edit: edit && source ? () => adjustFurniture(plan, source, read()) : undefined,
  }, actions);
}
