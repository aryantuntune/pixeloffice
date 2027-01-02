import { closePanel, ownPanel } from "./panel-lifetime";
import {
  BuildingParseError, buildDefaultBuilding, DEPARTMENTS, LAYOUT_LIMITS, entryFloor, floorById, type BuildingJSON, type Floor,
} from "@pixeloffice/shared";
import {
  addFloor, blankOffice, linksTo, officeSettings, orderedFloors, proposeFloorSize, removeFloor, updateFloor,
  type FloorLink,
} from "./floor-edits";
import type { LinkOptions } from "./floor-link";
import { freshId } from "./document";
import { deskPlan, type SeatSummary } from "./desks";
import { button, element } from "./inspector";
import { revealFocusedControl, watchControlVisibility } from "../ui/control-visibility";
import { dimension, field, row } from "./form";

interface Actions {
  apply(next: BuildingJSON, floorId: string, message: string): void;
  replace(next: BuildingJSON): boolean;
  connect(options: LinkOptions): void;
  inspect(link: FloorLink): void;
}

type Page = "floor" | "links" | "office" | "new" | "add" | "copy";

function quantity(count: number, singular: string) {
  return count + " " + singular + (count === 1 ? "" : "s");
}

function seatRow(name: string, summary: SeatSummary, conflict: string) {
  const section = element("section");
  const title = element("h3", name + " ");
  title.append(element("span", quantity(summary.total, "seat")));
  section.append(title);
  if (!summary.teams) {
    section.append(element("p", conflict));
  } else if (summary.total) {
    const teams = element("dl");
    for (const team of DEPARTMENTS) {
      const pair = element("div");
      pair.append(element("dt", team), element("dd", String(summary.teams[team])));
      teams.append(pair);
    }
    section.append(teams);
  }
  return section;
}

