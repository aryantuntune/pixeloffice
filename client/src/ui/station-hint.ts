import { forEachOpenBand, intersectRect, rectHeight, rectWidth, type PlayRect } from "../office-viewport";
import { renderedRect, stationObstacles, visualRect } from "./compact-viewport";

interface StationControl {
  label: string;
  activate(): void;
  retire(): void;
}

// Call placement and the input lock independently own a reason to pause.
const layoutPause = new WeakMap<HTMLElement, (blocked: boolean) => void>();

function stationButton(control: StationControl) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "station-action";
  button.setAttribute("aria-keyshortcuts", "E");
  const name = document.createElement("span");
  name.textContent = control.label;
  const key = document.createElement("kbd");
  key.textContent = "E";
  key.setAttribute("aria-hidden", "true");
  button.append(name, key);
  button.addEventListener("keydown", event => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  button.addEventListener("click", () => {
    if (!button.isConnected || button.disabled || button.closest("[hidden], [inert]") ||
        button.checkVisibility?.({ checkVisibilityCSS: true }) === false) return;
    control.activate();
  });
  return button;
}

/** Keep the same footprint while paused. Retire the actual button so that
 * releasing a held pointer or Space after a pause cannot activate its successor. */
export function createStationHint(text: string, control?: StationControl) {
  const label = document.createElement("span");
  label.className = "station-hint";
  const instruction = document.createElement("span");
  instruction.className = "station-instruction";
  if (control) {
    instruction.append(stationButton(control));
    layoutPause.set(label, blocked => {
      noSpace = blocked;
      update();
    });
  } else instruction.textContent = text;
  label.append(instruction);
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
    if (blocked) {
      if (control) {
        control.retire();
        const reserve = document.createElement("span");
        reserve.className = "station-action";
        reserve.append(...Array.from(instruction.firstElementChild!.childNodes));
        instruction.replaceChildren(reserve);
      }
      instruction.setAttribute("aria-hidden", "true");
      label.append(message);
    } else {
      if (control) instruction.replaceChildren(stationButton(control));
      instruction.removeAttribute("aria-hidden");
      message.remove();
    }
  }

  return {
    label,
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
  const action = note ? null : instruction.querySelector<HTMLElement>(".station-action");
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
    if (action && (!inside(rect, action.getBoundingClientRect()) ||
        action.scrollWidth > action.clientWidth || action.scrollHeight > action.clientHeight)) continue;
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
    const next = JSON.stringify([view, original, occupied, css.fontFamily, css.fontSize, css.fontWeight,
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
