// ---------------------------------------------------------------------------
// Settings popover. A ⚙ button in the top bar (distinct from the bottom-right
// Admin button) opens a small popover with three preferences:
//   • camera zoom slider (1.0–2.0) → game.setZoom
//   • reduced-motion toggle → body.reduced-motion class (CSS) + game.setReducedMotion
//   • hide-NPCs toggle → game.setNpcVisibility + filter roster + minimap dots
// All three persist in localStorage and are applied on boot. A "Show tour" link
// re-arms the onboarding tour. Pure preferences UI: it stores/forwards intents
// through callbacks; no presence/meeting business logic lives here.
// ---------------------------------------------------------------------------

import { CAMERA_ZOOM, WALK_KEY_CODES, ZOOM_MAX as ZOOM_MAX_CONST, ZOOM_MIN as ZOOM_MIN_CONST } from "../game/constants";
import type { FloorSyncView } from "../floor-sync";
import { createFloorSyncControls, type FloorSyncActions } from "./floor-sync";
import { fitCompactMenu } from "./compact-viewport";
import { watchControlVisibility } from "./control-visibility";

// v2: reset stale stored zooms so the 1.5x default takes effect for everyone.
const ZOOM_KEY = "pixeloffice.settings.zoom.v2";
const MOTION_KEY = "pixeloffice.settings.reducedMotion";
const HIDE_NPC_KEY = "pixeloffice.settings.hideNpcs";

// Slider bounds + default mirror the scene's camera constants.
const ZOOM_MIN = ZOOM_MIN_CONST;
const ZOOM_MAX = ZOOM_MAX_CONST;
const ZOOM_DEFAULT = CAMERA_ZOOM;

export interface SettingsValues {
  zoom: number;
  reducedMotion: boolean;
  hideNpcs: boolean;
}

export interface SettingsCallbacks extends FloorSyncActions {
  onZoom(zoom: number): void;
  onReducedMotion(on: boolean): void;
  onHideNpcs(hidden: boolean): void;
  /** Re-arm + start the onboarding tour ("Show tour" link). */
  onShowTour(): void;
}

export interface SettingsHandle {
  /** Re-apply the persisted values to the game/body (call after each (re)boot
   *  since the game handle is recreated). Does NOT toggle the popover. */
  applyToGame(): void;
  /** Current persisted values (used to seed minimap/roster NPC filtering). */
  values(): SettingsValues;
  renderFloorSync(view: Readonly<FloorSyncView>): void;
  fitPopup(): void;
  destroy(): void;
}

function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return ZOOM_DEFAULT;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

/** An explicit preference wins; otherwise the first render follows the OS. */
export function prefersReducedMotion(saved: string | null, system: boolean): boolean {
  return saved === "1" || (saved !== "0" && system);
}

function readValues(): SettingsValues {
  const read = (k: string): string | null => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  };
  return {
    zoom: clampZoom(Number(read(ZOOM_KEY) ?? ZOOM_DEFAULT)),
    reducedMotion: prefersReducedMotion(read(MOTION_KEY), window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false),
    hideNpcs: read(HIDE_NPC_KEY) === "1",
  };
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode — preference just won't persist */
  }
}

/** Read-only accessor used by other widgets (minimap/roster) without mounting. */
export function readHideNpcs(): boolean {
  try {
    return localStorage.getItem(HIDE_NPC_KEY) === "1";
  } catch {
    return false;
  }
}

