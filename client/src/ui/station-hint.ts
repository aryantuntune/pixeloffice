import { forEachOpenBand, intersectRect, rectHeight, rectWidth, type PlayRect } from "../office-viewport";
import { renderedRect, stationObstacles, visualRect } from "./compact-viewport";

/** The same instruction sizes the prompt at rest and after a call moves it.
 * Keep that text in flow but out of the accessibility tree while paused. */
export function createStationHint(text: string) {
  const label = document.createElement("span");
  label.className = "station-hint";
  const instruction = document.createElement("span");
  instruction.className = "station-instruction";
  instruction.textContent = text;
  label.append(instruction);
  const message = document.createElement("span");
  message.className = "station-paused";
  message.textContent = "Interaction paused";

  return {
    label,
    setPaused(paused: boolean) {
      if (paused === !!message.parentElement) return;
      if (paused) {
        instruction.setAttribute("aria-hidden", "true");
        label.append(message);
      } else {
        instruction.removeAttribute("aria-hidden");
        message.remove();
      }
    },
  };
}

const clearance = 4; // Include the existing focus rings.
const inside = (outer: PlayRect, inner: PlayRect) => inner.left >= outer.left && inner.right <= outer.right &&
  inner.top >= outer.top && inner.bottom <= outer.bottom;

function slots(view: PlayRect, occupied: PlayRect[], original: PlayRect) {
  const room = { left: Math.ceil(view.left + clearance), right: Math.floor(view.right - clearance),
    top: Math.ceil(view.top + clearance), bottom: Math.floor(view.bottom - clearance) };
  const bands: PlayRect[] = [];
  forEachOpenBand(room, occupied, clearance, (left, right, top, bottom) => {
    if (bottom - top >= rectHeight(original)) bands.push({ left, right, top, bottom });
  });
  // Try the original row first, then nearby bands. At the same distance,
  // prefer more room for words rather than squeezing them into a sliver.
  return bands.sort((a, b) => Math.abs(a.top - original.top) - Math.abs(b.top - original.top) ||
    rectWidth(b) - rectWidth(a) || rectHeight(b) - rectHeight(a));
}

function place(label: HTMLElement, box: HTMLElement, original: PlayRect, bands: PlayRect[]) {
  if (!bands.length) return false;
  const range = document.createRange();
  // The pause message never participates in the fit or the camera reserve.
  const instruction = label.querySelector(".station-instruction");
  if (!instruction) return false;
  range.selectNodeContents(instruction);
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
    if (owner?.parentElement?.hasAttribute("data-station-reserve")) {
      delete owner.parentElement.dataset.stationReserve;
      owner.removeAttribute("style");
    }
  }
  function reset() {
    clear();
    owner = null;
    signature = "";
  }
  function fit(dock: HTMLElement, inbox: HTMLElement, profileOpen: boolean) {
    if (profileOpen || !hud.classList.contains("compact-office") || hud.classList.contains("hud-hidden") ||
        (!dock.firstElementChild && !inbox.firstElementChild)) return reset();
    const label = hud.querySelector<HTMLElement>(".hud-interact-prompt > .station-hint");
    if (label !== owner) reset();
    const box = label?.parentElement;
    if (!label || !box) return reset();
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
    if (!place(label, box, original, slots(view, occupied, original))) clear();
  }
  return { fit, reset };
}
