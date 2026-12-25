import {
  BuildingParseError, LAYOUT_LIMITS, entryFloor, floorById, type BuildingJSON, type Floor,
} from "@pixeloffice/shared";
import {
  addFloor, blankOffice, clippedItems, linksTo, officeSettings, orderedFloors, removeFloor, updateFloor,
  type FloorLink,
} from "./floor-edits";
import type { LinkOptions } from "./floor-link";
import { button, element } from "./inspector";

interface Actions {
  apply(next: BuildingJSON, floorId: string, message: string): void;
  replace(next: BuildingJSON): boolean;
  connect(options: LinkOptions): void;
  inspect(link: FloorLink): void;
}

type Page = "floor" | "links" | "office" | "new" | "add" | "copy";

function freshId(prefix: string): string {
  // Also available on a development LAN without a secure context.
  const id = crypto.getRandomValues(new Uint32Array(3));
  return prefix + "-" + Array.from(id, n => n.toString(36)).join("-");
}

function quantity(count: number, singular: string) {
  return count + " " + singular + (count === 1 ? "" : "s");
}

function textField(value: string): HTMLInputElement {
  const field = element("input");
  field.type = "text";
  field.required = true;
  field.maxLength = 120;
  field.value = value;
  return field;
}

function dimension(value: number): HTMLInputElement {
  const field = element("input");
  field.type = "number";
  field.required = true;
  field.min = "1";
  field.max = String(LAYOUT_LIMITS.side);
  field.value = String(value);
  field.inputMode = "numeric";
  return field;
}

function field(label: string, input: HTMLElement) {
  const wrapper = element("label", label);
  wrapper.append(input);
  return wrapper;
}

function row(...items: HTMLElement[]): HTMLDivElement {
  const line = element("div");
  line.className = "ms-floor-row";
  line.append(...items);
  return line;
}

function chooseFloor(floors: Floor[], current?: Floor) {
  const select = element("select");
  for (const floor of floors) select.add(new Option(floor.index + " · " + floor.name, floor.id));
  if (current) select.value = current.id;
  return select;
}

function dimensions(width: number, height: number) {
  const w = dimension(width);
  const h = dimension(height);
  return {
    w, h, fields: row(field("Width in tiles", w), field("Height in tiles", h)),
    read: () => ({ width: w.valueAsNumber, height: h.valueAsNumber }),
  };
}

/** Edits are proposed only on explicit submission. The caller owns the
 * document and checks the source snapshot before accepting a change. */
