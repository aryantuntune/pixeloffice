// ---------------------------------------------------------------------------
// Settings popover. A ⚙ button in the top bar (distinct from the bottom-right
// Admin button) opens a small popover with game preferences:
//   • camera zoom slider (1.0–2.0) → game.setZoom
//   • reduced-motion toggle → body.reduced-motion class (CSS) + game.setReducedMotion
//   • hide-NPCs toggle → game.setNpcVisibility + filter roster + minimap dots
//   • walking buttons → optional directions for touch and hybrid devices
// Local storage is best effort. The mounted controls own this tab's choices
// across reconnects and apply them on every boot. Desktop popups
// and floor sync have independent consent controls. A "Show tour" link
// re-arms the onboarding tour. Pure preferences UI: it stores/forwards intents
// through callbacks; no presence/meeting business logic lives here.
// ---------------------------------------------------------------------------

import {
  ARROW_KEY_CODES, CAMERA_ZOOM, INTERACT_KEY_CODE, WALK_KEY_CODES,
  ZOOM_MAX as ZOOM_MAX_CONST, ZOOM_MIN as ZOOM_MIN_CONST,
} from "../game/constants";
import type { FloorSyncView } from "../floor-sync";
import { watchPopupChoice, type DesktopPopups } from "../desktop-popups";
import { createDesktopPopupControls } from "./desktop-popups";
import { createFloorSyncControls, type FloorSyncActions } from "./floor-sync";
import { fitCompactMenu } from "./compact-viewport";
import { watchSettingsVisibility } from "./settings-visibility";
import { keyboardReference } from "./keyboard-reference";

// v2: reset stale stored zooms so the 1.5x default takes effect for everyone.
const ZOOM_KEY = "pixeloffice.settings.zoom.v2";
const MOTION_KEY = "pixeloffice.settings.reducedMotion";
const HIDE_NPC_KEY = "pixeloffice.settings.hideNpcs";
const WALK_PAD_KEY = "pixeloffice.settings.walkPad";
const SHORTCUTS_KEY = "pixeloffice.settings.officeShortcuts";

// Slider bounds + default mirror the scene's camera constants.
const ZOOM_MIN = ZOOM_MIN_CONST;
const ZOOM_MAX = ZOOM_MAX_CONST;
const ZOOM_DEFAULT = CAMERA_ZOOM;

export interface SettingsValues {
  zoom: number;
  reducedMotion: boolean;
  hideNpcs: boolean;
  walkPad: boolean;
  officeShortcuts: boolean;
}

export interface SettingsCallbacks extends FloorSyncActions {
  onZoom(zoom: number): void;
  onReducedMotion(on: boolean): void;
  onHideNpcs(hidden: boolean): void;
  onWalkPad?(visible: boolean): void;
  onOfficeShortcuts?(enabled: boolean): void;
  /** Re-arm + start the onboarding tour ("Show tour" link). */
  onShowTour(launcher?: HTMLButtonElement): void;
  /** Pause office keys while the keyboard reference owns input. */
  onGuideLock?(locked: boolean): void;
}

export interface SettingsHandle {
  readonly desktopPopups: DesktopPopups;
  /** Re-apply the current values to the game/body (call after each (re)boot
   *  since the game handle is recreated). Does NOT toggle the popover. */
  applyToGame(): void;
  /** Effective choices, even when storage is unavailable. */
  values(): SettingsValues;
  renderFloorSync(view: Readonly<FloorSyncView>): void;
  fitPopup(): void;
  endSession(): void;
  destroy(): void;
}

function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return ZOOM_DEFAULT;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

/** An explicit preference wins. Missing and invalid values follow the OS. */
export function prefersReducedMotion(saved: string | null, system: boolean): boolean {
  return saved === "1" || (saved !== "0" && system);
}

