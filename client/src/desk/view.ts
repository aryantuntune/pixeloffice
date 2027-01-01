import { artwork, displays } from "./artwork";
import { DeskSession, decorations, describeDesk, frames, scenes } from "./session";
import type { Display, Frame } from "./types";

export { DeskSession };

const lights = ["Morning", "Rain", "Dusk"] as const;
const frameNames = Object.keys(frames) as Frame[];

function button(label: string, action: () => void) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = label;
  control.addEventListener("click", action);
  return control;
}

function group(label: string, ...controls: HTMLElement[]) {
  const set = document.createElement("fieldset");
  const legend = document.createElement("legend");
  legend.textContent = label;
  set.append(legend, ...controls);
  return set;
}

function row(...children: HTMLElement[]) {
  const line = document.createElement("div");
  line.className = "desk-row";
  line.append(...children);
  return line;
}

function select<T extends string>(
  label: string, choices: readonly T[], change: (value: T) => void, names?: Record<T, string>,
) {
  const field = document.createElement("select");
  field.setAttribute("aria-label", label);
  for (const choice of choices) field.add(new Option(names?.[choice] ?? choice, choice));
  field.addEventListener("change", () => {
    const value = choices[field.selectedIndex];
    if (value) change(value);
  });
  return field;
}

function labelled(text: string, control: HTMLElement) {
  const label = document.createElement("label");
  label.append(text, control);
  return label;
}