export function openFloors(
  parent: HTMLDialogElement, plan: BuildingJSON | undefined, active: Floor | undefined, actions: Actions,
): HTMLDialogElement {
  const dialog = element("dialog");
  dialog.className = "ms-floors";
  dialog.setAttribute("aria-labelledby", "ms-floors-title");
  const title = element("h2");
  title.id = "ms-floors-title";
  const close = button("Cancel", () => dialog.close());
  const heading = row(title, close);
  const nav = element("div");
  nav.className = "ms-floor-nav";
  const body = element("div");
  const error = element("p");
  error.className = "ms-alert";
  error.setAttribute("role", "alert");
  dialog.append(heading, nav, body, error);
  const floors = plan ? orderedFloors(plan) : [];
  let floor = active;
  let page: Page = plan ? "floor" : "new";
  let changed = false;

  function run(action: () => void) {
    try {
      action();
    } catch (cause) {
      error.textContent = cause instanceof BuildingParseError ? cause.errors[0].message :
        cause instanceof Error ? cause.message : "Could not change this floor.";
      error.scrollIntoView({ block: "nearest" });
    }
  }

  function apply(next: BuildingJSON, id: string, message: string) {
    actions.apply(next, id, message);
    dialog.close();
  }

  function changePage(next: Page, selected = floor) {
    if (changed && !confirm("Discard these unapplied settings?")) return false;
    changed = false;
    floor = selected;
    page = next;
    render();
    dialog.scrollTop = 0;
    body.querySelector<HTMLElement>("input, select, button")?.focus();
    return true;
  }

  function form(label: string, save: () => void) {
    const form = element("form");
    const submit = element("button", label);
    submit.className = "ms-primary";
    submit.type = "submit";
    form.onsubmit = e => { e.preventDefault(); run(save); };
    form.oninput = () => { changed = true; error.textContent = ""; };
    body.append(form);
    return { form, submit };
  }

  function render() {
    nav.replaceChildren();
    body.replaceChildren();
    error.textContent = "";
    nav.hidden = !plan || page === "new" || page === "add" || page === "copy";
    title.textContent = page === "new" ? "New office" : page === "add" ? "Add floor" :
      page === "copy" ? "Duplicate floor" : "Office layout";
    if (nav.hidden) {
      create(page);
      return;
    }
    for (const [key, label] of [["floor", "Floors"], ["links", "Links"], ["office", "Office"]] as const) {
      const pick = button(label, () => { if (key !== page) changePage(key); });
      pick.setAttribute("aria-pressed", String(key === page));
      nav.append(pick);
    }
    if (!plan || !floor) return;
    if (page === "office") return settings(plan, floor);
    const picker = chooseFloor(floors, floor);
    picker.setAttribute("aria-label", "Manage floor");
    picker.onchange = () => {
      if (!changePage(page, floorById(plan, picker.value)!)) picker.value = floor!.id;
    };
    body.append(row(picker, button("Add floor", () => changePage("add"))));
    if (page === "links") connections(plan, floor);
    else edit(plan, floor);
  }

  function create(mode: Page) {
    const copy = mode === "copy" ? floor : undefined;
    const office = textField("New office");
    const name = textField(mode === "new" ? "Ground" : copy && copy.name.length < 112 ?
      copy.name + " copy" : "Floor " + floors.length);
    const size = dimensions(copy?.width ?? 32, copy?.height ?? 24);
    const { form: fields, submit } = form(mode === "new" ? "Create local office" : title.textContent!, () => {
      const details = { name: name.value, ...size.read() };
      if (mode === "new") {
        if (actions.replace(blankOffice(freshId("office"), office.value, details))) dialog.close();
        return;
      }
      const id = freshId("floor");
      apply(addFloor(plan!, id, details, copy), id, "Floor added. Connect it using Floors → Links.");
    });
    if (mode === "new") fields.append(field("Office name", office));
    fields.append(field("Floor name", name));
    if (!copy) fields.append(size.fields);
    const note = copy ? `Copy all layers and ${quantity(copy.portals.length, "outgoing link")} from ${copy.name}. Other floors keep their destinations.`
      : mode === "new" ? "Start with a blank floor. This replaces the local copy only." :
        "Start with an empty floor. Add a route in both directions before preview.";
    fields.append(element("p", note), submit);
  }

  function settings(plan: BuildingJSON, selected: Floor) {
    const office = textField(plan.name);
    const entry = chooseFloor(floors, entryFloor(plan) ?? undefined);
    if (!entryFloor(plan)) entry.selectedIndex = -1;
    entry.required = true;
    const policy = element("select");
    policy.add(new Option("Department desk first", "desk-first"));
    policy.add(new Option("Reception first", "reception-first"));
    policy.value = plan.arrivalPolicy ?? "desk-first";
    const help = element("p");
    function explain() {
      help.textContent = policy.value === "desk-first"
        ? "New arrivals get a free team desk first. The green point is the fallback."
        : "New arrivals start at the green point or a nearby free tile.";
    }
    explain();
    policy.onchange = explain;
    const proposal = () => officeSettings(plan, office.value, entry.value,
      policy.value === "desk-first" ? "desk-first" : "reception-first");
    const { form: fields, submit } = form("Apply office settings", () =>
      apply(proposal(), selected.id, "Office settings saved locally. Existing players stay in place."));
    const copy = button("Make a copy", () => run(() => {
      if (!fields.reportValidity()) return;
      if (actions.replace({ ...proposal(), id: freshId("office") })) dialog.close();
    }));
    fields.append(field("Office name", office), field("Entrance floor", entry), field("Arrival policy", policy),
      help, submit, row(copy, button("New office", () => changePage("new"))));
  }

  function edit(plan: BuildingJSON, selected: Floor) {
    const size = dimensions(selected.width, selected.height);
    const name = textField(selected.name);
    const order = element("select");
    floors.forEach((f, i) => order.add(new Option("Level " + f.index, String(i))));
    order.selectedIndex = floors.indexOf(selected);
    const note = element("p");
    note.setAttribute("role", "status");
    const incoming = linksTo(plan, selected).filter(item => item.from !== selected);
    const entrance = selected === entryFloor(plan);
    const { form: fields, submit } = form("Apply floor changes", () => {
      const details = { name: name.value, ...size.read() };
      apply(updateFloor(plan, selected, details, order.selectedIndex), selected.id, "Floor settings applied.");
    });
    function previewSize() {
      const { width, height } = size.read();
      if (!size.w.validity.valid || !size.h.validity.valid) {
        note.textContent = "Enter a width and height from 1 to " + LAYOUT_LIMITS.side + ".";
        submit.disabled = true;
        return;
      }
      const clipped = clippedItems(plan, selected, width, height);
      submit.disabled = clipped.length > 0;
      note.classList.toggle("ms-alert", submit.disabled);
      if (clipped.length) {
        const extra = clipped.length > 3 ? " and " + (clipped.length - 3) + " more" : "";
        note.textContent = "Move these before shrinking this floor. " + clipped.slice(0, 3).join(" · ") + extra + ".";
        return;
      }
      const marker = entrance ? "Entrance floor · " : "";
      note.textContent = marker + [
        quantity(selected.desks.length, "desk"), quantity(incoming.length, "incoming link"),
        quantity(selected.portals.length, "outgoing link"),
      ].join(" · ");
    }
    size.w.oninput = size.h.oninput = previewSize;
    previewSize();
    const remove = button("Remove floor", () => run(() => {
      const next = removeFloor(plan, selected);
      if (!confirm(`Remove “${selected.name}” and its ${quantity(selected.portals.length, "outgoing link")} from this draft?`)) return;
      apply(next, entryFloor(next)?.id ?? next.floors[0].id, "Floor removed. Undo restores it.");
    }));
    remove.className = "ms-remove";
    fields.append(field("Floor name", name), row(field("Stack position", order)), size.fields, note, submit,
      row(button("Duplicate floor", () => changePage("copy")), remove));
  }

  function connections(plan: BuildingJSON, selected: Floor) {
    const others = floors.filter(f => f !== selected);
    if (others.length) {
      const target = chooseFloor(others);
      const type = element("select");
      type.add(new Option("Elevator", "elevator"));
      type.add(new Option("Stairs", "stairs"));
      const paired = element("input");
      paired.type = "checkbox";
      paired.checked = true;
      const label = element("label");
      label.className = "ms-return";
      label.append(paired, "Include a return trip");
      const { form: fields, submit } = form("Place on plan", () => {
        const to = floorById(plan, target.value)!;
        dialog.close();
        actions.connect({ from: selected, to, kind: type.value === "stairs" ? "stairs" : "elevator", paired: paired.checked });
      });
      fields.append(field("Destination floor", target), field("Link type", type), label, submit);
    } else {
      body.append(element("p", "Add a second floor to connect it by elevator or stairs."));
    }
    const list = element("div");
    list.className = "ms-route-list";
    const add = (link: FloorLink) => {
      const { from, portal } = link;
      const to = floorById(plan, portal.toFloorId);
      const label = `${from.name} (${portal.x}, ${portal.y}) → ${to?.name ?? "Missing floor"} (${portal.toX}, ${portal.toY})`;
      const pick = button(label, () => {
        if (changed && !confirm("Discard this unfinished link?")) return;
        dialog.close();
        actions.inspect(link);
      });
      list.append(pick);
    };
    selected.portals.forEach(portal => add({ from: selected, portal }));
    linksTo(plan, selected).filter(link => link.from !== selected).forEach(add);
    if (list.childElementCount) body.append(element("h3", "Select a link to edit its entrance"), list);
  }

  render();
  parent.append(dialog);
  dialog.onkeydown = e => e.stopPropagation();
  dialog.oncancel = e => e.stopPropagation();
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  return dialog;
}
