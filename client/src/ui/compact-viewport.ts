import { compactMenu, compactOffice, intersectRect, rectHeight, rectWidth, safePlayRect, type PlayRect } from "../office-viewport";
import { fitsOfficeUpdate, minimumUpdateSlot, mountOfficeTools } from "./compact-tools";

interface CompactOptions {
  resizeGame(): void;
  onInputLock(locked: boolean): void;
  /** Panels overlapping the canvas in canvas-local CSS pixels. */
  onLabelObstacles?(rects: PlayRect[]): void;
  /** Open HUD menus must use the final measured anchor, including position-only changes. */
  onSettled?(): void;
  onInvitationPriority?(deferMap: boolean): void;
}

const controls = [
  ".hud-topbar", ".hud-invitation", ".settings-wrap", ".hud-sidebar-toggle", ".hud-sidebar",
  ".hud-chat", "#hud-bl-stack", ".minimap", ".admin-trigger", ".ms-trigger", ".hud-interact-prompt",
].join(",");
const transientPanels = ".toast-stack,.follow-chip,.onboard-callout";
const announcementObstacles = ".call-root,.call-invitations,.map-retry";
const compactPopovers = ".hud-floor-menu,.hud-status-menu,.settings-pop";
export const stationObstacles = [controls, compactPopovers, transientPanels, ".hud-toggle-btn",
  ".compact-play-warning", ".office-tools-trigger", ".map-retry"].join(",");
