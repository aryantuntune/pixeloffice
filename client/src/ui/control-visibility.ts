/** Keep a retained keyboard target in its own scrollport when layout changes.
 * Native focus navigation still owns Tab. Never follow manual scrolling. */
export function watchControlVisibility(panel: HTMLElement): () => void {
  const view = panel.ownerDocument.defaultView;
  if (!view) return () => {};
  const viewport = view.visualViewport;
  // A media query can rewrap controls without resizing a capped dialog.
  const size = () => [panel.clientWidth, panel.clientHeight, view.innerWidth,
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
      revealControl(panel, view);
    });
  };

  const observer = view.ResizeObserver ? new view.ResizeObserver(schedule) : undefined;
  observer?.observe(panel);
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

function revealControl(panel: HTMLElement, view: Window) {
  const target = panel.ownerDocument.activeElement;
  if (!target?.matches("button, input, select, textarea, a[href]") ||
      target.closest('dialog, [role="dialog"]') !== panel ||
      target.closest('[hidden], [inert], [aria-disabled="true"], :disabled') ||
      target.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return;

  const style = view.getComputedStyle(target);
  if (style.visibility !== "visible" || style.display === "none" || style.opacity === "0") return;
  const rect = target.getBoundingClientRect();
  if (!rect.width || !rect.height || !panel.clientWidth) return;

  const viewport = view.visualViewport;
  const start = viewport?.offsetTop ?? 0;
  const innerTop = panel.getBoundingClientRect().top + panel.clientTop;
  const top = Math.max(innerTop, start);
  const bottom = Math.min(innerTop + panel.clientHeight, start + (viewport?.height ?? view.innerHeight));
  if (bottom <= top) return;

  const ring = Math.max(0, (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0));
  const above = rect.top - ring - top;
  const below = rect.bottom + ring - bottom;
  // With no full fit, use one stable edge instead of alternating on each resize.
  if (rect.height + 2 * ring > bottom - top) panel.scrollTop += Math.round(above);
  else if (above < 0) panel.scrollTop += Math.floor(above);
  else if (below > 0) panel.scrollTop += Math.ceil(below);
}
