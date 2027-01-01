import { forEachOpenBand, intersectRect, rectHeight, rectWidth, type PlayRect } from "../office-viewport";
import { renderedRect, stationObstacles, visualRect } from "./compact-viewport";
import type { GameAction } from "../station-actions";

interface StationControl {
  label: string;
  choices?: readonly GameAction[];
  activate(choice?: GameAction): void;
  retire(): void;
}

// Call placement and the input lock independently own a reason to pause.
const layoutPause = new WeakMap<HTMLElement, (blocked: boolean) => void>();

function stationButton(control: StationControl, active: boolean, choice?: GameAction, primary = true) {
  const button = document.createElement(active ? "button" : "span");
  button.className = "station-action";
  const name = document.createElement("span");
  name.textContent = choice?.label ?? control.label;
  button.append(name);
  if (primary) button.dataset.stationPrimary = "";
  if (!(button instanceof HTMLButtonElement)) return button;
  button.type = "button";
  button.addEventListener("keydown", event => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  button.addEventListener("click", () => {
    if (!button.isConnected || button.disabled || button.closest("[hidden], [inert]") ||
        button.checkVisibility?.({ checkVisibilityCSS: true }) === false) return;
    control.activate(choice);
  });
  return button;
}

function stationControls(control: StationControl, active: boolean) {
  const primary = stationButton(control, active);
  if (control.choices?.length !== 2) return primary;
  const pair = document.createElement("span");
  pair.className = "station-pair";
  const direct = document.createElement("span");
  direct.className = "station-direct";
  direct.append(stationButton(control, active, control.choices[0]),
    stationButton(control, active, control.choices[1], false));
  primary.classList.add("station-chooser");
  pair.append(direct, primary);
  return pair;
}

/** Keep the same footprint while paused. Retire the actual button so that
 * releasing a held pointer or Space after a pause cannot activate its successor. */
export function createStationHint(text: string, control?: StationControl, officeShortcuts = true) {
  const label = document.createElement("span");
  label.className = "station-hint";

  function showShortcut(span: Element) {
    if (!control) {
      span.textContent = officeShortcuts ? text : text.replace(/^Press (?:\[E\]|E) to /, "");
      return;
    }
    span.querySelectorAll("[data-station-primary]").forEach(action => {
      if (!officeShortcuts) {
        action.querySelector("kbd")?.remove();
        action.removeAttribute("aria-keyshortcuts");
        return;
      }
      const key = document.createElement("kbd");
      key.textContent = "E";
      key.setAttribute("aria-hidden", "true");
      action.append(key);
      if (action instanceof HTMLButtonElement) action.setAttribute("aria-keyshortcuts", "E");
    });
  }

  function instruction(active: boolean) {
    const span = document.createElement("span");
    span.className = "station-instruction";
    if (!active) span.setAttribute("aria-hidden", "true");
    if (control) span.append(stationControls(control, active));
    showShortcut(span);
    return span;
  }
  const initial = instruction(true);
  label.append(initial);
  if (control) {
    layoutPause.set(label, blocked => {
      noSpace = blocked;
      update();
    });
  }
  const message = document.createElement("span");
  message.className = "station-paused";
  if (control) message.setAttribute("role", "status");
  let paused = false, noSpace = false;

  function update() {
    const blocked = paused || noSpace;
    if (blocked) {
      const text = noSpace ? "Interaction paused. More space needed." : "Interaction paused";
      if (message.textContent !== text) message.textContent = text;
    }
    if (blocked === !!message.parentElement) return;
    if (!control) {
      if (blocked) {
        initial.setAttribute("aria-hidden", "true");
        label.append(message);
      } else {
        initial.removeAttribute("aria-hidden");
        message.remove();
      }
      return;
    }
    // A new action must never inherit the reserve's hidden visibility.
    // WebKit can otherwise leave it unfocusable for several frames.
    if (blocked) {
      control.retire();
      label.replaceChildren(instruction(false), message);
    } else label.replaceChildren(instruction(true));
  }

  function primaryButton() {
    const buttons = Array.from(label.querySelectorAll<HTMLButtonElement>("button[data-station-primary]"));
    // Only one of the direct and compact buttons occupies space.
    if (buttons.length === 1) return buttons[0];
    return buttons.find(button => button.getClientRects().length > 0);
  }
  return {
    label,
    get preferredChoice() {
      return primaryButton()?.closest(".station-direct") ? control?.choices?.[0] : undefined;
    },
    focus() {
      primaryButton()?.focus({ preventScroll: true });
    },
    setOfficeShortcuts(enabled: boolean) {
      if (enabled === officeShortcuts) return;
      officeShortcuts = enabled;
      const span = label.querySelector(".station-instruction")!;
      showShortcut(span);
      const box = label.parentElement;
      if (box?.hasAttribute("data-station-reserve")) box.dataset.stationReserve = span.textContent ?? "";
    },
    get available() {
      return !!control && !paused && !noSpace && label.isConnected && !label.closest("[hidden], [inert]") &&
        label.checkVisibility?.({ checkVisibilityCSS: true }) !== false;
    },
    setPaused(next: boolean) {
      paused = next;
      update();
    },
  };
}

const clearance = 4; // Include the existing focus rings.
const inside = (outer: PlayRect, inner: PlayRect) => inner.left >= outer.left && inner.right <= outer.right &&
  inner.top >= outer.top && inner.bottom <= outer.bottom;

function slots(view: PlayRect, occupied: PlayRect[], original: PlayRect, minimum = rectHeight(original)) {
  const room = { left: Math.ceil(view.left + clearance), right: Math.floor(view.right - clearance),
    top: Math.ceil(view.top + clearance), bottom: Math.floor(view.bottom - clearance) };
  const bands: PlayRect[] = [];
  forEachOpenBand(room, occupied, clearance, (left, right, top, bottom) => {
    if (bottom - top >= minimum) bands.push({ left, right, top, bottom });
  });
  // Try the original row first, then nearby bands. At the same distance,
  // prefer more room for words rather than squeezing them into a sliver.
  return bands.sort((a, b) => Math.abs(a.top - original.top) - Math.abs(b.top - original.top) ||
    rectWidth(b) - rectWidth(a) || rectHeight(b) - rectHeight(a));
}

function place(label: HTMLElement, box: HTMLElement, original: PlayRect, bands: PlayRect[], note?: Element) {
  if (!bands.length) return false;
  const range = document.createRange();
  // The original instruction always owns the camera reserve, even when only
  // the smaller status message fits in the clear space beside a call.
  const instruction = label.querySelector(".station-instruction");
  if (!instruction) return false;
  const actions = note ? [] : Array.from(instruction.querySelectorAll<HTMLElement>(".station-action"));
  range.selectNodeContents(note ?? instruction);
  box.dataset.stationReserve = instruction.textContent ?? "";
  const left = original.left + box.clientLeft, top = original.top + box.clientTop;
  // A measured height rules out every shorter gap of the same width.
  const heights = new Map<number, number>();
  for (const band of bands) {
    const width = rectWidth(band);
    if ((heights.get(width) ?? 0) > rectHeight(band)) continue;
    label.style.width = width + "px";
    label.style.left = band.left - left + "px";
    label.style.top = band.top - top + "px";
    const rect = label.getBoundingClientRect();
    heights.set(width, rect.height);
    if (!inside(band, rect) || label.scrollWidth > label.clientWidth ||
        label.scrollHeight > label.clientHeight) continue;
    if (actions.some(action => action.getClientRects().length && (!inside(rect, action.getBoundingClientRect()) ||
        action.scrollWidth > action.clientWidth || action.scrollHeight > action.clientHeight))) continue;
    const lines = Array.from(range.getClientRects());
    if (lines.length && lines.every(line => inside(rect, line))) return true;
  }
  return false;
}

/** Called after call placement, including position-only changes. Never move
 * the observed prompt box or its separate in-room meeting action. */
export function stationHintLayout(hud: HTMLElement) {
  let owner: HTMLElement | null = null;
  let signature = "";
  function clear() {
    owner?.classList.remove("station-space-note");
    if (owner?.parentElement?.hasAttribute("data-station-reserve")) {
      delete owner.parentElement.dataset.stationReserve;
      owner.removeAttribute("style");
    }
  }
  function reset() {
    clear();
    if (owner) layoutPause.get(owner)?.(false);
    owner = null;
    signature = "";
  }
  function fit(dock: HTMLElement, inbox: HTMLElement, profileOpen: boolean) {
    if (profileOpen || !hud.classList.contains("compact-office") || (!dock.firstElementChild && !inbox.firstElementChild)) {
      return reset();
    }
    const label = hud.querySelector<HTMLElement>(".hud-interact-prompt > .station-hint");
    if (label !== owner) reset();
    const box = label?.parentElement;
    if (!label || !box) return reset();
    if (hud.classList.contains("hud-hidden") && !layoutPause.has(label)) return reset();
    const original = renderedRect(box);
    if (!original) return reset();
    const panels = [dock, inbox].filter(el => el.firstElementChild).map(renderedRect).filter((r): r is PlayRect => !!r);
    if (!panels.some(p => intersectRect(p, original))) return reset();
    const region = renderedRect(hud);
    const view = region && intersectRect(visualRect(), region);
    if (!view) return reset();
    const occupied = Array.from(hud.querySelectorAll<HTMLElement>(stationObstacles))
      .filter(el => el !== box && !el.closest("dialog")).map(renderedRect).filter((r): r is PlayRect => !!r);
    occupied.push(...panels);
    const css = getComputedStyle(box);
    const instruction = label.querySelector(".station-instruction")?.textContent;
    const next = JSON.stringify([view, original, occupied, instruction, css.fontFamily, css.fontSize, css.fontWeight,
      css.lineHeight, css.letterSpacing, css.wordSpacing]);
    if (label === owner && signature === next) return;
    owner = label;
    signature = next;
    label.classList.remove("station-space-note");
    const fits = place(label, box, original, slots(view, occupied, original));
    const pause = layoutPause.get(label);
    pause?.(!fits);
    if (fits) return;
    // A short strip can fit the explanation even when a complete button
    // cannot fit. Never put a clickable remnant over the call controls.
    const note = pause && label.querySelector(".station-paused");
    if (note) {
      label.classList.add("station-space-note");
      if (place(label, box, original, slots(view, occupied, original, 0), note)) return;
    }
    clear();
  }
  return { fit, reset };
}
