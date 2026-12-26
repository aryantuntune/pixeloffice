import { compactMenu, compactOffice, intersectRect, rectHeight, rectWidth, safePlayRect, type PlayRect } from "../office-viewport";

interface CompactOptions {
  resizeGame(): void;
  onInputLock(locked: boolean): void;
  /** The full-size desktop canvas extends under the fixed control panels. */
  onLabelObstacles?(rects: PlayRect[]): void;
  /** Open HUD menus must use the final measured anchor, including position-only changes. */
  onSettled?(): void;
}

const controls = [
  ".hud-topbar", ".settings-wrap", ".hud-sidebar-toggle", ".hud-sidebar",
  ".hud-chat", "#hud-bl-stack", ".minimap", ".admin-trigger", ".ms-trigger", ".hud-interact-prompt",
].join(",");
const compactPopovers = ".hud-floor-menu,.hud-status-menu,.settings-pop";
const viewportProperties = ["--office-visible-left", "--office-visible-top", "--office-visible-width", "--office-visible-height", "--compact-team-top"];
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

function renderedRect(el: HTMLElement | null): PlayRect | null {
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

/** Session-owned measured compact HUD. Resize the actual parent rather than
 * changing Phaser's projection; its native Scale.RESIZE and floor framing
 * continue to own world coordinates, follow and hit testing. */
export function mountCompactViewport(hud: HTMLElement, game: HTMLElement, options: CompactOptions) {
  let destroyed = false, frame = 0, tight = false, locked = false;
  let applied: PlayRect | null = null;
  const notice = document.createElement("p");
  notice.className = "compact-play-warning";
  notice.setAttribute("role","status");
  notice.hidden = true;
  notice.textContent = "Not enough room to walk. Use the eye button to hide the HUD, or close Map or Team.";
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
    notice.hidden = !compact || !tight || overlay;
    const desired = compact && (rectWidth(view) <= 0 || rectHeight(view) <= 0 || tight || overlay);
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

  function measure() {
    if (destroyed) return;
    const view = visualRect();
    const compact = compactOffice(rectWidth(view),rectHeight(view));
    hud.classList.toggle("compact-office",compact);
    if (!compact) {
      viewportProperties.forEach(name => hud.style.removeProperty(name));
      notice.hidden = true;
      tight = false;
      lock(view);
      apply(null);
      options.onSettled?.();
      const panels = hud.classList.contains("hud-hidden")
        ? ".hud-toggle-btn,.hud-interact-prompt,.toast-stack"
        : controls + "," + compactPopovers + ",.toast-stack";
      options.onLabelObstacles?.(Array.from(hud.querySelectorAll<HTMLElement>(panels))
        .map(renderedRect).filter((r): r is PlayRect => !!r));
      return;
    }
    [view.left, view.top, rectWidth(view), rectHeight(view)].forEach((n,i) => property(hud,viewportProperties[i],n));
    // CSS applies safe-area insets to the HUD itself. Intersect with the
    // visual viewport (including a virtual keyboard/zoom) before measuring.
    const region = intersectRect(view,renderedRect(hud) ?? view) ?? view;
    const top = Math.max(region.top, ...[".hud-topbar",".settings-wrap"].flatMap(selector => {
      const r = renderedRect(hud.querySelector<HTMLElement>(selector));
      return r ? [r.bottom] : [];
    }));
    property(hud,"--compact-team-top",Math.max(0,Math.min(rectHeight(region)-44,top-region.top+8)));
    const hidden = hud.classList.contains("hud-hidden");
    const occupied = Array.from(hud.querySelectorAll<HTMLElement>(hidden ? ".hud-toggle-btn, .hud-interact-prompt" : controls))
      .flatMap(el => {
        const r = renderedRect(el);
        return r ? [r] : [];
      });
    const safe = safePlayRect(region,occupied);
    tight = !safe || rectWidth(safe) < 128 || rectHeight(safe) < 128;
    lock(view);
    // Even a transient zero-size viewport never gives Phaser negative
    // dimensions or presents an offscreen walking surface as usable.
    apply(safe ?? { left: region.left, top: region.top, right: region.left + 1, bottom: region.top + 1 });
    // VisualViewport scroll listeners may run before we move the HUD.
    // A position-only move need not fire ResizeObserver. Refit after the
    // root's new CSS positions are assigned and measured, before paint.
    options.onSettled?.();
    // The compact canvas already fits the measured free rectangle.
    options.onLabelObstacles?.([]);
  }

  function schedule() {
    if (destroyed || frame) return;
    frame = window.requestAnimationFrame(() => { frame = 0; measure(); });
  }
  const resize = new ResizeObserver(schedule);
  const watched = new Set<HTMLElement>();
  const mutations = new MutationObserver(records => {
    if (records.some(r => r.type === "childList")) observeControls();
    lock();
    schedule();
  });
  function observeControls() {
    const current = new Set(Array.from(hud.querySelectorAll<HTMLElement>(controls + "," + compactPopovers + ",.toast-stack")));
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
      mutations.observe(el,{attributes:true,attributeFilter:["class","hidden"]});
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
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize",changeViewport);
      viewport?.removeEventListener("resize",changeViewport);
      viewport?.removeEventListener("scroll",changeViewport);
      hud.removeEventListener("click",lockAfterClick);
      hud.removeEventListener("transitionend", panelSettled);
      hud.removeEventListener("animationend", panelSettled);
      options.onLabelObstacles?.([]);
      hud.classList.remove("compact-office");
      viewportProperties.forEach(name => hud.style.removeProperty(name));
      notice.remove();
      if (locked) options.onInputLock(false);
      apply(null);
      options.onSettled?.();
    },
  };
}