const visibleProperties = ["--office-visible-left", "--office-visible-top", "--office-visible-width", "--office-visible-height"];
const viewportProperties = [...visibleProperties, "--compact-team-top"];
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
  const chat = hud.querySelector<HTMLInputElement>(".hud-chat-input");
  const chatHint = chat?.placeholder ?? "";
  const tools = mountOfficeTools(hud, () => { lock(); schedule(); });
  const notice = document.createElement("p");
  notice.className = "compact-play-warning";
  notice.setAttribute("role","status");
  notice.hidden = true;
  notice.textContent = "Walking paused. Use the eye button to hide the HUD.";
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
    const overlay = compact && !hidden && Array.from(hud.querySelectorAll<HTMLElement>(
      ".minimap:not(.collapsed),.hud-sidebar:not(.collapsed)," + compactPopovers,
    )).some(el => !!renderedRect(el));
    // A deliberate visible overlay owns the interaction surface already.
    // Keep the tiny-viewport notice above ordinary controls, but out of an
    // open map, Team drawer or anchored menu. Closing the overlay restores
    // the notice without releasing the separate tight/zero-size lock.
    if (!compact || !tight) dismissed = false;
    const hide = !compact || !tight || overlay || dismissed || !!tools?.open;
    if (hide && document.activeElement === dismiss) focusEye();
    if (hide) {
      focusRemoval.disconnect();
      warningDeferred = undefined;
    }
    notice.hidden = hide;
    const desired = !!tools?.open || compact && (rectWidth(view) <= 0 || rectHeight(view) <= 0 || tight || overlay);
    if (desired !== locked) {
      locked = desired;
      options.onInputLock(locked);
    }
  }

  function apply(r: PlayRect | null) {
    if (!r) {
      if (!applied) return;
      applied = null;
      game.classList.remove("compact-play");
      playProperties.forEach(name => game.style.removeProperty(name));
    } else {
      if (applied && r.left === applied.left && r.right === applied.right &&
          r.top === applied.top && r.bottom === applied.bottom) return;
      applied = r;
      game.classList.add("compact-play");
      [r.left, r.top, rectWidth(r), rectHeight(r)].forEach((n,i) => property(game,playProperties[i],n));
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

  function placeWarning(region: PlayRect, occupied: PlayRect[], safe: PlayRect | null) {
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
    const obstacles = hud.querySelector(".toast-stack.has-announcement")
      ? Array.from(hud.querySelectorAll<HTMLElement>(announcementObstacles)).map(renderedRect).filter((r): r is PlayRect => !!r)
      : [];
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
      const occupied = Array.from(hud.querySelectorAll<HTMLElement>(controls))
        .filter(el => !el.closest(".office-tools")).map(renderedRect).filter((r): r is PlayRect => !!r);
      // The dialog temporarily borrows both the stack and the follow label.
      // Refit their desktop positions when it returns them to the HUD.
      if (tools?.open) return;
      const chip = hud.querySelector<HTMLElement>(":scope > .follow-chip:not([hidden])");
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
    const locating = !desktop && !!hud.querySelector(".follow-chip:not([hidden])");
    const tooSmall = !safe || !fitsOfficeUpdate(rectWidth(safe), rectHeight(safe), locating);
    tools?.fitNotices(!hidden && (tooSmall || (!desktop && !!hud.querySelector(".minimap:not(.collapsed)"))));
  }

  function positionControls(view: PlayRect, region: PlayRect, phase: "frame" | "resize" = "frame") {
    const hidden = hud.classList.contains("hud-hidden");
    const occupied = Array.from(hud.querySelectorAll<HTMLElement>(hidden ? ".hud-toggle-btn, .hud-interact-prompt" : controls))
      .flatMap(el => {
        if (el.closest(".office-tools")) return [];
        const r = renderedRect(el);
        return r ? [r] : [];
      });
    const safe = safePlayRect(region,occupied);
    if (phase === "frame") fitUpdates(region, safe, hidden);
    tight = !safe || rectWidth(safe) < 128 || rectHeight(safe) < 128;
    lock(view);
    placeWarning(region,occupied,safe);
    return safe;
  }

  function measure() {
    if (destroyed) return;
    const view = visualRect();
    const compact = compactOffice(rectWidth(view),rectHeight(view));
    hud.classList.toggle("compact-office",compact);
    if (!compact) {
      tools?.fitCards(false);
      // An unconditional remove also mutates an unchanged class attribute,
      // which our HUD observer would schedule as another full layout.
      hud.classList.toggle("map-over-invitation",false);
      if (chat) chat.placeholder = chatHint;
      viewportProperties.forEach(name => hud.style.removeProperty(name));
      tight = false;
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
    [view.left, view.top, rectWidth(view), rectHeight(view)].forEach((n,i) => property(hud,viewportProperties[i],n));
    // Preserve the send instruction when the bottom actions leave less
    // space than the full hint needs. Changing the placeholder keeps drafts.
    if (chat) chat.placeholder = chat.clientWidth < 250 ? "Chat (Enter to send)" : chatHint;
    // CSS applies safe-area insets to the HUD itself. Intersect with the
    // visual viewport (including a virtual keyboard/zoom) before measuring.
    const region = intersectRect(view,renderedRect(hud) ?? view) ?? view;
    const top = Math.max(region.top, ...[".hud-topbar",".settings-wrap"].flatMap(selector => {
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
    tools?.fitCards(rectWidth(region) < 380 || rectHeight(region) <= 500 ||
      chatTop - top < (narrow ? 400 : 280) || (narrow && !!map));
    const safe = positionControls(view,region);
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
  let layoutPending = false;
  function schedule(reason: WarningUpdate = "layout") {
    if (destroyed) return;
    if (reason === "layout" || warningDeferred === "layout") layoutPending = true;
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      if (layoutPending) {
        layoutPending = false;
        measure();
      } else {
        const view = visualRect();
        fitWarningToFocus(intersectRect(view,renderedRect(hud) ?? view) ?? view);
      }
    });
  }
  function warningFocus(event: FocusEvent) {
    // Text inputs can match :focus-visible even during a pointer press.
    const fallback = !notice.hidden && !dismiss.hidden;
    const pressed = fallback && hud.matches(":active");
    pointerFocus = pressed && event.type === "focusin";
    if (fallback && !pressed) schedule("focus");
  }
  function resumeWarning() {
    if (warningDeferred) schedule(warningDeferred);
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
        property(hud,"--office-chat-height",Math.ceil(target.getBoundingClientRect().height));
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
    const obstacles = hud.querySelector(".toast-stack.has-announcement") ? "," + announcementObstacles : "";
    const elements = controls + "," + compactPopovers + "," + transientPanels + ",.onboard-overlay,.hud-events" + obstacles;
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
    for (const el of current) {
      // Movement never polls DOM. Element box size changes or explicit
      // visibility/open state changes are sufficient for another measurement.
      // Calls move without resizing. A replacement station can have the same
      // size, but its fitting styles and hidden reserve must not retrigger us.
      const attributes = el.matches(announcementObstacles) ? ["class","hidden","style"] : ["class","hidden","data-step"];
      mutations.observe(el, { attributes: true, attributeFilter: attributes,
        childList: el.classList.contains("hud-interact-prompt") });
    }
  }
  resize.observe(hud);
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
      tools?.destroy();
      hud.classList.remove("compact-office","map-over-invitation");
      if (chat) chat.placeholder = chatHint;
      [...viewportProperties, ...noticeProperties].forEach(name => hud.style.removeProperty(name));
      hud.style.removeProperty("--office-chat-height");
      notice.remove();
      if (locked) options.onInputLock(false);
      apply(null);
      options.onSettled?.();
    },
  };
}