function textField(value: string): HTMLInputElement {
  const field = element("input");
  field.type = "text";
  field.required = true;
  field.maxLength = 120;
  field.value = value;
  return field;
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
  const close = button("Cancel", dismiss);
  const heading = row(title, close);
  const nav = element("div");
  nav.className = "ms-floor-nav";
  const body = element("div");
  const error = element("p");
  error.className = "ms-alert";
  error.setAttribute("role", "alert");
  dialog.append(heading, nav, body, error);
  const floors = plan ? orderedFloors(plan) : [];
  let seats: ReturnType<typeof deskPlan> | undefined;
  let floor = active;
  let page: Page = plan ? "floor" : "new";
  let changed = false;

  function current() {
    return dialog.open && parent.open && dialog.isConnected && dialog.parentElement === parent;
  }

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
    dismiss();
  }

  // A held Enter can follow changePage's focus into an implicit submit,
  // or reopen a discard prompt that the user just declined.
  function pageButton(label: string, next: Page) {
    const pick = button(label, () => { if (next !== page) changePage(next); });
    pick.addEventListener("keydown", requireFreshEnter);
    return pick;
  }

  function requireFreshEnter(event: KeyboardEvent) {
    if (event.key !== "Enter" || !event.repeat || event.isComposing || event.defaultPrevented || !current()) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.closest('dialog, [role="dialog"]') !== dialog) return;
    const pageChange = target === event.currentTarget && target instanceof HTMLButtonElement;
    const submit = target instanceof HTMLButtonElement && target.type === "submit" && target.form === event.currentTarget;
    const implicit = target instanceof HTMLInputElement && target.form === event.currentTarget &&
      (target.type === "text" || target.type === "number");
    if (pageChange || submit || implicit) event.preventDefault();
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
    form.addEventListener("keydown", requireFreshEnter);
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
      const pick = pageButton(label, key);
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
    body.append(row(picker, pageButton("Add floor", "add")));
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
        if (actions.replace(blankOffice(freshId("office"), office.value, details))) dismiss();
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
    const details = element("details");
    details.className = "ms-desk-plan";
    details.append(element("summary", "Planned usable desk seats"));
    details.ontoggle = () => {
      if (!details.open || !parent.open || !dialog.open || !details.isConnected || !body.contains(details)) return;
      details.ontoggle = null;
      // Every settings page in this dialog belongs to one captured working plan.
      seats ??= deskPlan(floors);
      details.append(seatRow("Working layout", seats, "Team totals unavailable. Check the floors marked below."));
      for (const level of seats.floors) {
        details.append(seatRow(level.index + " · " + level.name, level,
          "Team counts unavailable. More than one record claims a desk or seat."));
      }
      details.append(element("p", "Teams come from desk settings. Each seat needs a path from its floor’s starting point. " +
        "Use Layout checks for routes between floors. Occupancy and building capacity are outside this estimate."));
    };
    body.append(details);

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
      if (actions.replace({ ...proposal(), id: freshId("office") })) dismiss();
    }));
    const sample = button("Open starter as a local copy", () => run(() => {
      if (changed && !confirm("Discard these unapplied office settings to preview the starter?")) return;
      const next = { ...structuredClone(buildDefaultBuilding()), id: freshId("office"), name: "Daylight Workshop" };
      // The established replace path guards unsaved edits, creates an unsaved
      // StudioDocument with no live/draft revision and does not call storage.
      if (actions.replace(next)) dismiss();
    }));
    fields.append(field("Office name", office), field("Entrance floor", entry), field("Arrival policy", policy),
      help, submit, row(copy, pageButton("New office", "new")),
      element("p", "Explore Daylight Workshop as a local copy, then choose Preview to walk through it. Your saved drafts and live office stay unchanged."),
      sample);
  }

  function edit(plan: BuildingJSON, selected: Floor) {
    const size = dimensions(selected.width, selected.height);
    const name = textField(selected.name);
    const order = element("select");
    floors.forEach((f, i) => order.add(new Option("Level " + f.index, String(i))));
    order.selectedIndex = floors.indexOf(selected);
    const note = element("p");
    note.id = "ms-floor-size-status";
    note.setAttribute("role", "status");
    size.w.setAttribute("aria-describedby", note.id);
    size.h.setAttribute("aria-describedby", note.id);
    const links = linksTo(plan, selected);
    const incoming = links.filter(item => item.from !== selected);
    const entrance = selected === entryFloor(plan);
    const { form: fields, submit } = form("Apply floor changes", () => {
      const details = { name: name.value, ...size.read() };
      // Never authorize an edit using an earlier preview or a disabled
      // button alone. Handle the actual field values on this submission.
      try {
        apply(updateFloor(plan, selected, details, order.selectedIndex), selected.id, "Floor settings applied.");
      } catch (cause) {
        previewSize();
        throw cause;
      }
    });
    function previewSize() {
      const { width, height } = size.read();
      let problem: string | null = null;
      if (!size.w.validity.valid || !size.h.validity.valid) {
        problem = "Enter a width and height from 1 to " + LAYOUT_LIMITS.side + ".";
      } else {
        try { proposeFloorSize(plan, selected, width, height); }
        catch (cause) { problem = cause instanceof Error ? cause.message : "Could not check this floor size."; }
      }
      submit.disabled = problem !== null;
      if (problem !== null) {
        note.classList.add("ms-alert");
        note.textContent = problem;
        return;
      }
      const marker = entrance ? "Entrance floor · " : "";
      const summary = marker + [
        quantity(selected.desks.length, "desk"), quantity(incoming.length, "incoming link"),
        quantity(selected.portals.length, "outgoing link"),
      ].join(" · ");
      // The proposal already ruled out newly lost coordinates. Explain
      // any remaining gap without blocking edits to the rest of the draft.
      const missing = links.filter(({ portal }) => portal.toX >= width || portal.toY >= height);
      note.classList.toggle("ms-alert", missing.length > 0);
      if (!missing.length) {
        note.textContent = summary;
        return;
      }
      const { from, portal } = missing[0];
      const changedSize = width !== selected.width || height !== selected.height;
      const effect = changedSize ? " This change leaves it outside." : "";
      const others = missing.length > 1 ? " Also check " + quantity(missing.length - 1, "other landing") + "." : "";
      note.textContent = `${summary}. Landing from ${from.name} at ${portal.toX}, ${portal.toY} is already outside this floor.` +
        effect + " Fix the link before publishing." + others;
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
      row(pageButton("Duplicate floor", "copy"), remove));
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
        dismiss();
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
        dismiss();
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
  dialog.showModal();
  const stopWatching = watchControlVisibility(dialog);

  // Native Tab and number edits can scroll a field out of view without
  // resizing the dialog. Measure after the browser finishes that scroll.
  let revealFrame: number | undefined;
  function cancelReveal() {
    if (revealFrame !== undefined) window.cancelAnimationFrame(revealFrame);
    revealFrame = undefined;
  }
  function scheduleReveal(event: Event) {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target !== document.activeElement) return;
    cancelReveal();
    if (!target.matches(":focus-visible") || dialog.scrollHeight <= dialog.clientHeight) return;
    const frame = window.requestAnimationFrame(() => {
      if (frame !== revealFrame) return;
      revealFrame = undefined;
      if (current() && target === document.activeElement && target.matches(":focus-visible")) {
        revealFocusedControl(dialog);
      }
    });
    revealFrame = frame;
  }
  const events = new AbortController();
  const { signal } = events;
  dialog.addEventListener("focusin", scheduleReveal, { signal });
  dialog.addEventListener("input", scheduleReveal, { signal });
  dialog.addEventListener("wheel", cancelReveal, { signal });
  dialog.addEventListener("touchmove", cancelReveal, { signal });

  // Native close is asynchronous. Studio can also retire its shell without
  // receiving a close event, so watch just these owners, not the whole page.
  const lifetime = new MutationObserver(() => {
    if (!current()) retire();
  });
  lifetime.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  lifetime.observe(parent, { childList: true, attributes: true, attributeFilter: ["open"] });
  if (parent.parentNode) lifetime.observe(parent.parentNode, { childList: true });

  function retire() {
    lifetime.disconnect();
    events.abort();
    cancelReveal();
    stopWatching();
  }
  function dismiss() {
    closePanel(dialog);
  }
  ownPanel(dialog, retire);
  return dialog;
}
