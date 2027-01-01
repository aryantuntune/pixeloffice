import { compactMenu, compactOffice, intersectRect, rectHeight, rectWidth, safePlayRect, type PlayRect } from "../office-viewport";
import { fitsOfficeUpdate, minimumUpdateSlot, mountOfficeTools } from "./compact-tools";
import { compactMapPlacement } from "./compact-map-placement";
import { mountRowScroll } from "./compact-row-scroll";
import { measureControlReveal } from "./control-visibility";
import { fitWalkPad } from "./walk-pad-layout";

interface CompactOptions {
  resizeGame(): void;
  /** The map's live status shares its reserved rectangle outside the canvas. */
  mapReadiness?: HTMLElement;
  onInputLock(locked: boolean): void;
  /** Tight play area only, independent of overlay locks and warning dismissal. */
  onTightChange?(tight: boolean): void;
  /** Panels overlapping the canvas in canvas-local CSS pixels. */
  onLabelObstacles?(rects: PlayRect[]): void;
  /** Open HUD menus must use the final measured anchor, including position-only changes. */
  onSettled?(): void;
  onInvitationPriority?(deferMap: boolean): void;
}

const controls = [
  ".hud-topbar", ".hud-toolbar", ".hud-primary", ".hud-invitation", ".settings-wrap", ".hud-sidebar-toggle", ".hud-sidebar",
  ".hud-chat", "#hud-bl-stack", ".minimap", ".admin-trigger", ".ms-trigger", ".hud-interact-prompt",
].join(",");
const transientPanels = ".toast-stack,.follow-chip,.path-feedback,.onboard-callout";
const protectedUpdates = ".toast-stack:is(.has-announcement, .has-peer)";
const updateObstacles = ".call-root,.call-invitations,.map-retry";
const compactPopovers = ".hud-floor-menu,.hud-status-menu,.settings-pop";
export const stationObstacles = [controls, compactPopovers, transientPanels, ".hud-toggle-btn", ".walk-pad",
  ".compact-play-warning", ".office-tools-trigger", ".map-retry"].join(",");
const visibleProperties = ["--office-visible-left", "--office-visible-top", "--office-visible-width", "--office-visible-height"];
const mapProperties = ["--compact-map-left", "--compact-map-down", "--compact-launcher-down", "--compact-chat-limit"];
const viewportProperties = [
  "--compact-place-height", "--held-status-width", "--held-status-height",
  ...mapProperties,
  ...visibleProperties, "--compact-team-top", "--compact-dock-top", "--compact-notice-cap",
];
const noticeProperties = ["--notice-top", "--notice-center", "--notice-width", "--notice-height", "--notice-bottom"];
const playProperties = ["--office-play-left", "--office-play-top", "--office-play-width", "--office-play-height"];

export function visualRect(): PlayRect {
  const v = window.visualViewport;
  const left = Number.isFinite(v?.offsetLeft) ? v!.offsetLeft : 0;
  const top = Number.isFinite(v?.offsetTop) ? v!.offsetTop : 0;
  // A real zero visual dimension is not permission to use the obscured
  // layout viewport (e.g. during a mobile keyboard/navigation transition).
  const width = v && Number.isFinite(v.width) ? Math.max(0,v.width) : window.innerWidth;
  const height = v && Number.isFinite(v.height) ? Math.max(0,v.height) : window.innerHeight;
  return { left, top, right: left + width, bottom: top + height };
}

export function renderedRect(el: HTMLElement | null): PlayRect | null {
  if (!el || el.hidden) return null;
  const css = window.getComputedStyle(el);
  if (css.display === "none" || css.visibility === "hidden" || css.opacity === "0") return null;
  const { left, top, right, bottom } = el.getBoundingClientRect();
  const r = { left, top, right, bottom };
  return intersectRect(r,r);
}

/** Existing HUD popovers stay anchored to their trigger and scroll in the
 * visual viewport; on desktop remove only the styles we set. */
export function fitCompactMenu(hud: HTMLElement, anchor: HTMLElement, menu: HTMLElement, preferredWidth: number): boolean {
  if (!hud.classList.contains("compact-office")) {
    for (const name of ["width","top","bottom","right","min-width"]) menu.style.removeProperty(name);
    return false;
  }
  const view = visualRect();
  const region = intersectRect(view,renderedRect(hud) ?? view) ?? view;
  const bounds = renderedRect(anchor);
  const fit = bounds && compactMenu(region,bounds,preferredWidth);
  if (!fit) {
    // Remain compact while the visual viewport is temporarily unusable.
    // The next observed size restores the normal popup; don't fall back to
    // the hidden layout viewport or retain a large stale menu.
    menu.style.width = menu.style.maxHeight = "1px";
    menu.style.minWidth = "0";
    menu.style.left = "0";
    menu.style.right = "auto";
    menu.style.top = "100%";
    menu.style.bottom = "auto";
    return true;
  }
  menu.style.width = fit.width + "px";
  menu.style.minWidth = "0";
  menu.style.left = fit.left + "px";
  menu.style.right = "auto";
  menu.style.top = fit.above ? "auto" : "calc(100% + " + fit.gap + "px)";
  menu.style.bottom = fit.above ? "calc(100% + " + fit.gap + "px)" : "auto";
  menu.style.maxHeight = fit.maxHeight + "px";
  return true;
}

function property(el: HTMLElement, name: string, n: number) {
  const text = n + "px";
  if (el.style.getPropertyValue(name) !== text) el.style.setProperty(name,text);
}

