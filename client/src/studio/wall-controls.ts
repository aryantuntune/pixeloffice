import { dimension, field, row, selectField } from "./form";
import { button, element } from "./inspector";
import type { Bend, WallMode, WallSketch } from "./walls";

interface Actions {
  render(focus?: boolean): void;
  cancel(): void;
  apply(): void;
  pan(active: boolean): void;
}

function coordinateDialog(parent: HTMLElement, sketch: WallSketch, show: () => void) {
  const dialog = element("dialog");
  dialog.className = "ms-floors";
  const title = "Wall coordinates";
  dialog.setAttribute("aria-label", title);
  const form = element("form");
  const door = sketch.mode === "door";
  const { width, height } = sketch.floor;
  const x1 = dimension(sketch.from.x, 0, width - 1);
  const y1 = dimension(sketch.from.y, 0, height - 1);
  const x2 = dimension(sketch.to.x, 0, width - 1);
  const y2 = dimension(sketch.to.y, 0, height - 1);
  form.append(element("p", "Top left is 0, 0. This floor spans X 0–" + (width - 1) + " and Y 0–" + (height - 1) + "."));
  if (!door) form.append(row(field("Start X", x1), field("Start Y", y1)));
  form.append(row(field(door ? "Door X" : "End X", x2), field(door ? "Door Y" : "End Y", y2)));
  const submit = element("button", "Show on plan");
  submit.className = "ms-primary";
  submit.type = "submit";
  form.append(submit);
  form.onsubmit = e => {
    e.preventDefault();
    sketch.setEnds({ x: x1.valueAsNumber, y: y1.valueAsNumber }, { x: x2.valueAsNumber, y: y2.valueAsNumber });
    dialog.close();
    show();
  };
  dialog.append(row(element("h2", title), button("Cancel", () => dialog.close())), form);
  parent.append(dialog);
  dialog.onkeydown = e => e.stopPropagation();
  dialog.oncancel = e => e.stopPropagation();
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  (door ? x2 : x1).focus();
  return dialog;
}

function count(n: number) { return n + (n === 1 ? " tile" : " tiles"); }

export function wallSummary(sketch: WallSketch) {
  const view = sketch.view!;
  return view.mode === "door" ? "Doorway opened" :
    view.mode === "build" ? "Added " + count(view.added.length) : "Erased " + count(view.removed.length);
}

function instructions(sketch: WallSketch, panning: boolean) {
  if (panning) return "Drag to pan. Turn off Pan to keep drawing.";
  const { view, mode } = sketch;
  if (!view) return mode === "door" ? "Choose a wall tile to open a doorway." :
    "Drag or choose both ends. Use arrows and Enter on the plan.";
  if (view.problem) return view.problem;
  const change = mode === "door" ? "One doorway" : mode === "build" ? "Build " + count(view.added.length) :
    "Erase " + count(view.removed.length);
  const warning = view.newlyTrapped ? " · " + count(view.newlyTrapped) + " cut off in amber" : "";
  return change + warning + (sketch.fixed ? ". Apply to confirm." : ". Choose the end.");
}

export function wallControls(parent: HTMLElement, bar: HTMLElement, sketch: WallSketch, actions: Actions) {
  let dialog: HTMLDialogElement | undefined;
  const mode = selectField({ build: "Build", erase: "Erase", door: "Doorway" }, sketch.mode);
  mode.setAttribute("aria-label", "Wall tool");
  const bend = selectField({ across: "Across first", down: "Down first" }, sketch.bend);
  bend.setAttribute("aria-label", "Wall bend");
  mode.onchange = bend.onchange = () => {
    sketch.setTool(mode.value as WallMode, bend.value as Bend);
    setPan(false);
    actions.render(true);
  };
  const coordinates = button("Coordinates", () => {
    if (dialog?.open) return;
    dialog = coordinateDialog(parent, sketch, () => {
      setPan(false);
      actions.render(true);
    });
  });
  let panning = false;
  function setPan(active: boolean) {
    panning = active;
    pan.setAttribute("aria-pressed", String(panning));
    actions.pan(panning);
  }
  const pan = button("Pan", () => { setPan(!panning); actions.render(); });
  pan.setAttribute("aria-pressed", "false");
  const reset = button("Reset", () => { sketch.reset(); setPan(false); actions.render(true); });
  const apply = button("Apply", actions.apply);
  apply.className = "ms-primary";
  const choices = element("div");
  choices.append(mode, bend, coordinates);
  const commands = element("div");
  commands.append(pan, reset, button("Cancel", actions.cancel), apply);
  bar.replaceChildren(choices, commands);
  bar.hidden = false;
  return {
    update() {
      bend.disabled = sketch.mode === "door";
      apply.disabled = !sketch.ready;
      return instructions(sketch, panning);
    },
    destroy() {
      dialog?.close();
      bar.hidden = true;
      bar.replaceChildren();
    },
  };
}