/** A missing preference is normal. An unavailable store can lose changes on reload. */
function read(key: string): string | null | undefined {
  try {
    return localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

function write(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function mountSettings(parent: HTMLElement, cb: SettingsCallbacks): SettingsHandle {
  const savedBots = read(HIDE_NPC_KEY);
  const savedPad = read(WALK_PAD_KEY);
  const savedShortcuts = read(SHORTCUTS_KEY);
  const saved = read(MOTION_KEY);
  let choice: "0" | "1" | null = saved === "0" || saved === "1" ? saved : null;
  const media = choice === null ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined;
  const state: SettingsValues = {
    zoom: clampZoom(Number(read(ZOOM_KEY) ?? ZOOM_DEFAULT)),
    reducedMotion: prefersReducedMotion(choice, media?.matches ?? false),
    hideNpcs: savedBots === "1",
    walkPad: savedPad === "1" || (savedPad !== "0" && !!window.matchMedia?.("(pointer: coarse)").matches),
    officeShortcuts: savedShortcuts !== "0",
  };
  let destroyed = false;

  // Trigger button in the top bar.
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "settings-trigger";
  trigger.setAttribute("aria-label", "Settings");
  trigger.title = "Settings";
  trigger.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" fill="none"
    stroke-width="1.8" stroke-linecap="round">
    <path d="M3 7h3m6 0h9M3 17h9m6 0h3"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>
  </svg>`;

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
  motionText.id = "office-motion-label";
  motionText.className = "settings-label";
  motionText.textContent = "Reduce motion";
  const source = document.createElement("span");
  source.id = "office-motion-source";
  source.className = "settings-motion-source";
  const motionInput = document.createElement("input");
  motionInput.type = "checkbox";
  motionInput.setAttribute("aria-labelledby", motionText.id);
  motionInput.setAttribute("aria-describedby", source.id);
  function renderMotion(persisted = true) {
    motionInput.checked = state.reducedMotion;
    source.textContent = choice === null
      ? (media ? "Follows system" : "Default")
      : (persisted ? "Office setting" : "This tab only");
    document.body.classList.toggle("reduced-motion", state.reducedMotion);
    parent.classList.toggle("allow-office-motion", choice === "0");
  }
  renderMotion();
  function systemChanged() {
    if (destroyed || choice !== null || !media || state.reducedMotion === media.matches) return;
    state.reducedMotion = media.matches;
    renderMotion();
    cb.onReducedMotion(state.reducedMotion);
  }
  let stopSystem: (() => void) | undefined;
  if (choice === null && media) {
    if (media.addEventListener) {
      media.addEventListener("change", systemChanged);
      stopSystem = () => media.removeEventListener("change", systemChanged);
    } else if (media.addListener) {
      media.addListener(systemChanged);
      stopSystem = () => media.removeListener(systemChanged);
    }
  }
  motionInput.addEventListener("change", () => {
    if (destroyed || !parent.contains(motionInput)) return;
    state.reducedMotion = motionInput.checked;
    choice = state.reducedMotion ? "1" : "0";
    stopSystem?.();
    stopSystem = undefined;
    renderMotion(write(MOTION_KEY, choice));
    cb.onReducedMotion(state.reducedMotion);
  });
  motionField.append(motionText, source, motionInput);

  const walkField = document.createElement("label");
  walkField.className = "settings-field settings-toggle";
  const walkText = document.createElement("span");
  walkText.id = "office-walk-label";
  walkText.className = "settings-label";
  walkText.textContent = "Walking buttons";
  const walkInput = document.createElement("input");
  walkInput.type = "checkbox";
  walkInput.setAttribute("aria-labelledby", walkText.id);
  walkInput.checked = state.walkPad;
  const walkNote = document.createElement("span");
  walkNote.className = "settings-motion-source";
  walkNote.id = "office-walk-storage";
  walkNote.setAttribute("role", "status");
  walkInput.setAttribute("aria-describedby", walkNote.id);
  if (savedPad === undefined) walkNote.textContent = "This tab only";
  walkInput.addEventListener("change", () => {
    if (destroyed || !parent.contains(walkInput)) return;
    state.walkPad = walkInput.checked;
    const saved = write(WALK_PAD_KEY, state.walkPad ? "1" : "0");
    walkNote.textContent = saved && savedPad !== undefined ? "" : "This tab only";
    cb.onWalkPad?.(state.walkPad);
  });
  walkField.append(walkText, walkNote, walkInput);

  // --- Hide NPCs toggle ---------------------------------------------------
  const npcField = document.createElement("div");
  const npcLabel = document.createElement("label");
  npcLabel.className = "settings-field settings-toggle";
  const npcText = document.createElement("span");
  npcText.className = "settings-label";
  npcText.textContent = "Hide office bots";
  const npcInput = document.createElement("input");
  npcInput.type = "checkbox";
  npcInput.checked = state.hideNpcs;
  const occupancy = document.createElement("div");
  occupancy.id = "office-bot-occupancy";
  occupancy.className = "settings-bot-note";
  occupancy.textContent = "Hidden bots still occupy tiles.";
  const npcNote = document.createElement("div");
  npcNote.id = "office-bot-storage";
  npcNote.className = "settings-bot-note";
  npcNote.setAttribute("role", "status");
  function describeStorage(available: boolean) {
    npcNote.textContent = available ? "" : "Bot visibility may reset on reload.";
    npcInput.setAttribute("aria-describedby", available ? occupancy.id : occupancy.id + " " + npcNote.id);
  }
  describeStorage(savedBots !== undefined);
  npcInput.addEventListener("change", () => {
    if (destroyed || !parent.contains(npcInput)) return;
    state.hideNpcs = npcInput.checked;
    const saved = write(HIDE_NPC_KEY, state.hideNpcs ? "1" : "0");
    describeStorage(saved && savedBots !== undefined);
    cb.onHideNpcs(state.hideNpcs);
  });
  npcLabel.append(npcText, npcInput);
  npcField.append(npcLabel, occupancy, npcNote);

  const floor = createFloorSyncControls(cb);
  const popups = createDesktopPopupControls();
  const { guide, setShortcuts } = keyboardReference(state.officeShortcuts);
  const shortcuts = document.createElement("div");
  shortcuts.className = "settings-shortcuts";
  shortcuts.innerHTML = `
    <label class="settings-field settings-toggle">
      <span class="settings-label">Office letter and number shortcuts</span>
      <input type="checkbox" aria-describedby="office-shortcut-help office-shortcut-storage">
    </label>
    <p id="office-shortcut-help">When enabled, use W A S D, E and 1–4 in the office.
      Arrow keys and action buttons still work. This setting does not affect games, whiteboards or Studio.</p>
    <p id="office-shortcut-storage" role="status"></p>
  `;
  const shortcutInput = shortcuts.querySelector("input")!;
  const shortcutNote = shortcuts.querySelector("#office-shortcut-storage")!;
  shortcutInput.checked = state.officeShortcuts;
  if (savedShortcuts === undefined) shortcutNote.textContent = "This tab only. Saved shortcuts are unavailable.";
  shortcutInput.addEventListener("change", () => {
    if (destroyed || !parent.contains(shortcutInput)) return;
    state.officeShortcuts = shortcutInput.checked;
    const saved = write(SHORTCUTS_KEY, state.officeShortcuts ? "1" : "0");
    shortcutNote.textContent = !saved ? "This tab only. Your shortcut preference could not be saved." :
      savedShortcuts === undefined ? "This tab only. Saved shortcuts are unavailable." : "";
    setShortcuts(state.officeShortcuts);
    cb.onOfficeShortcuts?.(state.officeShortcuts);
  });
  const summary = guide.querySelector("summary")!;
  let guideLocked = false;
  const ownsGuide = () => !destroyed && !pop.hidden && parent.contains(guide) &&
    !parent.classList.contains("hud-hidden") && !guide.closest("[inert]");
  function lockGuide(locked: boolean) {
    if (guideLocked === locked) return;
    guideLocked = locked;
    cb.onGuideLock?.(locked);
  }
  summary.addEventListener("focus", () => lockGuide(ownsGuide()));
  summary.addEventListener("blur", () => lockGuide(ownsGuide() && guide.open));
  summary.addEventListener("click", event => {
    if (!ownsGuide()) event.preventDefault();
  });
  guide.addEventListener("toggle", () => {
    if (!ownsGuide()) guide.open = false;
    lockGuide(ownsGuide() && (guide.open || parent.ownerDocument.activeElement === summary));
    // An expanded guide can otherwise start completely below the fold.
    // Reveal it once in Settings' own scrollport and leave later scrolling alone.
    if (!guide.open) return;
    const panel = pop.getBoundingClientRect();
    const bounds = guide.getBoundingClientRect();
    if (bounds.bottom > panel.bottom) {
      const inset = pop.clientTop + parseFloat(getComputedStyle(pop).paddingTop);
      pop.scrollTop += Math.max(0, bounds.top - panel.top - inset);
    }
  });
  const stopWatchingPopups = watchPopupChoice(popups.controller);
  pop.id = "office-settings";
  trigger.setAttribute("aria-controls", pop.id);
  trigger.setAttribute("aria-expanded", "false");
  let stopWatching: (() => void) | undefined;
  function close() {
    stopWatching?.();
    stopWatching = undefined;
    pop.hidden = true;
    if (parent.ownerDocument.activeElement === summary) summary.blur();
    guide.open = false;
    lockGuide(false);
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
    if (destroyed || pop.hidden || !parent.contains(tourLink)) return;
    const launcher = parent.ownerDocument.activeElement === tourLink ? tourLink : undefined;
    close();
    cb.onShowTour(launcher);
  });
  tourRow.appendChild(tourLink);

  pop.append(heading, zoomField, motionField, walkField, npcField, floor.root, popups.root, shortcuts, guide, tourRow);

  const wrap = document.createElement("div");
  wrap.className = "settings-wrap";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "settings-trigger hud-toggle-btn";
  toggleBtn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" fill="none"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M2 12Q12 -2 22 12Q12 26 2 12Z"/><circle cx="12" cy="12" r="3"/>
    <path class="eye-slash" d="M4 4l16 16"/>
  </svg>`;

  const setHudHidden = (hidden: boolean) => {
    const focused = parent.ownerDocument.activeElement;
    parent.classList.toggle("hud-hidden", hidden);
    toggleBtn.title = hidden ? "Show HUD" : "Hide HUD";
    toggleBtn.setAttribute("aria-label", toggleBtn.title);
    if (!hidden) return;
    close();

    // CSS owns which groups disappear, including controls borrowed by Tools.
    // A pointer or assistive activation need not focus the button first.
    const current = parent.ownerDocument.activeElement;
    if (focused && parent.contains(focused) && (current === focused || current === parent.ownerDocument.body) &&
        getComputedStyle(focused).visibility === "hidden") {
      toggleBtn.focus({ preventScroll: true });
    }
  };
  setHudHidden(parent.classList.contains("hud-hidden"));

  // Hiding controls or dismissing a compact warning can move focus here
  // before keyup. A repeat from that same press must not toggle the HUD.
  function preventRepeat(event: KeyboardEvent) {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  }
  toggleBtn.addEventListener("keydown", preventRepeat);
  trigger.addEventListener("keydown", preventRepeat);
  summary.addEventListener("keydown", preventRepeat);
  shortcutInput.addEventListener("keydown", preventRepeat);
  toggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!parent.contains(toggleBtn) || toggleBtn.closest("[hidden], [inert]")) return;
    const isHidden = !parent.classList.contains("hud-hidden");
    setHudHidden(isHidden);
  });

  // Let native checkboxes, buttons and sliders own the keys while Settings is open.
  wrap.addEventListener("keydown", event => {
    // Escape returns focus to the gear, and hiding the HUD can focus the eye.
    // A fresh walk or station press can reach Phaser from either button.
    // Shift remains available for walking, but E is a plain shortcut.
    const control = parent.ownerDocument.activeElement;
    const fromToolbar = control === toggleBtn || (control === trigger && !parent.classList.contains("hud-hidden"));
    const walking = state.officeShortcuts ? WALK_KEY_CODES : ARROW_KEY_CODES;
    const station = state.officeShortcuts && event.keyCode === INTERACT_KEY_CODE &&
      !event.shiftKey && !event.defaultPrevented;
    if (pop.hidden && fromToolbar && event.target === control && (walking.has(event.keyCode) || station) &&
        !event.repeat && !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey &&
        parent.contains(control) && !control.closest('[hidden], [inert], :disabled, [aria-disabled="true"]') &&
        control.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false) return;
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
  function refreshPermission() {
    if (!document.hidden) popups.controller.restore();
  }
  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (pop.hidden) {
      pop.hidden = false;
      refreshPermission();
      trigger.setAttribute("aria-expanded", "true");
      fit();
      stopWatching = watchSettingsVisibility(pop);
    } else close();
  });
  const onOutside = (e: Event): void => {
    if (!pop.hidden && !wrap.contains(e.target as Node)) close();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (!pop.hidden && e.key === "Escape") {
      close();
      trigger.focus();
    }
  };
  document.addEventListener("click", onOutside, true);
  document.addEventListener("focusin", onOutside, true);
  document.addEventListener("keydown", onKey);
  document.addEventListener("visibilitychange", refreshPermission);
  window.addEventListener("focus", refreshPermission);
  window.addEventListener("pageshow", refreshPermission);
  const visual = window.visualViewport;
  window.addEventListener("resize",fit);
  visual?.addEventListener("resize",fit);
  visual?.addEventListener("scroll",fit);
  const fitObserver = new ResizeObserver(fit);
  fitObserver.observe(parent);
  fitObserver.observe(wrap);

  return {
    desktopPopups: popups.controller,
    applyToGame(): void {
      if (destroyed) return;
      cb.onReducedMotion(state.reducedMotion);
      cb.onZoom(state.zoom);
      cb.onHideNpcs(state.hideNpcs);
      cb.onWalkPad?.(state.walkPad);
      cb.onOfficeShortcuts?.(state.officeShortcuts);
    },
    values(): SettingsValues {
      return { ...state };
    },
    renderFloorSync: floor.render,
    fitPopup: fit,
    endSession() {
      if (guide.open || guideLocked) close();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      close();
      stopSystem?.();
      parent.classList.remove("allow-office-motion");
      document.body.classList.remove("reduced-motion");
      stopWatchingPopups();
      popups.controller.disconnect();
      stopWatching?.();
      document.removeEventListener("click", onOutside, true);
      document.removeEventListener("focusin", onOutside, true);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", refreshPermission);
      window.removeEventListener("focus", refreshPermission);
      window.removeEventListener("pageshow", refreshPermission);
      window.removeEventListener("resize",fit);
      visual?.removeEventListener("resize",fit);
      visual?.removeEventListener("scroll",fit);
      fitObserver.disconnect();
      wrap.remove();
    },
  };
}
