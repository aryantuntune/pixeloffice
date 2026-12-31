import type { Direction } from "@pixeloffice/shared";
import type { WalkControls } from "../game/walk-input";
import "./walk-pad.css";

const buttons: [Direction, string][] = [["left", "←"], ["up", "↑"], ["down", "↓"], ["right", "→"]];

export function mountWalkPad(hud: HTMLElement, walk: WalkControls) {
  const pad = document.createElement("div");
  pad.className = "walk-pad";
  pad.setAttribute("role", "group");
  pad.setAttribute("aria-label", "Walk");
  pad.hidden = true;
  const events = new AbortController();
  const options = { signal: events.signal };
  const cancel = () => walk.cancel();

  for (const [direction, glyph] of buttons) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = glyph;
    button.className = "walk-" + direction;
    button.setAttribute("aria-label", "Walk " + direction);
    let pointer: number | undefined;

    button.addEventListener("pointerdown", event => {
      if (event.button !== 0 || !event.isPrimary || pad.hidden || pointer !== undefined) return;
      const id = event.pointerId;
      if (!walk.press(id, direction, () => {
        pointer = undefined;
        button.classList.remove("is-held");
        if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
      })) return;
      event.preventDefault();
      pointer = id;
      button.classList.add("is-held");
      try {
        button.setPointerCapture(id);
      } catch {
        walk.cancel(id);
      }
    }, options);
    button.addEventListener("pointerup", event => {
      if (pointer === event.pointerId) walk.release(pointer);
    }, options);
    button.addEventListener("pointercancel", event => {
      if (pointer === event.pointerId) walk.cancel(pointer);
    }, options);
    button.addEventListener("lostpointercapture", event => {
      if (pointer === event.pointerId && !button.hasPointerCapture(pointer)) walk.cancel(pointer);
    }, options);
    button.addEventListener("keydown", event => {
      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    }, options);
    button.addEventListener("click", event => {
      // Physical pointers already acted on down/up, including the compatibility
      // click after a touch. Native keyboard and assistive activations act once.
      if (pad.hidden || event.detail || ("pointerType" in event && event.pointerType)) return;
      walk.activate(direction);
    }, options);
    button.addEventListener("contextmenu", event => event.preventDefault(), options);
    pad.append(button);
  }

  window.addEventListener("blur", cancel, options);
  window.addEventListener("pagehide", cancel, options);
  window.addEventListener("resize", cancel, options);
  document.addEventListener("visibilitychange", cancel, options);
  window.visualViewport?.addEventListener("resize", cancel, options);
  window.visualViewport?.addEventListener("scroll", cancel, options);
  hud.append(pad);

  return {
    show(visible: boolean) {
      if (!visible) cancel();
      if (pad.hidden === visible) pad.hidden = !visible;
    },
    destroy() {
      events.abort();
      cancel();
      pad.remove();
    },
  };
}
