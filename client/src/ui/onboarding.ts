import { rectHeight, rectWidth, safePlayRect } from "../office-viewport";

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
    body: "Use WASD or the arrow keys to take a step.",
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
  start(): void;
  destroy(): void;
}

export function mountOnboarding(parent: HTMLElement): OnboardingHandle {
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

  // Fit after the HUD settles, including late updates. The Team button
  // stays visible even if its Events panel is collapsed or scrolled away.
  function fit() {
    if (!active || destroyed) return;
    const controls = [
      ".hud-topbar", ".hud-invitation", ".hud-sidebar", ".settings-wrap", ".settings-pop",
      ".hud-status-menu", ".hud-floor-menu", ".toast-stack", ".follow-chip", ".minimap",
      "#hud-bl-stack", ".hud-chat", ".hud-interact-prompt", ".admin-trigger", ".ms-trigger",
      ".compact-play-warning", ".call-panel", ".call-invitations", ".profile-card",
    ];
    const region = parent.getBoundingClientRect();
    const occupied = Array.from(parent.querySelectorAll<HTMLElement>(controls.join(","))).flatMap(el => {
      if (el.hidden || getComputedStyle(el).visibility === "hidden") return [];
      const box = el.getBoundingClientRect();
      return box.width && box.height ? [box] : [];
    });
    const safe = safePlayRect(region, occupied, 148, 8);
    const step = STEPS[stepIndex];
    const anchor = step.anchor === "canvas" ? null : parent.querySelector<HTMLElement>(step.anchor);
    const button = anchor?.getBoundingClientRect();
    const hidden = parent.classList.contains("hud-hidden") || parent.classList.contains("chat-paused");
    if (hidden || !safe || rectWidth(safe) < 170 || rectHeight(safe) < 98) {
      // Leave room for controls and urgent notices. Resume the same step
      // when space returns. Only Skip and Done persist completion.
      if (!overlay.hidden) overlay.hidden = true;
      return;
    }
    if (overlay.hidden) overlay.hidden = false;
    const width = Math.min(288, rectWidth(safe) - 8);
    callout.style.width = width + "px";
    callout.style.maxHeight = (rectHeight(safe) - 8) + "px";
    const height = callout.offsetHeight;
    const x = button?.width ? button.right - width : (safe.left + safe.right - width) / 2;
    const y = button?.width ? button.bottom + 12 : safe.top + 16;
    const left = Math.max(safe.left + 4, Math.min(x, safe.right - width - 4));
    const top = Math.max(safe.top + 4, Math.min(y, safe.bottom - height - 4));
    callout.style.left = (left - region.left) + "px";
    callout.style.top = (top - region.top) + "px";
  }

  function renderStep(): void {
    const step = STEPS[stepIndex];
    overlay.dataset.step = step.name;
    titleEl.textContent = step.title;
    bodyEl.textContent = step.body;
    nextBtn.textContent = stepIndex === STEPS.length - 1 ? "Done" : "Next";
    stepDots.textContent = (stepIndex + 1) + " of " + STEPS.length;
    callout.scrollTop = 0;
    fit();
  }

  function finish(): void {
    if (!active || destroyed) return;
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

  function begin() {
    if (destroyed) return;
    window.clearTimeout(pending);
    active = true;
    stepIndex = 0;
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
      window.clearTimeout(pending);
      overlay.remove();
    },
  };
}