export function mountDeskView(workspace: HTMLElement, arrange: HTMLButtonElement, session: DeskSession) {
  const picture = document.createElement("figure");
  picture.setAttribute("aria-label", "Desk illustration");
  const stage = document.createElement("div");
  stage.className = "desk-picture";
  const canvas = document.createElement("canvas");
  canvas.width = 480;
  canvas.height = 320;
  canvas.setAttribute("aria-hidden", "true");
  const unavailable = document.createElement("p");
  unavailable.textContent = "The illustration is unavailable. You can still arrange your desk.";
  stage.append(canvas, unavailable);
  const caption = document.createElement("figcaption");
  const description = document.createElement("span");
  description.id = "desk-description";
  description.setAttribute("role", "status");
  description.setAttribute("aria-atomic", "true");
  const details = button("Desk details", () => {
    const expanded = details.getAttribute("aria-expanded") !== "true";
    details.setAttribute("aria-expanded", String(expanded));
    details.textContent = expanded ? "Hide details" : "Desk details";
  });
  details.setAttribute("aria-controls", description.id);
  details.setAttribute("aria-expanded", "false");
  caption.append(details, description);
  picture.append(stage, caption);

  const tools = document.createElement("section");
  tools.id = "desk-tools";
  tools.setAttribute("aria-label", "Arrange desk");
  tools.hidden = true;
  arrange.hidden = false;
  arrange.addEventListener("click", () => {
    tools.hidden = !tools.hidden;
    arrange.setAttribute("aria-expanded", String(!tools.hidden));
    arrange.textContent = tools.hidden ? "Arrange desk" : "Hide tools";
  });

  const lighting = lights.map(name => {
    const item = button(name, () => { if (session.setLight(name)) render(); });
    item.title = scenes[name];
    return item;
  });
  const presets = lights.map(name => {
    const item = button(name, () => { if (session.usePreset(name)) render(); });
    const thumb = document.createElement("canvas");
    thumb.width = 72;
    thumb.height = 32;
    thumb.setAttribute("aria-hidden", "true");
    try {
      artwork.thumbnail(thumb, name);
      item.prepend(thumb);
    } catch {
      // A failed thumbnail still leaves the named preset usable.
    }
    return item;
  });
  const lightingGroup = group("Lighting", row(...lighting));
  const presetGroup = group("Replace desk with a preset", row(...presets));
  presetGroup.className = "desk-presets";

  const screenRows = Array.from({ length: displays.limit }, (_, index) => {
    const number = String(index + 1);
    const picker = select("Display " + number, displays.types, type => {
      session.setDisplay(index, type);
      render();
    });
    const move = (offset: -1 | 1) => {
      if (session.moveDisplay(index, offset)) render();
      screenRows[index + offset]?.picker.focus();
    };
    const left = button("←", () => move(-1));
    const right = button("→", () => move(1));
    const remove = button("×", () => {
      if (!session.removeDisplay(index)) return;
      render();
      const next = screenRows[Math.min(index, session.current.screens.length - 1)];
      (next?.picker ?? monitor).focus();
    });
    left.title = "Move display " + number + " left";
    right.title = "Move display " + number + " right";
    remove.title = "Remove display " + number;
    for (const control of [left, right, remove]) control.setAttribute("aria-label", control.title);
    const position = document.createElement("span");
    position.textContent = number;
    const line = row(position, picker, left, right, remove);
    line.classList.add("desk-display");
    return { line, picker, left, right };
  });
  function add(type: Display) {
    const index = session.current.screens.length;
    if (!session.setDisplay(index, type)) return;
    render();
    screenRows[index].picker.focus();
  }
  const monitor = button("Add monitor", () => add("Landscape"));
  const laptop = button("Add laptop", () => add("Laptop"));
  const limit = document.createElement("p");
  limit.id = "desk-display-limit";
  const screens = group("Displays", ...screenRows.map(item => item.line), row(monitor, laptop), limit);
  screens.setAttribute("aria-describedby", limit.id);

  const left = select("Left side", decorations, value => { session.setSide("left", value); render(); });
  const right = select("Right side", decorations, value => { session.setSide("right", value); render(); });
  const swap = button("Swap sides", () => { if (session.swapSides()) render(); });
  const frame = select("Picture frame", frameNames, value => { session.setFrame(value); render(); }, frames);
  function extra(item: "notes" | "mug") {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.addEventListener("change", () => { if (session.setExtra(item, box.checked)) render(); });
    return box;
  }
  const notes = extra("notes"), mug = extra("mug");
  const objects = group("Decorations", row(labelled("Left side", left), labelled("Right side", right)),
    row(swap, labelled("Picture frame", frame)), row(labelled("Notebook and pencil", notes), labelled("Mug", mug)));

  const undo = button("Undo", () => { if (session.undo()) render(); });
  const reset = button("Reset to Morning", () => { if (session.reset()) render(); });
  const clear = button("Clear desk", () => { if (session.clear()) render(); });
  tools.append(lightingGroup, presetGroup, screens, objects, row(undo, reset, clear));
  workspace.replaceChildren(picture, tools);

  function render() {
    const desk = session.current;
    const count = desk.screens.length;
    const focused = document.activeElement;
    lighting.forEach((item, index) => item.setAttribute("aria-pressed", String(desk.light === lights[index])));
    presets.forEach((item, index) => item.setAttribute("aria-pressed", String(session.matchesPreset(lights[index]))));
    for (const [index, { line, picker, left, right }] of screenRows.entries()) {
      line.hidden = index >= count;
      if (line.hidden) continue;
      picker.value = desk.screens[index];
      for (const option of Array.from(picker.options)) option.disabled = !session.canSet(index, option.value as Display);
      left.disabled = index === 0;
      right.disabled = index === count - 1;
    }
    monitor.disabled = !session.canSet(count, "Landscape");
    laptop.disabled = !session.canSet(count, "Laptop");
    limit.textContent = monitor.disabled ? "All three positions are in use. Remove a display to add another."
      : laptop.disabled ? "One laptop per desk. You can still add a monitor."
      : "Up to three displays, including one laptop.";
    left.value = desk.left;
    right.value = desk.right;
    for (const option of Array.from(left.options)) option.disabled = option.value !== "Empty" && option.value === desk.right;
    for (const option of Array.from(right.options)) option.disabled = option.value !== "Empty" && option.value === desk.left;
    swap.disabled = desk.left === desk.right;
    frame.value = desk.frame;
    notes.checked = desk.notes;
    mug.checked = desk.mug;
    undo.disabled = !session.canUndo;
    reset.disabled = !session.canReset;
    clear.disabled = !session.canClear;
    if (focused instanceof HTMLButtonElement && tools.contains(focused) && focused.disabled) {
      (undo.disabled ? arrange : undo).focus();
    }

    description.textContent = describeDesk(desk);
    try {
      artwork.draw(canvas, desk);
      canvas.hidden = false;
    } catch {
      canvas.hidden = true;
    }
    unavailable.hidden = !canvas.hidden;
  }
  render();
  return tools;
}