export function mountSettings(parent: HTMLElement, cb: SettingsCallbacks): SettingsHandle {
  const state = readValues();
  // Apply the reduced-motion body class immediately on mount so CSS animations
  // are suppressed from the first paint when the user previously opted in.
  document.body.classList.toggle("reduced-motion", state.reducedMotion);

  // Trigger button in the top bar.
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "settings-trigger";
  trigger.setAttribute("aria-label", "Settings");
  trigger.textContent = "⚙";

  const pop = document.createElement("div");
  pop.className = "settings-pop";
  pop.hidden = true;
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Settings");

  const heading = document.createElement("div");
  heading.className = "settings-heading";
  heading.textContent = "Settings";

  // --- Zoom slider --------------------------------------------------------
  const zoomField = document.createElement("label");
  zoomField.className = "settings-field";
  const zoomLabel = document.createElement("span");
  zoomLabel.className = "settings-label";
  const zoomValueLabel = (): string => `Camera zoom · ${state.zoom.toFixed(1)}×`;
  zoomLabel.textContent = zoomValueLabel();
  const zoomInput = document.createElement("input");
  zoomInput.type = "range";
  zoomInput.min = String(ZOOM_MIN);
  zoomInput.max = String(ZOOM_MAX);
  zoomInput.step = "0.1";
  zoomInput.value = String(state.zoom);
  zoomInput.className = "settings-slider";
  zoomInput.addEventListener("input", () => {
    state.zoom = clampZoom(Number(zoomInput.value));
    zoomLabel.textContent = zoomValueLabel();
    write(ZOOM_KEY, String(state.zoom));
    cb.onZoom(state.zoom);
  });
  zoomField.append(zoomLabel, zoomInput);

  // --- Reduced motion toggle ---------------------------------------------
  const motionField = document.createElement("label");
  motionField.className = "settings-field settings-toggle";
  const motionText = document.createElement("span");
  motionText.className = "settings-label";
  motionText.textContent = "Reduce motion";
  const motionInput = document.createElement("input");
  motionInput.type = "checkbox";
  motionInput.checked = state.reducedMotion;
  motionInput.addEventListener("change", () => {
    state.reducedMotion = motionInput.checked;
    write(MOTION_KEY, state.reducedMotion ? "1" : "0");
    document.body.classList.toggle("reduced-motion", state.reducedMotion);
    cb.onReducedMotion(state.reducedMotion);
  });
  motionField.append(motionText, motionInput);

  // --- Hide NPCs toggle ---------------------------------------------------
  const npcField = document.createElement("label");
  npcField.className = "settings-field settings-toggle";
  const npcText = document.createElement("span");
  npcText.className = "settings-label";
  npcText.textContent = "Hide office bots";
  const npcInput = document.createElement("input");
  npcInput.type = "checkbox";
  npcInput.checked = state.hideNpcs;
  npcInput.addEventListener("change", () => {
    state.hideNpcs = npcInput.checked;
    write(HIDE_NPC_KEY, state.hideNpcs ? "1" : "0");
    cb.onHideNpcs(state.hideNpcs);
  });
  npcField.append(npcText, npcInput);

  const floor = createFloorSyncControls(cb);
  trigger.setAttribute("aria-expanded", "false");
  let stopWatching: (() => void) | undefined;
  function close() {
    stopWatching?.();
    stopWatching = undefined;
    pop.hidden = true;
    floor.collapse();
    trigger.setAttribute("aria-expanded", "false");
  }

  // --- Show tour link -----------------------------------------------------
  const tourRow = document.createElement("div");
  tourRow.className = "settings-field";
  const tourLink = document.createElement("button");
  tourLink.type = "button";
  tourLink.className = "settings-tour-link";
  tourLink.textContent = "Show tour again";
  tourLink.addEventListener("click", () => {
    close();
    cb.onShowTour();
  });
  tourRow.appendChild(tourLink);

  pop.append(heading, zoomField, motionField, npcField, floor.root, tourRow);

  const wrap = document.createElement("div");
  wrap.className = "settings-wrap";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "settings-trigger hud-toggle-btn";
  toggleBtn.setAttribute("aria-label", "Toggle HUD");
  toggleBtn.textContent = "👁";
  toggleBtn.title = "Hide HUD (Full Screen)";

  const setHudHidden = (hidden: boolean) => {
    parent.classList.toggle("hud-hidden", hidden);
    toggleBtn.textContent = hidden ? "👁‍🗨" : "👁";
    toggleBtn.title = hidden ? "Show HUD" : "Hide HUD (Full Screen)";
    if (hidden) close();
  };

  // Dismissing a compact warning can move focus here before Enter is
  // released. Don't let that same press hide the newly uncovered controls.
  toggleBtn.addEventListener("keydown", event => {
    if (event.key === "Enter" && event.repeat) event.preventDefault();
  });
  toggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const isHidden = !parent.classList.contains("hud-hidden");
    setHudHidden(isHidden);
  });

  // Phaser globally captures Space and arrow keys. Let native checkboxes,
  // buttons and sliders handle those keys while Settings has focus.
  wrap.addEventListener("keydown", event => {
    // Compact recovery leaves focus on the eye or gear. Phaser holds a fresh
    // direction until keyup. A repeat from before the input lock cleared or
    // a browser shortcut must not start a new walk.
    if (pop.hidden && parent.classList.contains("compact-office") &&
        (event.target === toggleBtn || event.target === trigger) &&
        !event.repeat && !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey &&
        WALK_KEY_CODES.has(event.keyCode)) return;
    if (event.key !== "Escape") event.stopPropagation();
  });
  wrap.addEventListener("keyup", event => {
    if (event.key === " ") event.stopPropagation();
  });
  wrap.append(toggleBtn, trigger, pop);
  parent.appendChild(wrap);

  function fit() {
    if (pop.hidden) return;
    if (!fitCompactMenu(parent,wrap,pop,308)) {
      pop.style.removeProperty("left");
      pop.style.removeProperty("max-height");
    }
  }
  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (pop.hidden) {
      pop.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      fit();
      stopWatching = watchControlVisibility(pop);
    } else close();
  });
  const onDocClick = (e: MouseEvent): void => {
    if (!pop.hidden && !wrap.contains(e.target as Node)) close();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (!pop.hidden && e.key === "Escape") {
      close();
      trigger.focus();
    }
  };
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onKey);
  const visual = window.visualViewport;
  window.addEventListener("resize",fit);
  visual?.addEventListener("resize",fit);
  visual?.addEventListener("scroll",fit);
  const fitObserver = new ResizeObserver(fit);
  fitObserver.observe(parent);
  fitObserver.observe(wrap);

  return {
    applyToGame(): void {
      cb.onZoom(state.zoom);
      cb.onReducedMotion(state.reducedMotion);
      cb.onHideNpcs(state.hideNpcs);
    },
    values(): SettingsValues {
      return { ...state };
    },
    renderFloorSync: floor.render,
    fitPopup: fit,
    destroy(): void {
      stopWatching?.();
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize",fit);
      visual?.removeEventListener("resize",fit);
      visual?.removeEventListener("scroll",fit);
      fitObserver.disconnect();
      wrap.remove();
    },
  };
}
