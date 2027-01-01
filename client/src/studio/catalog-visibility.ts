import { focusedControl, measureControlReveal } from "../ui/control-visibility";

/** The shelf and fields reflow independently. Correct only the port that
 * owns the control, then measure the dialog against its new position. */
function reveal(dialog: HTMLDialogElement, target: Element, shelf: HTMLElement, fields: HTMLElement) {
  const inner = [shelf, fields].find(port => port.contains(target));
  if (inner && inner.scrollHeight > inner.clientHeight && getComputedStyle(inner).overflowY !== "visible") {
    const fit = measureControlReveal(inner, target, 0, "scrollport");
    if (!fit) return;
    if (fit.offset) inner.scrollTop += fit.offset;
  }
  const fit = measureControlReveal(dialog, target);
  if (fit?.offset) dialog.scrollTop += fit.offset;
}

/** One watcher per showing. Native focus navigation and deliberate scrolling
 * remain in charge between actual size changes. */
export function watchCatalogReflow(
  parent: HTMLDialogElement, dialog: HTMLDialogElement, shelf: HTMLElement, fields: HTMLElement,
) {
  const view = dialog.ownerDocument.defaultView;
  if (!view) return () => {};
  const viewport = view.visualViewport;
  const ports = [dialog, shelf, fields];
  const size = () => [view.innerWidth, view.innerHeight, viewport?.width, viewport?.height,
    ...ports.flatMap(port => [port.clientWidth, port.clientHeight])];
  let previous = size();
  let frame: number | undefined;
  let stopped = false;
  const live = () => dialog.isConnected && dialog.open && parent.open && dialog.parentElement === parent;
  const changed = (next: ReturnType<typeof size>) => next.some((value, i) => value !== previous[i]);

  const cancel = () => {
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    frame = undefined;
  };
  const onFocus = () => {
    // Changing panes can itself resize a port. A new focus choice owns its
    // native scroll position, even if a resize was waiting for a frame.
    cancel();
    previous = size();
  };
  const schedule = () => {
    if (stopped) return;
    if (!live()) return stop();
    if (frame !== undefined || !changed(size())) return;
    const target = focusedControl(dialog);
    const offsets = ports.map(port => port.scrollTop);
    const pending = view.requestAnimationFrame(() => {
      if (frame !== pending) return;
      frame = undefined;
      if (stopped) return;
      if (!live()) return stop();
      const next = size();
      if (!changed(next)) return;
      previous = next;
      if (!target || target !== focusedControl(dialog) ||
          ports.some((port, i) => port.scrollTop !== offsets[i])) return;
      reveal(dialog, target, shelf, fields);
    });
    frame = pending;
  };
  const observer = view.ResizeObserver ? new view.ResizeObserver(schedule) : undefined;
  for (const port of ports) observer?.observe(port);
  view.addEventListener("resize", schedule);
  viewport?.addEventListener("resize", schedule);
  dialog.addEventListener("focusin", onFocus);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancel();
    observer?.disconnect();
    dialog.removeEventListener("focusin", onFocus);
    parent.removeEventListener("close", onParentClose);
    view.removeEventListener("resize", schedule);
    viewport?.removeEventListener("resize", schedule);
  };
  const onParentClose = () => {
    if (!parent.open) stop();
  };
  parent.addEventListener("close", onParentClose);
  return stop;
}
