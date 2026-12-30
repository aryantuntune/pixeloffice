import { POOL_TABLE_H, POOL_TABLE_W } from "@pixeloffice/shared";
import type { PoolControls } from "../pool-controls";

interface KeyboardActions {
  current(): PoolControls | null;
  cancelGesture(): void;
  changed(): void;
  shoot(): void;
}

function button(text: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = text;
  return node;
}

function field(label: string, type: "number" | "range", max: number, step: number) {
  const row = document.createElement("label");
  const input = document.createElement("input");
  input.type = type;
  input.min = "0";
  input.max = String(max);
  input.step = String(step);
  input.setAttribute("aria-label", label);
  const value = document.createElement("span");
  value.setAttribute("aria-hidden", "true");
  row.append(label, value, input);
  return { row, input, value };
}

/** A deliberate alternative to dragging. Every action reads the current
 * turn's controls, including delayed activation of a native button. */
export function poolKeyboard(leave: HTMLButtonElement, actions: KeyboardActions) {
  const root = document.createElement("div");
  root.className = "pool-keyboard";
  root.hidden = true;
  const toggle = button("Keyboard controls");
  toggle.className = "pool-keyboard-toggle";
  const panel = document.createElement("div");
  panel.className = "pool-keyboard-panel";
  panel.id = "pool-keyboard-panel";
  panel.hidden = true;
  toggle.setAttribute("aria-controls", panel.id);
  toggle.setAttribute("aria-expanded", "false");
  root.append(toggle, panel);

  const placement = document.createElement("div");
  placement.className = "pool-keyboard-fields";
  const x = field("Cue X", "number", POOL_TABLE_W, 0.5);
  const y = field("Cue Y", "number", POOL_TABLE_H, 0.5);
  const place = button("Place cue");
  for (const input of [x.input, y.input]) input.setAttribute("aria-describedby", "pool-turn-status");
  placement.append(x.row, y.row, place);

  const aim = document.createElement("div");
  aim.className = "pool-keyboard-fields";
  const angle = field("Angle", "range", 359.5, 0.5);
  const power = field("Power", "range", 100, 1);
  const shoot = button("Shoot");
  shoot.className = "pool-shoot";
  const directions = document.createElement("span");
  directions.className = "pool-directions";
  directions.id = "pool-directions";
  directions.textContent = "0° right · 90° down · 180° left · 270° up";
  angle.input.setAttribute("aria-describedby", directions.id);
  aim.append(angle.row, power.row, shoot, directions);
  panel.append(placement, aim);

  let owner: PoolControls | null = null;
  function reset() {
    owner = null;
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
  }

  function current() {
    return owner && !panel.hidden && actions.current() === owner ? owner : null;
  }

  function sync() {
    const controls = actions.current();
    const focused = root.contains(document.activeElement);
    if (owner && controls !== owner) reset();
    root.hidden = !controls;
    if (focused && (root.hidden || panel.hidden)) {
      (root.hidden ? leave : toggle).focus({ preventScroll: true });
    }
    if (!controls || panel.hidden) return;
    const placing = !controls.origin;
    const samePanel = placing ? !placement.hidden : !aim.hidden;
    const selected = panel.contains(document.activeElement);
    placement.hidden = !placing;
    aim.hidden = placing;
    if (!samePanel) {
      angle.input.value = "0";
      power.input.value = "0";
    }
    for (const input of [x.input, y.input]) {
      input.setAttribute("aria-invalid", String(!!controls.candidate?.issue));
    }
    shoot.disabled = !controls.canShoot;
    angle.value.textContent = angle.input.value + "°";
    power.value.textContent = power.input.value + "%";
    angle.input.setAttribute("aria-valuetext", angle.input.value + " degrees");
    power.input.setAttribute("aria-valuetext", power.value.textContent);
    if (selected && !samePanel) (placing ? x.input : angle.input).focus();
  }

  toggle.onclick = () => {
    const controls = actions.current();
    if (!controls) return;
    actions.cancelGesture();
    if (actions.current() !== controls) return;
    if (!panel.hidden) {
      reset();
    } else {
      owner = controls;
      x.input.value = String(controls.origin?.x ?? POOL_TABLE_W / 4);
      y.input.value = String(controls.origin?.y ?? POOL_TABLE_H / 2);
      placement.hidden = !!controls.origin;
      aim.hidden = !controls.origin;
      angle.input.value = power.input.value = "0";
      panel.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
    }
    actions.changed();
  };

  function previewCue() {
    const controls = current();
    if (!controls || placement.hidden) return;
    controls.previewCue({ x: x.input.valueAsNumber, y: y.input.valueAsNumber });
    actions.changed();
  }
  x.input.oninput = y.input.oninput = previewCue;
  place.onclick = () => {
    const controls = current();
    if (!controls || placement.hidden) return;
    controls.previewCue({ x: x.input.valueAsNumber, y: y.input.valueAsNumber });
    controls.placeCue();
    actions.changed();
  };
  angle.input.oninput = power.input.oninput = () => {
    const controls = current();
    if (!controls || aim.hidden) return;
    controls.aim(angle.input.valueAsNumber, power.input.valueAsNumber);
    actions.changed();
  };
  shoot.onclick = () => {
    if (current()?.canShoot && !aim.hidden) actions.shoot();
  };

  return { root, sync, reset, get open() { return !panel.hidden; } };
}
