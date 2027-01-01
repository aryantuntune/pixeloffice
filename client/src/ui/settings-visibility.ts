import { measureControlReveal } from "./control-visibility";

/** A popup choice needs its explanation. The pending calls action keeps
 * its own description, and a retired action can leave focus on the status. */
function measureSetting(menu: HTMLElement) {
  const target = menu.ownerDocument.activeElement;
  if (!menu.isConnected || menu.hidden || menu.matches(":active") ||
      !target?.matches(":focus-visible") || !menu.contains(target) ||
      target.closest("[hidden], [inert], :disabled")) return;
  // WebKit can still report the native outline on the first frame of a
  // focus handoff. Reserve the Settings 2px outline and its 2px offset.
  const control = measureControlReveal(menu, target, 4);
  if (!control) return;

  const { top, bottom, rect, ring } = control;
  const popups = target.closest(".settings-popups");
  const status = target.matches(".settings-retry")
    ? target.closest(".settings-floor")?.querySelector("#floor-sync-status")
    : popups?.querySelector("#popup-status") ?? target.closest(".settings-shortcuts");
  const label = target.closest("label") ?? (target === status ? popups?.querySelector("label") : null);
  let first = rect.top - ring, last = rect.bottom + ring;
  for (const part of [label, status]) {
    if (!part || part === target) continue;
    const bounds = part.getBoundingClientRect();
    if (!bounds.height) continue;
    first = Math.min(first, bounds.top);
    last = Math.max(last, bounds.bottom);
  }
  // If there is no whole-pixel position for the group, prioritize the ring.
  const min = Math.ceil(last - bottom), max = Math.floor(first - top);
  const offset = min <= max ? Math.max(min, Math.min(0, max)) : control.offset;
  // Compare content coordinates. An unrelated resize below the current
  // setting must not pull a reader back up after a deliberate scroll.
  const origin = menu.scrollTop - top;
  return { target, offset, start: first + origin, end: last + origin, height: bottom - top };
}

/** Content can wrap without resizing the capped popover. Only the open
 * Settings panel listens for focus and layout changes, never for scroll. */
export function watchSettingsVisibility(menu: HTMLElement): () => void {
  const view = menu.ownerDocument.defaultView;
  if (!view) return () => {};
  let previous: ReturnType<typeof measureSetting>;
  let frame: number | undefined;
  let stopped = false;
  const schedule = () => {
    if (stopped || frame !== undefined || !menu.contains(menu.ownerDocument.activeElement)) return;
    frame = view.requestAnimationFrame(() => {
      frame = undefined;
      if (stopped) return;
      const current = measureSetting(menu);
      if (!current) return;
      if (previous?.target === current.target && previous.start === current.start &&
          previous.end === current.end && previous.height === current.height) return;
      previous = current;
      if (current.offset) menu.scrollTop += current.offset;
    });
  };
  const onFocus = () => {
    previous = undefined;
    schedule();
  };
  const resize = new view.ResizeObserver(schedule);
  resize.observe(menu);
  menu.querySelectorAll(":scope > *, #popup-status, #floor-sync-status").forEach(part => resize.observe(part));
  menu.addEventListener("focusin", onFocus);
  view.addEventListener("resize", schedule);
  view.visualViewport?.addEventListener("resize", schedule);
  return () => {
    stopped = true;
    menu.removeEventListener("focusin", onFocus);
    view.removeEventListener("resize", schedule);
    view.visualViewport?.removeEventListener("resize", schedule);
    resize.disconnect();
    if (frame !== undefined) view.cancelAnimationFrame(frame);
  };
}
