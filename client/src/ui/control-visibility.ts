/** Keep a retained keyboard target in its own scrollport when layout changes.
 * Native focus navigation still owns Tab. Never follow manual scrolling.
 * A busy action may deliberately retain keyboard focus while aria-disabled.
 * A dialog with fixed controls can delegate scrolling to just its body. */
export function watchControlVisibility(
  panel: HTMLElement, retained?: HTMLButtonElement, scrollport: HTMLElement = panel,
): () => void {
  const view = panel.ownerDocument.defaultView;
  if (!view) return () => {};
  const viewport = view.visualViewport;
  // A media query can rewrap controls without resizing a capped dialog.
  const size = () => [scrollport.clientWidth, scrollport.clientHeight, view.innerWidth,
    view.innerHeight, viewport?.width, viewport?.height];
  let previous = size();
  let frame: number | undefined;
  let stopped = false;

  const schedule = () => {
    if (stopped || frame !== undefined) return;
    frame = view.requestAnimationFrame(() => {
      frame = undefined;
      if (stopped || !panel.isConnected || panel.matches("dialog:not([open]), [hidden]")) return;
      const current = size();
      if (current.every((n, i) => n === previous[i])) return;
      previous = current;
      revealFocusedControl(panel, retained, scrollport);
    });
  };

  const observer = view.ResizeObserver ? new view.ResizeObserver(schedule) : undefined;
  observer?.observe(scrollport);
  view.addEventListener("resize", schedule);
  viewport?.addEventListener("resize", schedule);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    observer?.disconnect();
    panel.removeEventListener("close", stop);
    view.removeEventListener("resize", schedule);
    viewport?.removeEventListener("resize", schedule);
    if (frame !== undefined) view.cancelAnimationFrame(frame);
  };
  panel.addEventListener("close", stop);
  return stop;
}

/** Resolve the current control through the actual dialog and scrollport. */
export function focusedControl(
  panel: HTMLElement, retained?: HTMLButtonElement, scrollport: HTMLElement = panel,
) {
  const target = panel.ownerDocument.activeElement;
  if (!target?.isConnected || !target.matches("button, input, select, textarea, a[href], details > summary") ||
      !panel.contains(scrollport) || !scrollport.contains(target) ||
      target.closest('dialog, [role="dialog"]') !== panel ||
      target.closest('[hidden], [inert], :disabled') ||
      (target === retained ? target.parentElement : target)?.closest('[aria-disabled="true"]')) return;
  return target;
}

/** Also used synchronously after inserting results above a visible action. */
export function revealFocusedControl(
  panel: HTMLElement, retained?: HTMLButtonElement, scrollport: HTMLElement = panel,
) {
  const target = focusedControl(panel, retained, scrollport);
  if (!target) return;
  const reveal = measureControlReveal(scrollport, target);
  if (reveal?.offset) scrollport.scrollTop += reveal.offset;
}

/** Measure vertical clipping including the focus ring. The caller owns
 * focus policy and decides whether this scrollport may move. A nested port
 * can be outside the viewport until its parent has scrolled. */
export function measureControlReveal(
  scrollport: HTMLElement, target: Element, minimumRing = 0, bounds: "viewport" | "scrollport" = "viewport",
) {
  const view = scrollport.ownerDocument.defaultView;
  if (!view || target.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return;
  const style = view.getComputedStyle(target);
  if (style.visibility !== "visible" || style.display === "none" || style.opacity === "0") return;
  const rect = target.getBoundingClientRect();
  if (!rect.width || !rect.height || !scrollport.clientWidth) return;

  const viewport = view.visualViewport;
  const start = viewport?.offsetTop ?? 0;
  const innerTop = scrollport.getBoundingClientRect().top + scrollport.clientTop;
  const innerBottom = innerTop + scrollport.clientHeight;
  const top = bounds === "scrollport" ? innerTop : Math.max(innerTop, start);
  const bottom = bounds === "scrollport" ? innerBottom : Math.min(innerBottom, start + (viewport?.height ?? view.innerHeight));
  if (bottom <= top) return;

  // A panel containing the focused button can report a 3px outline
  // width even when its outline style is none. Only reserve painted space.
  const outline = style.outlineStyle === "none" || style.outlineStyle === "hidden" ? 0
    : (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0);
  const ring = Math.max(0, minimumRing, outline);
  const above = rect.top - ring - top;
  const below = rect.bottom + ring - bottom;
  // With no full fit, use one stable edge instead of alternating on each resize.
  const offset = rect.height + 2 * ring > bottom - top ? Math.round(above)
    : above < 0 ? Math.floor(above) : below > 0 ? Math.ceil(below) : 0;
  return { visible: above >= 0 && below <= 0, offset, rect, ring, top, bottom };
}
