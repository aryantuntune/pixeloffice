import { intersectRect, rectHeight, rectWidth, safePlayRect, type PlayRect } from "../office-viewport";
import { visualRect } from "./compact-viewport";

const SEEN_KEY = "pixeloffice.onboarding.seen";

type Anchor = "canvas" | ".hud-status-pill" | ".hud-sidebar-toggle";

interface Step {
  name: "walk" | "status" | "team";
  anchor: Anchor;
  title: string;
  body: string;
}

const STEPS: Step[] = [
  {
    name: "walk", anchor: "canvas",
    title: "Move around",
    body: "Use WASD or the arrow keys. For touch, turn on Walking buttons in Settings.",
  },
  {
    name: "status", anchor: ".hud-status-pill",
    title: "Your status",
    body: "Set Available, Focus, Break or Away here. Meetings update it for you.",
  },
  {
    name: "team", anchor: ".hud-sidebar-toggle",
    title: "Happening now",
    body: "Open Team to find breaks and events. Choose Join to visit one.",
  },
];

/** Require a whole heading or button. For a scrollable list we only need
 * enough of it on screen to show meaningful content. */
function visibleAnchor(element: HTMLElement | null, view: PlayRect | null, allowClippedList = false) {
  if (!element || !view || element.closest("[hidden], [inert]")) return;
  const bounds = element.getBoundingClientRect();
  const box = intersectRect(bounds, view);
  if (!box || bounds.left < view.left || bounds.right > view.right) return;
  if (allowClippedList) {
    if (rectHeight(box) < 56) return; // Avoid targeting a sliver of a scrolled card.
  } else if (bounds.top < view.top || bounds.bottom > view.bottom) return;
  const style = getComputedStyle(element);
  if (style.visibility !== "visible" || style.display === "none" || style.opacity === "0") return;
  // A current overlay, e.g. an invitation, can cover an otherwise usable anchor.
  const doc = element.ownerDocument;
  if (doc.elementFromPoint && !element.contains(doc.elementFromPoint(
    box.left + rectWidth(box) / 2, box.top + rectHeight(box) / 2,
  ))) return;
  return box;
}

function teamStep(parent: HTMLElement, view: PlayRect, step: Step) {
  const team = parent.querySelector<HTMLElement>(step.anchor);
  const drawer = parent.querySelector<HTMLElement>(".hud-sidebar");
  const open = team?.getAttribute("aria-expanded") === "true";
  const empty = !!drawer?.querySelector(".hud-events .hud-empty");
  if (open && drawer && !drawer.classList.contains("collapsed")) {
    const clip = intersectRect(drawer.getBoundingClientRect(), view);
    const heading = visibleAnchor(drawer.querySelector(".hud-events > .hud-panel-title"), clip);
    // The heading can scroll out while several cards remain in full view.
    const box = heading ?? visibleAnchor(drawer.querySelector(".hud-events > .hud-panel-body"), clip, true);
    if (box) return {
      box, spot: heading ? "events" : "cards",
      body: empty
        ? "No events right now. New breaks and events will appear here."
        : "Join takes you to an event. Leave ends your participation.",
    };
  }
  const box = visibleAnchor(team, view);
  let body = step.body;
  if (!box) body = "Team lists breaks and events under Happening now.";
  else if (open) body = "Look for Happening now in Team to find breaks and events.";
  else if (empty) body = "Open Team to see breaks and events when they’re available.";
  return { box, spot: box ? "team" : "none", body };
}

function hasSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}
function markSeen(): void {
  try {
    localStorage.setItem(SEEN_KEY, "1");
  } catch {
    /* private mode */
  }
}

export interface OnboardingHandle {
  /** Signal that the local avatar moved — auto-advances step 1. Safe to call
   *  every move; only acts while the tour is on its first step. */
  notifyMoved(): void;
  /** Refit after compact controls, Team and notifications settle. */
  fit(): void;
  /** Force-start the tour (Settings "Show tour again"), ignoring the seen flag. */
  start(launcher?: HTMLButtonElement): void;
  destroy(): void;
}

