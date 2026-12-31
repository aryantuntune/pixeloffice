import type { FloorPhase } from "../floor-view";
import { renderedRect } from "./compact-viewport";
import "./map-readiness.css";

/** A sibling of the canvas stays visible while the game is hidden. Its live
 * region is mounted before any text is announced. Only Retry takes input. */
export function mountMapReadiness(game: HTMLElement, hud: HTMLElement, retry: () => void) {
  const root = document.createElement("div");
  root.className = "map-readiness";
  const plaque = document.createElement("div");
  plaque.className = "map-plaque";
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  status.setAttribute("aria-atomic", "true");
  plaque.append(status);
  root.append(plaque);
  game.after(root);

  let frame: number | undefined;
  let button: HTMLButtonElement | undefined;

  function clear() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    button?.remove();
    button = undefined;
    status.replaceChildren();
    delete plaque.dataset.phase;
  }

  function render(state: FloorPhase) {
    if (!root.isConnected) return;
    const visible = !!plaque.dataset.phase;
    if (state.phase === "pending" && plaque.dataset.phase === "pending" &&
        status.querySelector(".map-floor-name")?.textContent === state.floorName) return;
    const restore = button && document.activeElement === button;
    clear();
    if (restore && document.activeElement === document.body) {
      const toggle = hud.querySelector<HTMLButtonElement>(".hud-toggle-btn");
      if (toggle && !toggle.closest("[inert]") && renderedRect(toggle)) toggle.focus({ preventScroll: true });
    }
    if (state.phase === "accepted") return;

    if (state.phase === "pending") {
      const show = () => {
        frame = undefined;
        if (!root.isConnected) return;
        plaque.dataset.phase = state.phase;
        status.textContent = "Opening map…";
        if (state.floorName) {
          const name = document.createElement("span");
          name.className = "map-floor-name";
          name.textContent = state.floorName;
          status.append(name);
        }
      };
      // A retry or a new destination replaces an existing sign immediately.
      // From a settled map, coalesce an immediate cache hit before paint.
      if (visible) show();
      else frame = requestAnimationFrame(show);
      return;
    }

    plaque.dataset.phase = state.phase;
    status.textContent = "Map unavailable";
    if (!state.retry) {
      const explanation = document.createElement("span");
      explanation.className = "map-waiting";
      explanation.textContent = "Waiting for an updated office map.";
      status.append(explanation);
      return;
    }
    const action = document.createElement("button");
    action.type = "button";
    action.className = "map-retry";
    action.textContent = "Retry loading";
    action.addEventListener("click", () => {
      if (button === action && action.isConnected) retry();
    });
    button = action;
    plaque.append(action);
  }

  return {
    root, render,
    destroy() {
      clear();
      root.remove();
    },
  };
}
