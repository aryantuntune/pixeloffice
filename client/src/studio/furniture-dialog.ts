import { TILE, type BuildingJSON, type Floor, type TilePos } from "@pixeloffice/shared";
import { paintFurniture } from "../game/furniture-art";
import { ArrangementPlacement, DECOR_ARRANGEMENTS, type Arrangement } from "./arrangements";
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

type Choice = ReturnType<typeof entryFor> | Arrangement;
let nextCatalogId = 0;

function paint(canvas: HTMLCanvasElement, choice: Pick<FurnitureOptions, "kind" | "w" | "h"> | Arrangement) {
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = choice.w * TILE;
  canvas.height = choice.h * TILE;
  const context = canvas.getContext("2d");
  if (!context) return;
  if ("kind" in choice) {
    paintFurniture(context, choice.kind, choice.w, choice.h);
    return;
  }
  for (const piece of choice.pieces) {
    context.save();
    context.translate(piece.x * TILE, piece.y * TILE);
    paintFurniture(context, piece.kind, piece.w, piece.h);
    context.restore();
  }
}

function catalog(initial: LooseKind, select: (choice: Choice, openOptions: boolean) => void) {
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
  const catalogId = ++nextCatalogId;
  const filterNote = element("p");
  filterNote.id = "ms-furniture-filter-note-" + catalogId;
  const actionNote = element("p");
  actionNote.id = "ms-furniture-action-note-" + catalogId;
  for (const note of [filterNote, actionNote]) {
    note.className = "ms-retained-choice";
    note.hidden = true;
  }
  search.setAttribute("aria-describedby", filterNote.id);
  group.setAttribute("aria-describedby", filterNote.id);
  const items = button("Individual items", () => show(false));
  const arrangements = button("Decor arrangements", () => show(true));
  const sections = row(items, arrangements);
  sections.classList.add("ms-collections");
  const header = element("div");
  header.append(sections, filters);
  const feedback = element("div");
  feedback.className = "ms-catalog-feedback";
  feedback.append(filterNote, summary);
  panel.append(header, feedback, grid);

  let item = entryFor(initial), arrangement = DECOR_ARRANGEMENTS[0];
  let choices: HTMLButtonElement[] = [];
  // The compact catalog shows the filters and the placement action on separate
  // steps. Both descriptions follow the same choice, even while one is hidden.
  function describeChoice(filteredOut: boolean) {
    const text = !filteredOut ? "" : item.name + " is still selected. " +
      (choices.length ? "Choose a result to change it." : "Change your search or category to choose another item.");
    if (text === filterNote.textContent) return;
    for (const note of [filterNote, actionNote]) {
      note.textContent = text;
      note.hidden = !text;
    }
  }

  function show(decor: boolean) {
    const changed = filters.hidden !== decor;
    filters.hidden = decor;
    items.setAttribute("aria-pressed", String(!decor));
    arrangements.setAttribute("aria-pressed", String(decor));
    grid.classList.toggle("ms-arrangements", decor);
    grid.setAttribute("aria-label", decor ? "Decor arrangements" : "Furniture choices");
    // On a wide screen both panes are visible. Switching shelves must also
    // update the sample and the placement command, without advancing on mobile.
    if (changed) select(decor ? arrangement : item, false);
    render();
  }
  function focus(index: number, move = false) {
    for (const [i, card] of choices.entries()) card.tabIndex = index === i ? 0 : -1;
    if (move) choices[index]?.focus();
  }
  function render() {
    const active: Choice = filters.hidden ? arrangement : item;
    const results: Choice[] = filters.hidden ? DECOR_ARRANGEMENTS : searchFurniture(group.value, search.value);
    choices = results.map(entry => {
      const card = button("", () => {
        if ("pieces" in entry) arrangement = entry;
        else item = entry;
        describeChoice(false);
        for (const option of choices) option.setAttribute("aria-pressed", String(option === card));
        focus(choices.indexOf(card));
        select(entry, true);
      });
      card.setAttribute("aria-pressed", String(entry === active));
      const canvas = element("canvas");
      paint(canvas, entry);
      const picture = element("span");
      picture.append(canvas);
      const size = entry.w + " × " + entry.h;
      card.append(picture, element("strong", entry.name));
      if ("pieces" in entry) {
        card.append(element("p", entry.contents));
        card.setAttribute("aria-description", entry.contents + ". " + size + " tiles. Blocks movement.");
      }
      card.append(element("small", size));
      card.setAttribute("aria-label", entry.name);
      card.title = entry.name + " · " + size + " · " + ("pieces" in entry || entry.solid ? "Blocks movement" : "Walkable");
      return card;
    });
    grid.replaceChildren(...choices);
    const index = results.indexOf(active);
    focus(Math.max(index, 0));
    grid.scrollTop = 0;
    describeChoice(!filters.hidden && index < 0);
    if (!choices.length) grid.append(element("p", "No matches."));
    const count = filters.hidden ? choices.length + " arrangements" :
      choices.length + (choices.length === 1 ? " item" : " items");
    // Only announce a changed result count. The current choice is described
    // by the search, category and action instead of a second live region.
    if (summary.firstChild?.textContent !== count) {
      summary.replaceChildren(count);
      if (choices.length) summary.append(element("span", " · Use arrows to browse."));
    }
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
  show(false);
  return { panel, shelf: grid, actionNote };
}

export function openFurniture(
  parent: HTMLDialogElement, plan: BuildingJSON, floor: Floor, origin: TilePos, actions: PlacementActions,
  source?: Item, edit = false,
) {
  const piece = source && floor.furniture[source.index];
  const importedSolidCovering = !!(piece?.solid === true && isCoveringKind(piece.kind));
  const preserveImportedSolid = edit && importedSolidCovering;
  let current = furnitureDefaults(piece?.kind ?? "chair", piece);
  let decor: Arrangement | undefined;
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
  const quantity = field("Quantity", amount);
  if (!edit) fields.push(quantity, spacing);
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
    catalog: source ? undefined : (choose, refresh) => ({
      browse,
      ...catalog(current.kind, (choice, openOptions) => {
        decor = "pieces" in choice ? choice : undefined;
        if ("kind" in choice && choice.kind !== current.kind) {
          current = furnitureDefaults(choice.kind);
          width.value = String(current.w);
          height.value = String(current.h);
          behavior.value = current.solid ? "solid" : "free";
          amount.value = "1";
          axis.value = "across";
          gap.value = "0";
        }
        if (openOptions) choose();
        else refresh();
      }),
    }),
    update() {
      browse.textContent = decor ? "Change arrangement" : "Change item";
      quantity.hidden = amount.disabled = !!decor;
      if (decor) {
        dimensions.hidden = width.disabled = height.disabled = rotate.disabled = true;
        movement.hidden = behavior.disabled = spacing.hidden = axis.disabled = gap.disabled = true;
        name.textContent = decor.name;
        size.textContent = decor.w + " × " + decor.h + " tiles";
        walk.textContent = "Blocks movement";
        hint.hidden = false;
        hint.textContent = decor.contents + ". Place together, then edit each piece separately.";
        paint(sample, decor);
        return;
      }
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
    place: edit ? undefined : () => decor ? new ArrangementPlacement(plan, floor, decor, actions.checkEdit) :
      new FurnitureRow(plan, floor, read()),
    edit: edit && source ? () => adjustFurniture(plan, source, read()) : undefined,
  }, actions);
}
