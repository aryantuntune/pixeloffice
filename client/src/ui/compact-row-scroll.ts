import { MIN_OPEN_MAP_HEIGHT } from "../minimap-view";
import { rectHeight, rectWidth, type PlayRect } from "../office-viewport";
import { measureControlReveal } from "./control-visibility";

interface Rows {
  region: PlayRect;
  toolbar: PlayRect[];
  team?: PlayRect | null;
  keepForTeam?: boolean;
  invitation: PlayRect | null;
  map: PlayRect | null;
  expanded: boolean;
  launchers: PlayRect[];
  dock: PlayRect | null;
  field: PlayRect | null;
}

/** Measure the result of ordinary placement, including the focus backing
 * on both controls. The reserved invitation may yield only to the open Map. */
export function compactScrollTop({ region, toolbar: pinned, team, keepForTeam, invitation, map, expanded, launchers, dock, field }: Rows) {
  const toolbar = team ? [...pinned, team] : pinned;
  const top = Math.max(region.top, ...toolbar.map(r => r.bottom));
  const near = (a: PlayRect, b: PlayRect) => Math.max(
    b.left - a.right, a.left - b.right, b.top - a.bottom, a.top - b.bottom,
  ) < 4;
  const fixed = [...toolbar, ...(!expanded && invitation ? [invitation] : [])];
  const overlap = map && (launchers.some(r => near(map, r)) ||
    fixed.some(r => near(map, r)) || (expanded && dock && near(map, dock)));
  // A scrolled dock may hide the input vertically. Its horizontal extent
  // still has to clear both launchers when the user scrolls it into view.
  const blocked = dock && (fixed.some(r => near(dock, r)) ||
    (field && launchers.some(r => near(dock, r) && field.right + 4 > r.left)));
  if (!keepForTeam && !overlap && !blocked && !launchers.some(r => fixed.some(u => near(r, u)))) return null;
  return Math.ceil(top - region.top) + 3;
}

export function mountRowScroll(hud: HTMLElement) {
  const rows = hud.querySelector<HTMLElement>(".hud-rows");
  const active = () => hud.hasAttribute("data-scroll-rows");
  let previous: Element | null = null;
  let lastTop = 0, lastHeight = 0;
  let opened = false;

  function hint() {
    if (!rows || !active()) return;
    const end = rows.scrollTop + rows.clientHeight >= rows.scrollHeight - 1;
    hud.dataset.scrollRows = end ? "end" : "more";
  }
  function reveal(changedFocus = false) {
    if (!rows || !active() || hud.matches(":active")) return;
    const focus = hud.ownerDocument.activeElement;
    const map = rows.querySelector<HTMLElement>(".minimap:not(.collapsed)");
    // A pointer activation in WebKit need not focus a button. Show the
    // entire picture on opening, with priority for the collapse control.
    const scrolls = focus && rows.contains(focus) && (!focus.closest(".hud-toolbar") ||
      (hud.hasAttribute("data-scroll-team") && focus.matches(".hud-sidebar-toggle")));
    const target = map && (!opened || (focus && map.contains(focus))) ? map : scrolls ? focus : null;
    opened = !!map;
    if (!target) {
      previous = null;
      return;
    }
    const top = target.getBoundingClientRect().top - rows.getBoundingClientRect().top + rows.scrollTop;
    // A resize notification with no change in content coordinates must
    // not undo a deliberate wheel or touch scroll.
    const moved = previous !== target || lastTop !== top || lastHeight !== rows.clientHeight;
    previous = target;
    lastTop = top;
    lastHeight = rows.clientHeight;
    if (changedFocus || moved) {
      const fit = measureControlReveal(rows, target, target === map ? 2 : 3);
      if (fit?.offset) rows.scrollTop += fit.offset;
    }
  }
  function clear() {
    if (!active()) return;
    hud.removeAttribute("data-scroll-rows");
    hud.removeAttribute("data-scroll-team");
    hud.style.removeProperty("--compact-team-width");
    rows?.removeAttribute("data-stack-launchers");
    hud.style.removeProperty("--compact-scroll-top");
  }
  function reset() {
    clear();
    rows?.style.removeProperty("--held-invitation-display");
    rows?.style.removeProperty("--held-invitation-height");
    previous = null;
    opened = false;
  }
  rows?.addEventListener("scroll", hint);
  return {
    active, reveal, reset,
    beginMeasure() {
      const scroll = rows?.scrollTop ?? 0;
      clear();
      return scroll;
    },
    fit(boxes: Rows, scroll: number) {
      const { team, keepForTeam } = boxes;
      let start = compactScrollTop(boxes);
      if (start === null || !rows) return reset();
      // Count the open picture and its backing even when folded so
      // opening Map cannot displace Team. Only yield a separate Team row.
      const top = Math.max(boxes.region.top, ...boxes.toolbar.map(r => r.bottom));
      const minimum = Math.max(boxes.map || keepForTeam ? MIN_OPEN_MAP_HEIGHT + 4 : 0,
        boxes.field ? rectHeight(boxes.field) + 6 : 0);
      if (team && team.top >= top && rectHeight(boxes.region) - start < minimum) {
        start = Math.ceil(top - boxes.region.top) + 3;
        hud.dataset.scrollTeam = "";
        hud.style.setProperty("--compact-team-width", rectWidth(team) + "px");
      }
      hud.style.setProperty("--compact-scroll-top", start + "px");
      hud.dataset.scrollRows = "more";
      // The grid has two equal tracks. Reserve both gutters (including
      // the scroll hint) and the actual scrollbar before using them.
      if (boxes.launchers.length) {
        const style = getComputedStyle(rows);
        const space = rows.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) -
          parseFloat(style.columnGap);
        rows.toggleAttribute("data-stack-launchers", boxes.launchers.some(r => r.right - r.left > space / 2));
      }
      // The invitation's own children can appear or disappear during a
      // press, before the next resize callback. Freeze only its prior
      // footprint until release. Never revive a retired control.
      const height = rows.querySelector(".hud-invitation")?.getBoundingClientRect().height ?? 0;
      rows.style.setProperty("--held-invitation-display", height ? "flex" : "none");
      rows.style.setProperty("--held-invitation-height", height + "px");
      // Opening from a partially visible button must still leave Close
      // Team available. The covered actions resume when the panel closes.
      rows.scrollTop = keepForTeam && hud.hasAttribute("data-scroll-team") ? 0 : scroll;
      if (!keepForTeam) reveal();
      hint();
    },
    destroy() {
      rows?.removeEventListener("scroll", hint);
      reset();
    },
  };
}