/** Only the visible bounds outlive the game. Without VisualViewport,
 * the paused draft can rely on the CSS dynamic viewport fallback. */
export function setPausedViewport(hud: HTMLElement, view: VisualViewport | null) {
  if (!view) {
    visibleProperties.forEach(name => hud.style.removeProperty(name));
    return;
  }
  [view.offsetLeft, view.offsetTop, view.width, view.height].forEach((n,i) => property(hud,visibleProperties[i],n));
}

/** Session-owned measured compact HUD. Resize the actual parent rather than
 * changing Phaser's projection; its native Scale.RESIZE and floor framing
 * continue to own world coordinates, follow and hit testing. */
export function mountCompactViewport(hud: HTMLElement, game: HTMLElement, options: CompactOptions) {
  let destroyed = false, frame = 0, tight = false, locked = false;
  let applied: PlayRect | null = null;
  const layers = options.mapReadiness ? [game, options.mapReadiness] : [game];
  const plaque = options.mapReadiness?.querySelector<HTMLElement>(".map-plaque") ?? null;
  const chat = hud.querySelector<HTMLInputElement>(".hud-chat-input");
  const chatHint = chat?.placeholder ?? "";
  const rows = mountRowScroll(hud);
  const tools = mountOfficeTools(hud, () => { lock(); schedule(); });
  const notice = document.createElement("p");
  notice.className = "compact-play-warning";
  notice.setAttribute("role","status");
  notice.hidden = true;
  const explanation = document.createElement("span");
  explanation.textContent = "Walking paused. Use the eye button to hide the HUD.";
  const brief = document.createElement("span");
  brief.setAttribute("aria-hidden", "true");
  brief.textContent = "Walking paused. Hide HUD.";
  notice.append(explanation, brief);
  // Removing a focused child may omit focusout in WebKit. Watch only
  // its parent chain while the warning is displaced. No subtree polling.
  const focusRemoval = new MutationObserver(() => {
    if (!hud.contains(document.activeElement)) schedule("focus");
  });
  type WarningUpdate = "layout" | "focus";
  let warningDeferred: WarningUpdate | undefined;
  let dismissed = false, pointerFocus = false;
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "Dismiss warning";
  dismiss.hidden = true;
  dismiss.addEventListener("click", () => {
    if (destroyed || notice.hidden || dismiss.hidden) return;
    dismissed = true;
    warningDeferred = undefined;
    focusRemoval.disconnect();
    notice.hidden = true;
    focusEye();
  });
  function focusEye() {
    hud.querySelector<HTMLElement>(".hud-toggle-btn")?.focus({preventScroll:true});
  }
  notice.append(dismiss);
  hud.append(notice);

  function lock(view = visualRect()) {
    if (destroyed) return;
    const compact = compactOffice(rectWidth(view),rectHeight(view));
    const hidden = hud.classList.contains("hud-hidden");
    const walking = !!hud.querySelector(".walk-pad:not([hidden])");
    const overlay = (compact || walking) && !hidden && Array.from(hud.querySelectorAll<HTMLElement>(
      compact ? ".minimap:not(.collapsed),.hud-sidebar:not(.collapsed)," + compactPopovers : compactPopovers,
    )).some(el => !!renderedRect(el));
    // A deliberate visible overlay owns the interaction surface already.
    // Keep the tiny-viewport notice above ordinary controls, but out of an
    // open map, Team drawer or anchored menu. Closing the overlay restores
    // the notice without releasing the separate tight/zero-size lock.
    const reserved = compact || walking;
    if (!reserved || !tight) dismissed = false;
    const hide = !reserved || !tight || overlay || dismissed || !!tools?.open;
    if (hide && document.activeElement === dismiss) focusEye();
    if (hide) {
      focusRemoval.disconnect();
      warningDeferred = undefined;
    }
    notice.hidden = hide;
    const desired = !!tools?.open || reserved && (rectWidth(view) <= 0 || rectHeight(view) <= 0 || tight || overlay);
    if (desired !== locked) {
      locked = desired;
      options.onInputLock(locked);
    }
  }

  function apply(r: PlayRect | null) {
    if (!r) {
      if (!applied) return;
      applied = null;
      for (const el of layers) {
        el.classList.remove("compact-play");
        playProperties.forEach(name => el.style.removeProperty(name));
      }
    } else {
      if (applied && r.left === applied.left && r.right === applied.right &&
          r.top === applied.top && r.bottom === applied.bottom) return;
      applied = r;
      const bounds = [r.left, r.top, rectWidth(r), rectHeight(r)];
      for (const el of layers) {
        el.classList.add("compact-play");
        bounds.forEach((n,i) => property(el,playProperties[i],n));
      }
    }
    options.resizeGame();
  }

  function centerWarning() {
    for (const name of ["top","left","width","max-height"]) notice.style.removeProperty(name);
  }

  // When no slot clears every control, give the keyboard target room
  // alongside the two HUD recovery buttons. Only the notice moves.
  function fitWarningToFocus(region: PlayRect) {
    if (notice.hidden || dismiss.hidden) return;
    // A nested target can disappear without a resize while a press is
    // held. Recheck the current owner on release, preserving any full fit.
    if (hud.matches(":active")) {
      warningDeferred ??= "focus";
      return;
    }
    warningDeferred = undefined;
    focusRemoval.disconnect();
    const target = document.activeElement;
    if (target === dismiss) return;
    centerWarning();
    if (pointerFocus || !(target instanceof HTMLElement) || !hud.contains(target) ||
        target.closest("dialog,[hidden]") || !target.matches(":focus-visible")) return;
    const box = renderedRect(target), centered = renderedRect(notice);
    if (!box || !centered || !intersectRect(box,region)) return;
    const style = getComputedStyle(target);
    const gap = Math.max(4, (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0));
    const focus = { left: box.left-gap, top: box.top-gap, right: box.right+gap, bottom: box.bottom+gap };
    if (!intersectRect(focus,centered)) return;
    const priority = [focus];
    for (const button of Array.from(hud.querySelectorAll<HTMLElement>(".hud-toggle-btn,.settings-wrap"))) {
      const rect = renderedRect(button);
      if (rect) priority.push(rect);
    }
    // A 44px Dismiss action, margins and padding fit in a shorter
    // scrollport than the text's minimum readable width.
    const minimum = { width: 96, height: 72 };
    const slot = safePlayRect(region, priority, minimum, 0);
    // Keep the existing scrollable escape if there is no usable alternative.
    if (!slot || rectWidth(slot) < minimum.width || rectHeight(slot) < minimum.height) return;
    // Direct HUD children already trigger a full layout.
    for (let parent = target.parentElement; parent && parent !== hud; parent = parent.parentElement) {
      focusRemoval.observe(parent,{childList:true});
    }
    property(notice,"left",(slot.left + slot.right) / 2 - region.left);
    property(notice,"top",(slot.top + slot.bottom) / 2 - region.top);
    property(notice,"width",Math.min(220,rectWidth(slot)));
    property(notice,"max-height",rectHeight(slot));
  }

  // A short notice may use space in the existing scrollable dock. Keep
  // the invitation budget constant even before a meeting appears. Only
  // the drawn status uses that budget, never the walking or camera fit.
  let invitationBounds: PlayRect | null = null;
  let ordinaryDock: PlayRect | null = null;
  function fitShortWarning(region: PlayRect, occupied: PlayRect[], dock: PlayRect | null, canSize: boolean) {
    if (!dock || !chat || rows.active()) return;
    const panel = chat.closest<HTMLElement>(".hud-chat");
    if (!panel || (!invitationBounds && !renderedRect(hud.querySelector(".hud-invitation")))) return;
    notice.setAttribute("data-brief", "");
    const label = notice.getBoundingClientRect();
    notice.removeAttribute("data-brief");
    if (!label.width || !label.height) return;

    const gap = 4;
    const space = (boxes: PlayRect[]) => {
      const r = safePlayRect(region, boxes, label, gap);
      return r && rectWidth(r) >= label.width && rectHeight(r) >= label.height ? r : undefined;
    };
    // Outside the dense layout, use an existing gap only.
    if (!invitationBounds) return space(occupied);
    const blocked = [...occupied, invitationBounds];
    const free = space(blocked);
    if (free || !canSize) return free ?? space(occupied);

    // Account for safe areas, real line height and fractional boundaries.
    // Test the proposed rectangle before changing any element.
    const top = Math.ceil(invitationBounds.bottom) + 2 * gap + Math.ceil(label.height);
    const height = Math.floor(dock.bottom - top);
    if (top <= dock.top || height <= 0) return space(occupied);
    const style = getComputedStyle(panel);
    const pad = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const actions = Array.from(panel.querySelectorAll<HTMLElement>("input,button"), renderedRect);
    const tallest = Math.max(0, ...actions.map(r => r ? rectHeight(r) : 0));
    if (!tallest || !Number.isFinite(pad) || height < tallest + pad) return space(occupied);
    const index = occupied.indexOf(dock);
    const compact = { ...dock, top: dock.bottom - height };
    blocked[index] = compact;
    if (!space(blocked)) return space(occupied);

    property(hud, "--compact-notice-cap", height);
    const actual = renderedRect(panel);
    if (actual) {
      blocked[index] = actual;
      const slot = space(blocked);
      if (slot && panel.clientHeight >= tallest + pad && panel.scrollWidth <= panel.clientWidth) {
        ordinaryDock = dock;
        occupied[index] = actual;
        return slot;
      }
    }
    hud.style.removeProperty("--compact-notice-cap");
    return space(occupied);
  }

  function placeWarning(
    region: PlayRect, occupied: PlayRect[], safe: PlayRect | null, dock: PlayRect | null, canSize: boolean,
  ) {
    if (notice.hidden) return;
    // A resize or observation can arrive between press and release. Leave
    // the dismissible notice alone until the original target is released.
    warningDeferred = !dismiss.hidden && hud.matches(":active") ? "layout" : undefined;
    if (warningDeferred) return;
    focusRemoval.disconnect();
    // Recheck the default centered text against every visible control.
    // Calendar and attendance may be absent, hidden or off to one side.
    centerWarning();
    const focused = document.activeElement === dismiss;
    dismiss.hidden = true;
    notice.removeAttribute("data-brief");
    const short = !focused && fitShortWarning(region, occupied, dock, canSize);
    const box = renderedRect(notice);
    const obstacles = box && occupied.filter(control => intersectRect(box,control));
    if (box && obstacles?.length) {
      const bottom = Math.min(...obstacles.map(control => control.top)) - 6;
      const above = { ...box, top: bottom - rectHeight(box), bottom };
      if (above.top >= region.top && !occupied.some(control => intersectRect(above,control))) {
        property(notice,"top",(above.top + above.bottom) / 2 - region.top);
      } else {
        // A long narrow gap can be the largest play area but unusable
        // for text. Prefer a smaller, readable slot before covering actions.
        const readable = (slot: PlayRect) => rectWidth(slot) >= 96 && rectHeight(slot) >= 96;
        if (safe && !readable(safe)) safe = safePlayRect(region,occupied,96);
        // A short landscape gap may still fit the full warning. Measure the
        // actual wrap at the available width, including larger system text.
        let fits = false;
        if (safe && rectWidth(safe) >= 96) {
          property(notice,"width",Math.min(220,rectWidth(safe)));
          fits = readable(safe) || notice.getBoundingClientRect().height <= rectHeight(safe);
        }
        if (safe && fits) {
          property(notice,"left",(safe.left + safe.right) / 2 - region.left);
          property(notice,"top",(safe.top + safe.bottom) / 2 - region.top);
          property(notice,"max-height",rectHeight(safe));
        } else if (short) {
          notice.style.removeProperty("width");
          notice.setAttribute("data-brief", "");
          property(notice,"left",(short.left + short.right) / 2 - region.left);
          property(notice,"top",(short.top + short.bottom) / 2 - region.top);
        } else {
          notice.style.removeProperty("width");
          dismiss.hidden = false;
          if (!focused) fitWarningToFocus(region);
        }
      }
    }
    // Browsers may blur the button while measuring the text without it.
    // Never steal focus from another control or an opening dialog.
    if (focused && (document.activeElement === dismiss || document.activeElement === document.body)) {
      if (dismiss.hidden) focusEye();
      else dismiss.focus({preventScroll:true});
    }
  }

  function fitUpdates(region: PlayRect, safe: PlayRect | null, hidden: boolean, desktop = false) {
    // Transient notices share the measured play area. They never resize the
    // camera or cover a primary control. No extra geometry reads on movement.
    const updates = hud.querySelector(protectedUpdates);
    const obstacles = updates
      ? Array.from(hud.querySelectorAll<HTMLElement>(updateObstacles)).map(renderedRect).filter((r): r is PlayRect => !!r)
      : [];
    const map = updates && renderedRect(plaque);
    if (map) obstacles.push(map);
    if (desktop) {
      // Removing and reapplying fitted properties on each measurement
      // restarts transitions on the observed stack, even at rest.
      if (!obstacles.length) {
        noticeProperties.forEach(name => hud.style.removeProperty(name));
        tools?.fitNotices(false);
        return;
      }
      // The usual desktop column is at most 400px wide. An incoming call
      // or map retry may occupy its top even on a wide display.
      const center = (region.left + region.right) / 2;
      const top = region.top + (parseFloat(hud.style.getPropertyValue("--team-top")) || 64);
      const occupied = Array.from(hud.querySelectorAll<HTMLElement>(controls + ",.walk-pad"))
        .filter(el => !el.closest(".office-tools")).map(renderedRect).filter((r): r is PlayRect => !!r);
      // The dialog temporarily borrows both the stack and the follow label.
      // Refit their desktop positions when it returns them to the HUD.
      if (tools?.open) return;
      const chip = hud.querySelector<HTMLElement>(":scope > .follow-chip:not([hidden]), :scope > .path-feedback:not(:empty)");
      // Hiding the main HUD leaves the follow label and updates visible.
      if (chip) {
        const box = hud.classList.contains("fold-office-notices") ? chip.getBoundingClientRect() : renderedRect(chip);
        if (box) occupied.push(box);
      }
      safe = safePlayRect({ left: center - 200, right: center + 200, top, bottom: region.bottom },
        occupied.concat(obstacles), minimumUpdateSlot);
    } else if (safe && obstacles.length) {
      safe = safePlayRect(safe, obstacles);
    }
    property(hud,"--notice-center",safe ? (safe.left + safe.right) / 2 - region.left : rectWidth(region) / 2);
    property(hud,"--notice-width",safe ? rectWidth(safe) : 0);
    property(hud,"--notice-top",safe ? safe.top - region.top + (desktop ? 0 : 6) : 0);
    property(hud,"--notice-height",safe ? rectHeight(safe) : 0);
    property(hud,"--notice-bottom",safe ? region.bottom - safe.bottom + 6 : 0);
    const hasFeedback = !desktop && !!hud.querySelector(".follow-chip:not([hidden]), .path-feedback:not(:empty)");
    const tooSmall = !safe || !fitsOfficeUpdate(rectWidth(safe), rectHeight(safe), hasFeedback);
    tools?.fitNotices(!hidden && (tooSmall || (!desktop && !!hud.querySelector(".minimap:not(.collapsed)"))));
  }

  function setTight(next: boolean) {
    if (tight === next) return;
    tight = next;
    options.onTightChange?.(tight);
  }

  function positionControls(view: PlayRect, region: PlayRect, phase: "frame" | "resize" = "frame") {
    const hidden = hud.classList.contains("hud-hidden");
    const pad = hud.querySelector<HTMLElement>(".walk-pad:not([hidden])");
    let dock: PlayRect | null = null;
    const occupied = Array.from(hud.querySelectorAll<HTMLElement>(hidden ? ".hud-toggle-btn, .hud-interact-prompt" : controls))
      .flatMap(el => {
        if (el.closest(".office-tools")) return [];
        const r = renderedRect(el);
        if (el.classList.contains("hud-chat")) dock = r;
        return r ? [r] : [];
      });
    // A resize observation may see the already capped dock. Recover its
    // ordinary rectangle for the walking decision until the next frame.
    const original = ordinaryDock;
    const avoid = original ? occupied.map(r => r === dock ? original : r) : occupied;
    // Measure from the same lower-left anchor after a resize or a pause.
    // The currently rendered shape must never decide whether it can recover.
    const fit = pad && !rows.active() ? fitWalkPad(region, avoid, pad.getBoundingClientRect()) : null;
    if (pad) {
      const layout = fit?.shape.name ?? "paused";
      if (pad.dataset.layout !== layout) pad.dataset.layout = layout;
      if (fit) {
        property(pad, "--walk-size", fit.shape.size);
        property(pad, "--walk-gap", fit.shape.gap);
        occupied.push(fit.box);
      }
    }
    const safe = rows.active() ? null : fit?.play ?? safePlayRect(region, avoid);
    if (phase === "frame") fitUpdates(region, safe, hidden);
    setTight((!!pad && !fit) || !safe || rectWidth(safe) < 128 || rectHeight(safe) < 128);
    lock(view);
    placeWarning(region, occupied, safe, dock, phase === "frame" && !hud.matches(":active"));
    return safe;
  }

  // A press can finish outside the HUD. While a fit is pending, listen
  // only for the end of the gesture. Never intercept the event or move
  // focus, and remove both listeners as soon as the fit resumes.
  let rowsDeferred: AbortController | undefined;
  function releaseRows() {
    rowsDeferred?.abort();
    rowsDeferred = undefined;
  }
  function resetMapFit() {
    for (const name of mapProperties) hud.style.removeProperty(name);
  }
  function fitTightToolbar() {
    const status = renderedRect(hud.querySelector(".hud-status"));
    if (!status) return;
    const floor = renderedRect(hud.querySelector(".hud-location"));
    const team = renderedRect(hud.querySelector(".hud-sidebar-toggle"));
    if ((floor && status.top >= floor.bottom) || (team && team.top >= status.bottom)) {
      hud.dataset.packedToolbar = "";
    }
    // The badge may wrap independently of the presence text. Its actual
    // height must be reserved before fitting the invitation, Map and dock.
    const place = renderedRect(hud.querySelector(".hud-self-place:not([hidden]) .place-pill"));
    if (place) property(hud, "--compact-place-height", rectHeight(place));
    else hud.style.removeProperty("--compact-place-height");
  }
  function fitRows(region: PlayRect) {
    if (hud.classList.contains("hud-hidden")) {
      rows.reset();
      resetMapFit();
      return releaseRows();
    }
    // The panel temporarily conceals Map. Retain the existing scrollport
    // while still refitting the toolbar on resize or a new status label.
    const keepForTeam = rows.active() && !!hud.querySelector(".hud-sidebar:not(.collapsed)");
    if (hud.matches(":active")) {
      if (!rowsDeferred) {
        rowsDeferred = new window.AbortController();
        const end = { passive: true, signal: rowsDeferred.signal };
        window.addEventListener("pointerup", resumeWarning, end);
        window.addEventListener("pointercancel", resumeWarning, end);
        window.addEventListener("blur", resumeWarning, end);
      }
      return;
    }
    const resumed = !!rowsDeferred;
    releaseRows();
    const dock = hud.querySelector<HTMLElement>(".hud-chat");
    const scroll = dock?.scrollTop ?? 0;
    const target = document.activeElement;
    const focused = dock && target instanceof HTMLElement && dock.contains(target) &&
      target.matches(":focus-visible") && measureControlReveal(dock, target, 2)?.visible ? target : null;
    const previousHeight = dock?.clientHeight;
    const rowOffset = rows.beginMeasure();
    // Always decide from the ordinary positions. Otherwise a successful
    // fit would cause the next observer delivery to undo it. The folded
    // Map normally sits above the dock, whose height can change on wrap.
    invitationBounds = null;
    ordinaryDock = null;
    hud.style.removeProperty("--compact-notice-cap");
    const wasTight = hud.hasAttribute("data-tight-rows");
    resetMapFit();
    hud.removeAttribute("data-tight-rows");
    hud.removeAttribute("data-packed-toolbar");
    if ((wasTight || resumed) && dock) property(hud,"--office-chat-height",Math.ceil(dock.getBoundingClientRect().height));
    const boxes = (selector: string) => Array.from(hud.querySelectorAll<HTMLElement>(selector))
      .map(renderedRect).filter((r): r is PlayRect => !!r);
    const row = hud.querySelector<HTMLElement>(".hud-invitation");
    const map = hud.querySelector<HTMLElement>(".minimap");
    const toolbar = ".hud-location,.hud-status,.settings-wrap";
    const withTeam = toolbar + ",.hud-sidebar-toggle";
    const launchers = ".ms-trigger,.admin-trigger";
    // Include the maximum title width, the real link and Dismiss, even
    // before a meeting arrives. Never unhide controls for measurement.
    const measureRow = row !== null && !row.hidden && row.childElementCount > 0;
    hud.toggleAttribute("data-measure-invitation", measureRow);
    try {
      const upper = boxes(withTeam);
      const expanded = map && !map.classList.contains("collapsed") && renderedRect(map);
      const invitation = measureRow ? row.getBoundingClientRect() : null;
      const reserved = invitation && intersectRect(invitation, invitation);
      const lower = boxes(".hud-chat,.minimap.collapsed," + launchers);
      // The ordinary focus surround extends four pixels. Leave four
      // more between groups with keyboard focus on either one.
      const gap = 8;
      const near = (r: PlayRect, other: PlayRect[], padding: number) => other.some(box =>
        intersectRect({ left: r.left - padding, right: r.right + padding, top: r.top - padding, bottom: r.bottom + padding }, box));
      // Only the invitation may yield to a deliberately expanded Map.
      const collision = upper.some(r => near(r, lower, gap)) || (reserved && near(reserved, lower, gap)) ||
        (expanded && near(expanded, [...upper, ...lower], 6));
      if (!collision || !reserved) hud.style.removeProperty("--compact-dock-top");
      if (!collision && !keepForTeam) return rows.reset();
      hud.dataset.tightRows = reserved ? "invitation" : "dock";
      fitTightToolbar();
      if (reserved && row) {
        // The dense toolbar can wrap differently. Reserve its real lower
        // edge for the dock only. Team and walking use visible panels.
        invitationBounds = row.getBoundingClientRect();
        const bottom = invitationBounds.bottom - hud.getBoundingClientRect().top;
        property(hud, "--compact-dock-top", Math.max(0, bottom + gap));
      }
    } finally {
      hud.removeAttribute("data-measure-invitation");
    }
    const panel = renderedRect(map);
    if (map && panel) {
      const field = renderedRect(chat);
      const css = dock && getComputedStyle(dock);
      const padding = css ? (parseFloat(css.paddingTop) || 0) + (parseFloat(css.paddingBottom) || 0) : 0;
      const fit = compactMapPlacement({
        region, panel, folded: map.classList.contains("collapsed"), toolbar: boxes(withTeam),
        launchers: boxes(launchers), dock: renderedRect(dock),
        minDockHeight: Math.max(48, (field ? rectHeight(field) : 0) + padding),
      });
      if (fit.left) property(hud, "--compact-map-left", fit.left);
      if (fit.down) property(hud, "--compact-map-down", fit.down);
      if (fit.lower) property(hud, "--compact-launcher-down", fit.lower);
      if (fit.dockHeight !== null) property(hud, "--compact-chat-limit", fit.dockHeight);
    }
    rows.fit({
      region, toolbar: boxes(toolbar), invitation: invitationBounds, map: renderedRect(map),
      expanded: !!map && !map.classList.contains("collapsed"), launchers: boxes(launchers),
      dock: renderedRect(dock), field: renderedRect(chat),
      team: renderedRect(hud.querySelector(".hud-sidebar-toggle")), keepForTeam,
    }, rowOffset);
    // A presence or place update replaces the visible text synchronously.
    // Keep the last settled footprint until the existing press guard ends.
    const status = renderedRect(hud.querySelector(".hud-status"));
    if (status) {
      property(hud, "--held-status-width", rectWidth(status));
      property(hud, "--held-status-height", rectHeight(status));
    }
    if (dock && !rows.active()) {
      property(hud,"--office-chat-height",Math.ceil(dock.getBoundingClientRect().height));
      // The uncapped dock may temporarily have no scroll range.
      // Restore the original position only after the last size change.
      if (scroll || focused || previousHeight !== dock.clientHeight) return { dock, scroll, focused, previousHeight };
    }
  }

  function measure() {
    if (destroyed) return;
    const view = visualRect();
    const compact = compactOffice(rectWidth(view),rectHeight(view));
    const walking = !!hud.querySelector(".walk-pad:not([hidden])");
    hud.classList.toggle("compact-office",compact);
    if (!compact && !walking) {
      rows.reset();
      tools?.fitCards(false);
      // An unconditional remove also mutates an unchanged class attribute,
      // which our HUD observer would schedule as another full layout.
      hud.classList.toggle("map-over-invitation",false);
      hud.removeAttribute("data-tight-rows");
      hud.removeAttribute("data-packed-toolbar");
      releaseRows();
      if (chat) chat.placeholder = chatHint;
      viewportProperties.forEach(name => hud.style.removeProperty(name));
      setTight(false);
      lock(view);
      apply(null);
      options.onSettled?.();
      fitUpdates(view, null, hud.classList.contains("hud-hidden"), true);
      const panels = hud.classList.contains("hud-hidden")
        ? ".hud-toggle-btn,.hud-interact-prompt," + transientPanels
        : controls + "," + compactPopovers + "," + transientPanels;
      options.onLabelObstacles?.(Array.from(hud.querySelectorAll<HTMLElement>(panels))
        .map(renderedRect).filter((r): r is PlayRect => !!r));
      return;
    }
    [view.left, view.top, rectWidth(view), rectHeight(view)].forEach((n,i) => property(hud,visibleProperties[i],n));
    // CSS already accounts for safe-area insets. Use the visible part
    // of the HUD for both row fitting and the game reservation.
    const region = intersectRect(view,renderedRect(hud) ?? view) ?? view;
    const saved = fitRows(region);
    // Preserve the send instruction when the bottom actions leave less
    // space than the full hint needs. Changing the placeholder keeps drafts.
    if (chat) chat.placeholder = chat.clientWidth < 250 ? "Chat (Enter to send)" : chatHint;
    const top = Math.max(region.top, ...[".hud-topbar",".hud-toolbar",".hud-primary",".settings-wrap"].flatMap(selector => {
      const r = renderedRect(hud.querySelector<HTMLElement>(selector));
      return r ? [r.bottom] : [];
    }));
    property(hud,"--compact-team-top",Math.max(0,Math.min(rectHeight(region)-44,top-region.top+8)));
    // The invitation wraps beyond the toolbar on phones. A deliberate Map
    // expansion owns the full collapse button until the map closes.
    const map = renderedRect(hud.querySelector<HTMLElement>(".minimap:not(.collapsed)"));
    const invite = hud.querySelector<HTMLElement>(".hud-invitation:has(> :not([hidden]))");
    const focused = !!invite?.contains(document.activeElement);
    const overlap = !!(map && invite && intersectRect(map, invite.getBoundingClientRect()));
    // Team's “Show invitation” explicitly chose this destination. Keep
    // focus there even if the previously expanded Map reappears under it.
    const reveal = overlap && focused;
    if (!invite || reveal) options.onInvitationPriority?.(reveal);
    hud.classList.toggle("map-over-invitation", overlap && !reveal);
    const chatTop = renderedRect(hud.querySelector<HTMLElement>(".hud-chat"))?.top ?? region.bottom;
    // Preserve room for the full attendance header and an unobscured play
    // area. An expanded Map may otherwise sit on top of keyboard actions.
    const narrow = rectWidth(region) < 500;
    tools?.fitCards(walking || rectWidth(region) < 380 || rectHeight(region) <= 500 ||
      chatTop - top < (narrow ? 400 : 280) || (narrow && !!map));
    const safe = positionControls(view,region);
    if (saved) {
      saved.dock.scrollTop = saved.scroll;
      if (saved.focused && document.activeElement === saved.focused &&
          (ordinaryDock || saved.previousHeight !== saved.dock.clientHeight)) revealDockFocus();
    }
    // Even a transient zero-size viewport never gives Phaser negative
    // dimensions or presents an offscreen walking surface as usable.
    apply(safe ?? { left: region.left, top: region.top, right: region.left + 1, bottom: region.top + 1 });
    // VisualViewport scroll listeners may run before we move the HUD.
    // A position-only move need not fire ResizeObserver. Refit after the
    // root's new CSS positions are assigned and measured, before paint.
    options.onSettled?.();
    // Permanent controls already sit outside compact play. The tour and
    // transient notices float inside it and must not cover a name.
    options.onLabelObstacles?.(Array.from(hud.querySelectorAll<HTMLElement>(transientPanels)).flatMap(el => {
      const box = renderedRect(el);
      if (!box || !safe || !intersectRect(box,safe) || el.closest(".office-tools")) return [];
      return [{
        left: box.left - safe.left, right: box.right - safe.left,
        top: box.top - safe.top, bottom: box.bottom - safe.top,
      }];
    }));
  }

  // A full layout takes precedence over a focus-only frame. The latter
  // must not hide Dismiss for measurement or touch the camera and menus.
  let layoutPending = false, dockFocusPending = false;
  function schedule(reason: WarningUpdate = "layout") {
    if (destroyed) return;
    if (reason === "layout" || warningDeferred === "layout") layoutPending = true;
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      if (dockFocusPending) {
        dockFocusPending = false;
        if (rows.active()) rows.reveal(true);
        else revealDockFocus();
      }
      if (layoutPending) {
        layoutPending = false;
        measure();
      } else {
        const view = visualRect();
        fitWarningToFocus(intersectRect(view,renderedRect(hud) ?? view) ?? view);
      }
    });
  }
  // WebKit may leave the edge of a partly visible input clipped on
  // Shift+Tab. Reveal on new keyboard focus or when the notice displaces
  // a previously visible control. Do not chase a manual scroll.
  function revealDockFocus() {
    const target = document.activeElement;
    if (!(target instanceof HTMLElement) || !target.matches(":focus-visible") || hud.matches(":active")) return;
    const dock = target.closest<HTMLElement>(".hud-chat");
    if (!dock || !hud.contains(dock) || dock.scrollHeight <= dock.clientHeight) return;
    // The paper backing extends 2px even when the outline is inset.
    const reveal = measureControlReveal(dock, target, 2);
    if (reveal?.offset) dock.scrollTop += reveal.offset;
  }
  function warningFocus(event: FocusEvent) {
    // Text inputs can match :focus-visible even during a pointer press.
    const fallback = !notice.hidden && !dismiss.hidden;
    const pressed = fallback && hud.matches(":active");
    pointerFocus = pressed && event.type === "focusin";
    dockFocusPending = event.type === "focusin" && hud.hasAttribute("data-tight-rows") &&
      event.target instanceof HTMLElement && !!event.target.closest(rows.active() ? ".hud-rows" : ".hud-chat");
    if (dockFocusPending || (fallback && !pressed)) schedule("focus");
  }
  function resumeWarning() {
    if (rowsDeferred) schedule();
    else if (warningDeferred) schedule(warningDeferred);
  }
  // Re-entry also covers a release outside the HUD.
  hud.addEventListener("pointerenter", resumeWarning);
  hud.addEventListener("pointerup", resumeWarning, true);
  hud.addEventListener("pointercancel", resumeWarning, true);
  hud.addEventListener("focusin", warningFocus);
  hud.addEventListener("focusout", warningFocus);
  const resize = new ResizeObserver(entries => {
    if (destroyed) return;
    // The error and emote rows can wrap. Raise adjacent controls before
    // paint, even on desktop where the play area needs no adjustment.
    let dockChanged = false;
    for (const { target } of entries) {
      if (target.id === "hud-bl-stack") dockChanged = true;
      if (target.classList.contains("hud-chat")) {
        dockChanged = true;
        // A new Tools row can raise the Map under a held press. Its
        // compact fit refreshes the real dock height on release.
        if (!hud.classList.contains("compact-office") || !hud.querySelector(".minimap.collapsed:active")) {
          property(hud,"--office-chat-height",Math.ceil(target.getBoundingClientRect().height));
        }
      }
    }
    // ResizeObserver runs after the animation callbacks. Position the
    // warning with the new card bounds before this frame is painted.
    // Resizing the observed update list here can invalidate a shallower
    // sibling. Like the game, it is fitted in the next scheduled frame.
    if (dockChanged && hud.classList.contains("compact-office")) {
      const view = visualRect();
      positionControls(view,intersectRect(view,renderedRect(hud) ?? view) ?? view,"resize");
    }
    schedule();
  });
  const watched = new Set<HTMLElement>();
  const mutations = new MutationObserver(records => {
    if (records.every(r => r.attributeName === "style")) {
      // A dragged or repositioned call can change position without a resize.
      // Refit just the notices, without triggering another call layout.
      const view = visualRect();
      const region = applied ? intersectRect(view, renderedRect(hud) ?? view) ?? view : view;
      fitUpdates(region, applied, hud.classList.contains("hud-hidden"), !applied);
      return;
    }
    if (records.some(r => r.type === "childList" || (r.target as Element).matches(".toast-stack"))) observeControls();
    lock();
    schedule();
  });
  function observeControls() {
    const obstacles = hud.querySelector(protectedUpdates) ? "," + updateObstacles : "";
    const elements = controls + "," + compactPopovers + "," + transientPanels + ",.walk-pad,.onboard-overlay,.hud-events,.hud-status-pill,.hud-self-place" + obstacles;
    const current = new Set(Array.from(hud.querySelectorAll<HTMLElement>(elements)));
    for (const el of watched) if (!current.has(el)) {
      resize.unobserve(el);
      watched.delete(el);
    }
    for (const el of current) if (!watched.has(el)) {
      watched.add(el);
      resize.observe(el);
    }
    // Reattach to current controls only; MutationObserver has no unobserve.
    mutations.disconnect();
    mutations.observe(hud,{attributes:true,attributeFilter:["class"],childList:true});
    const host = hud.querySelector(".hud-rows");
    if (host) mutations.observe(host, { childList: true });
    for (const el of current) {
      // Movement never polls DOM. Element box size changes or explicit
      // visibility/open state changes are sufficient for another measurement.
      // Calls move without resizing. A replacement station can have the same
      // size, but its fitting styles and hidden reserve must not retrigger us.
      const attributes = el.matches(updateObstacles) ? ["class","hidden","style"] : ["class","hidden","data-step"];
      if (el.matches(".walk-pad")) attributes.push("data-layout");
      mutations.observe(el, { attributes: true, attributeFilter: attributes,
        childList: el.matches(".hud-interact-prompt,.hud-status-pill,.hud-self-place") });
    }
  }
  resize.observe(hud);
  if (plaque) resize.observe(plaque);
  observeControls();
  const viewport = window.visualViewport;
  function changeViewport() { lock(); schedule(); }
  window.addEventListener("resize",changeViewport);
  viewport?.addEventListener("resize",changeViewport);
  viewport?.addEventListener("scroll",changeViewport);
  // Native pointer/keyboard button activation reaches this bubble listener
  // before a subsequent frame; observer covers programmatic opens/closure.
  hud.addEventListener("click",lockAfterClick);
  // Desktop panels can finish sliding in without changing their dimensions.
  function panelSettled(event: Event) {
    if (watched.has(event.target as HTMLElement)) schedule();
  }
  // Scrolling inside Team changes the visible tour target without resizing the panel.
  function teamScroll(event: Event) {
    if (event.target instanceof Element && event.target.matches(".hud-sidebar") &&
        hud.querySelector('.onboard-overlay[data-step="team"]:not([hidden])')) schedule();
  }
  hud.addEventListener("scroll", teamScroll, true);
  hud.addEventListener("transitionend", panelSettled);
  hud.addEventListener("animationend", panelSettled);
  function lockAfterClick() {
    // No geometry work on ordinary gameplay; the independent lock settles
    // immediately after the map or Team button changes its state.
    lock();
  }
  measure();
  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (frame) window.cancelAnimationFrame(frame);
      focusRemoval.disconnect();
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize",changeViewport);
      viewport?.removeEventListener("resize",changeViewport);
      viewport?.removeEventListener("scroll",changeViewport);
      hud.removeEventListener("pointerenter", resumeWarning);
      hud.removeEventListener("pointerup", resumeWarning, true);
      hud.removeEventListener("pointercancel", resumeWarning, true);
      hud.removeEventListener("focusin", warningFocus);
      hud.removeEventListener("focusout", warningFocus);
      hud.removeEventListener("click",lockAfterClick);
      hud.removeEventListener("scroll", teamScroll, true);
      hud.removeEventListener("transitionend", panelSettled);
      hud.removeEventListener("animationend", panelSettled);
      options.onLabelObstacles?.([]);
      rows.destroy();
      tools?.destroy();
      hud.classList.remove("compact-office","map-over-invitation");
      hud.removeAttribute("data-tight-rows");
      hud.removeAttribute("data-packed-toolbar");
      if (chat) chat.placeholder = chatHint;
      [...viewportProperties, ...noticeProperties].forEach(name => hud.style.removeProperty(name));
      releaseRows();
      hud.style.removeProperty("--office-chat-height");
      notice.remove();
      setTight(false);
      if (locked) options.onInputLock(false);
      apply(null);
      options.onSettled?.();
    },
  };
}
