import { closePanel, ownPanel } from "./panel-lifetime";
import { watchCatalogReflow } from "./catalog-visibility";
import { BuildingParseError, type BuildingJSON, type Floor, type TilePos } from "@pixeloffice/shared";
import { dimension, field, row, selectField } from "./form";
import { button, element } from "./inspector";
import type { Box } from "./items";
import type { Placement, PlacementEdit } from "./placement";

export interface PlacementActions {
  checkEdit(next: BuildingJSON): void;
  accept(edit: PlacementEdit): void;
  aim(placement: Placement, back: (at: TilePos, drawn?: Box) => void): void;
}

interface Configuration {
  title: string;
  floor: Floor;
  origin: TilePos;
  fields: HTMLElement[];
  update(): void;
  catalog?(choose: () => void, refresh: () => void): {
    panel: HTMLElement;
    shelf: HTMLElement;
    browse: HTMLButtonElement;
    actionNote: HTMLElement;
  };
  resize?(box: Box): void;
  place?(): Placement;
  edit?(): PlacementEdit;
}

/** The same placement command serves the keyboard form and plan gesture.
 * A failed coordinate edit leaves all the entered values in place. */
export function openPlacementDialog(
  parent: HTMLDialogElement, config: Configuration, actions: PlacementActions,
) {
  const dialog = element("dialog");
  dialog.className = "ms-floors ms-placement";
  dialog.setAttribute("aria-label", config.title);
  const { floor, origin } = config;
  const form = element("form");
  const cancel = button("Cancel", () => closePanel(dialog));
  const status = element("p");
  status.className = "ms-alert";
  status.setAttribute("role", "alert");
  const method = selectField({ plan: "On the plan", exact: "Use coordinates" }, "plan");
  const x = dimension(origin.x, 0, floor.width - 1);
  const y = dimension(origin.y, 0, floor.height - 1);
  const coordinates = row(field("Origin X", x), field("Origin Y", y));
  const submit = element("button");
  submit.className = "ms-primary";
  const fields = element("div");
  fields.className = "ms-placement-fields";
  fields.append(...config.fields);
  if (config.place) fields.append(field("Placement", method), coordinates);
  fields.append(status);
  form.append(fields, submit);
  dialog.append(row(element("h2", config.title), cancel));
  const catalog = config.catalog?.(() => {
    dialog.dataset.step = "options";
    refresh();
    fields.scrollTop = 0;
    focusOptions();
  }, refresh);
  if (catalog) {
    dialog.classList.add("ms-catalog");
    dialog.dataset.step = "browse";
    form.insertBefore(catalog.actionNote, submit);
    submit.setAttribute("aria-describedby", catalog.actionNote.id);
    // A held Enter follows focus into the next step. Stop its native click
    // or implicit submit before the new target handles it, in either direction.
    dialog.addEventListener("keydown", e => {
      if (e.key !== "Enter" || !e.repeat || e.isComposing) return;
      const target = e.target;
      if (target === catalog.browse || target === submit || target instanceof HTMLInputElement ||
          (target instanceof HTMLButtonElement && catalog.panel.contains(target))) {
        e.preventDefault();
      }
    }, true);
    const split = element("div");
    split.className = "ms-split";
    split.append(catalog.panel, form);
    dialog.append(split);
    // Both panes can receive focus on a wide screen. If the layout narrows,
    // keep the pane the user actually reached, including through ordinary Tab.
    split.addEventListener("focusin", event => {
      const target = event.target;
      if (!dialog.open || !parent.open || dialog.parentElement !== parent ||
          !(target instanceof HTMLElement) || document.activeElement !== target ||
          target.closest("dialog") !== dialog) return;
      if (catalog.panel.contains(target)) dialog.dataset.step = "browse";
      else if (form.contains(target)) dialog.dataset.step = "options";
    });
    catalog.browse.onclick = () => {
      dialog.dataset.step = "browse";
      focusCatalog();
    };
  } else dialog.append(form);

  function focusCatalog() {
    const active = catalog?.shelf.querySelector<HTMLElement>("button[tabindex='0']");
    (active ?? catalog?.panel.querySelector("input"))?.focus({ preventScroll: true });
    active?.scrollIntoView({ block: "nearest" });
  }
  function focusOptions() {
    const first = catalog?.browse.getClientRects().length ? catalog.browse :
      form.querySelector<HTMLElement>("input:enabled, select:enabled");
    first?.focus({ preventScroll: true });
  }

  function warn(error: unknown) {
    status.textContent = error instanceof BuildingParseError ? error.errors[0].message :
      error instanceof Error ? error.message : "Check the placement.";
  }
  function refresh() {
    status.textContent = "";
    const exact = method.value === "exact";
    coordinates.hidden = x.disabled = y.disabled = !exact;
    submit.textContent = config.edit ? "Apply changes" : exact ? "Place here" : "Choose on plan";
    try { config.update(); } catch (error) { warn(error); }
  }
  form.oninput = refresh;
  form.onsubmit = event => {
    event.preventDefault();
    if (!dialog.open || !parent.open || !form.getClientRects().length) return;
    try {
      if (config.edit) actions.accept(config.edit());
      else {
        const placement = config.place!();
        if (method.value === "exact") actions.accept(placement.place({ x: x.valueAsNumber, y: y.valueAsNumber }));
        else {
          closePanel(dialog);
          actions.aim(placement, (at, drawn) => {
            if (drawn && config.resize) {
              config.resize(drawn);
              method.value = "exact";
            }
            x.value = String(at.x);
            y.value = String(at.y);
            refresh();
            if (parent.open) show();
          });
          return;
        }
      }
      closePanel(dialog);
    } catch (error) {
      warn(error);
      status.scrollIntoView({ block: "nearest" });
    }
  };
  dialog.onkeydown = e => e.stopPropagation();
  dialog.oncancel = e => e.stopPropagation();
  function show() {
    if (!dialog.isConnected) parent.append(dialog);
    dialog.showModal();
    if (catalog) ownPanel(dialog, watchCatalogReflow(parent, dialog, catalog.shelf, fields));
    else ownPanel(dialog);
    if (dialog.dataset.step === "browse") focusCatalog();
    else focusOptions();
    fields.scrollTop = 0;
  }
  refresh();
  show();
  return dialog;
}