export function mountOnboarding(
  parent: HTMLElement, mapReady: () => boolean = () => true, officeShortcuts: () => boolean = () => true,
): OnboardingHandle {
  const overlay = document.createElement("div");
  overlay.className = "onboard-overlay";
  overlay.hidden = true;

  const callout = document.createElement("div");
  callout.className = "onboard-callout";
  callout.setAttribute("role", "region");
  callout.setAttribute("aria-label", "Office tour");

  const titleEl = document.createElement("div");
  titleEl.className = "onboard-title";
  titleEl.setAttribute("aria-live", "polite");
  const bodyEl = document.createElement("div");
  bodyEl.className = "onboard-body";
  const footer = document.createElement("div");
  footer.className = "onboard-footer";
  const stepDots = document.createElement("div");
  stepDots.className = "onboard-dots";
  const btns = document.createElement("div");
  btns.className = "onboard-btns";
  const skipBtn = document.createElement("button");
  skipBtn.type = "button";
  skipBtn.className = "onboard-skip";
  skipBtn.textContent = "Skip";
  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "onboard-next";
  btns.append(skipBtn, nextBtn);
  footer.append(stepDots, btns);
  callout.append(titleEl, bodyEl, footer);
  overlay.appendChild(callout);
  parent.appendChild(overlay);

  let active = false;
  let destroyed = false;
  let pending: number | undefined;
  let stepIndex = 0;
  let resetScroll = false;
  const doc = parent.ownerDocument;
  let handoff: { listeners: AbortController; target?: HTMLElement; fromSettings: boolean } | undefined;

  function cancelHandoff() {
    handoff?.listeners.abort();
    handoff = undefined;
  }

  function pauseFocus(launcher?: HTMLButtonElement) {
    cancelHandoff();
    const listeners = new AbortController();
    handoff = { listeners, target: launcher, fromSettings: !!launcher };
    const options = { capture: true, signal: listeners.signal };
    doc.addEventListener("pointerdown", cancelHandoff, options);
    doc.addEventListener("keydown", cancelHandoff, options);
    doc.addEventListener("focusin", event => {
      if (event.target !== handoff?.target) cancelHandoff();
    }, options);
  }

  function focusCard() {
    callout.tabIndex = -1;
    callout.focus({ preventScroll: true });
  }

  // A wrapping warning can cover the first fallback a frame later. Recheck
  // only our own focus until the step returns or the user takes control.
  function handOffFocus(view: PlayRect | null) {
    if (!handoff) return;
    const current = doc.activeElement;
    if (current !== doc.body && current !== handoff.target && !overlay.contains(current)) return cancelHandoff();
    if (handoff.fromSettings && !overlay.hidden) {
      cancelHandoff();
      focusCard();
      return;
    }
    if (current === handoff.target && visibleAnchor(handoff.target, view)) {
      if (!overlay.hidden) cancelHandoff();
      return;
    }
    const controls = handoff.fromSettings
      ? [".settings-trigger:not(.hud-toggle-btn)", ".hud-toggle-btn"]
      : [".hud-sidebar-toggle", ".hud-toggle-btn", ".hud-status-pill"];
    for (const selector of controls) {
      const target = parent.querySelector<HTMLElement>(selector);
      if (!target || target.matches(":disabled") || !visibleAnchor(target, view)) continue;
      handoff.target = target;
      target.focus({ preventScroll: true });
      if (!overlay.hidden) cancelHandoff();
      return;
    }
    if (!overlay.hidden) {
      cancelHandoff();
      focusCard();
    }
  }

  // Refit the current step after HUD updates without opening or scrolling any panel.
  function fit() {
    if (!active || destroyed) return;
    const controls = [
      ".hud-topbar", ".hud-invitation", ".hud-sidebar", ".settings-wrap", ".settings-pop",
      ".hud-status-menu", ".hud-floor-menu", ".toast-stack", ".follow-chip", ".path-feedback", ".minimap",
      "#hud-bl-stack", ".hud-chat", ".walk-pad", ".hud-interact-prompt", ".admin-trigger", ".ms-trigger",
      ".compact-play-warning", ".call-panel", ".call-invitations", ".profile-card",
    ];
    const region = parent.getBoundingClientRect();
    const occupied = Array.from(parent.querySelectorAll<HTMLElement>(controls.join(","))).flatMap(el => {
      if (el.hidden || getComputedStyle(el).visibility === "hidden") return [];
      const box = el.getBoundingClientRect();
      return box.width && box.height ? [box] : [];
    });
    const view = intersectRect(region, visualRect());
    const safe = view && safePlayRect(view, occupied, 148, 8);
    const step = STEPS[stepIndex];
    // The first step must leave recovery reachable while the canvas is absent.
    const hidden = !mapReady() || parent.classList.contains("hud-hidden") || parent.classList.contains("chat-paused");
    if (hidden || !view || !safe || rectWidth(safe) < 170 || rectHeight(safe) < 98) {
      // A pause is not a Skip. Capture the owner before hiding it.
      if (!overlay.hidden && overlay.contains(doc.activeElement)) pauseFocus();
      if (!overlay.hidden) overlay.hidden = true;
      handOffFocus(view);
      return;
    }
    if (overlay.hidden) overlay.hidden = false;
    let instruction = step.body;
    if (step.name === "walk") {
      if (parent.querySelector(".walk-pad:not([hidden])")) instruction = "Tap an arrow for one step. Hold it to keep walking.";
      else if (!officeShortcuts()) instruction = "Use the arrow keys. For touch, turn on Walking buttons in Settings.";
    }
    const { box: button, spot, body } = step.name === "team" ? teamStep(parent, view, step) : {
      box: step.anchor === "canvas" ? undefined : visibleAnchor(parent.querySelector<HTMLElement>(step.anchor), view),
      spot: step.name,
      body: instruction,
    };
    if (overlay.dataset.spot !== spot) overlay.dataset.spot = spot;
    if (bodyEl.textContent !== body) bodyEl.textContent = body;
    const width = Math.min(288, rectWidth(safe) - 8);
    callout.style.width = width + "px";
    callout.style.maxHeight = (rectHeight(safe) - 8) + "px";
    const height = callout.offsetHeight;
    const x = button ? button.right - width : (safe.left + safe.right - width) / 2;
    const y = button ? button.bottom + 12 : safe.top + 16;
    const left = Math.max(safe.left + 4, Math.min(x, safe.right - width - 4));
    const top = Math.max(safe.top + 4, Math.min(y, safe.bottom - height - 4));
    callout.style.left = (left - region.left) + "px";
    callout.style.top = (top - region.top) + "px";
    // A hidden card has no scroll box. Reset once when the new step can
    // actually be read, even if map readiness delayed its first display.
    if (resetScroll) {
      callout.scrollTop = 0;
      resetScroll = false;
    }
    handOffFocus(view);

    // The step can still fit while its footer has scrolled out of view.
    // Keep the reader on this step without scrolling the card or Team.
    const focused = doc.activeElement;
    if (focused === skipBtn || focused === nextBtn) {
      const card = callout.getBoundingClientRect();
      const action = focused.getBoundingClientRect();
      if (action.top < card.top || action.bottom > card.bottom) focusCard();
    }
  }

  function renderStep(): void {
    const step = STEPS[stepIndex];
    overlay.dataset.step = step.name;
    titleEl.textContent = step.title;
    nextBtn.textContent = stepIndex === STEPS.length - 1 ? "Done" : "Next";
    stepDots.textContent = (stepIndex + 1) + " of " + STEPS.length;
    resetScroll = true;
    fit();
  }

  // Both Skip and Escape are explicit dismissals, just like Done.
  function finish(): void {
    if (!active || destroyed || overlay.hidden) return;
    cancelHandoff();
    const focused = overlay.contains(document.activeElement);
    active = false;
    overlay.hidden = true;
    markSeen();
    if (focused) {
      const anchor = STEPS[stepIndex].anchor;
      parent.querySelector<HTMLElement>(anchor === "canvas" ? ".settings-trigger:not(.hud-toggle-btn)" : anchor)
        ?.focus({ preventScroll: true });
    }
  }

  nextBtn.addEventListener("click", () => {
    if (!active || destroyed || overlay.hidden) return;
    if (stepIndex === STEPS.length - 1) finish();
    else { stepIndex++; renderStep(); }
  });
  skipBtn.addEventListener("click", finish);
  overlay.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); finish(); }
    if (e.repeat && e.key === "Enter") e.preventDefault();
  });

  function begin(launcher?: HTMLButtonElement) {
    if (destroyed) return;
    window.clearTimeout(pending);
    cancelHandoff();
    active = true;
    stepIndex = 0;
    // Closing Settings can leave focus on the hidden launcher or on the
    // document. Only a deliberate replay that displaced it owns this move.
    if (launcher && parent.contains(launcher) && launcher.closest("[hidden]") &&
        (doc.activeElement === launcher || doc.activeElement === doc.body)) pauseFocus(launcher);
    renderStep();
  }

  if (!hasSeen()) pending = window.setTimeout(begin, 600);

  return {
    notifyMoved() {
      if (active && stepIndex === 0 && !destroyed) {
        stepIndex++;
        renderStep();
      }
    },
    fit,
    start: begin,
    destroy() {
      destroyed = true;
      cancelHandoff();
      window.clearTimeout(pending);
      overlay.remove();
    },
  };
}
