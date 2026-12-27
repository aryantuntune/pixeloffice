import { measureControlReveal } from "./control-visibility";

function available(node: HTMLElement): boolean {
  return node.isConnected && !node.closest(
    '[hidden], [inert], .hud-hidden, [aria-hidden="true"], :disabled, [aria-disabled="true"], dialog, [role="dialog"]',
  );
}

function visibleFallback(node: HTMLElement): boolean {
  return available(node) && node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false;
}

/** One synchronous HUD render. Only the first actual roster layout change
 * needs a measurement. No deferred work can follow a user's next scroll. */
export function teamFocus(
  sidebar: HTMLElement, roster: HTMLElement, heading: HTMLElement, trigger: HTMLButtonElement, search: HTMLInputElement,
) {
  const doc = sidebar.ownerDocument;
  const focused = doc.activeElement;
  if (!(focused instanceof HTMLElement) || !sidebar.contains(focused) ||
      !focused.matches("button, a[href]") || !available(focused)) return;
  const action = focused;
  const inRoster = roster.contains(action);
  let measured = false;
  let visibleAt: number | undefined;

  function beforeChange() {
    if (measured || roster.hidden || doc.activeElement !== action) return;
    measured = true;
    if (measureControlReveal(sidebar, action)?.visible) visibleAt = sidebar.scrollTop;
  }

  function finish() {
    const active = doc.activeElement;
    if ((active !== action && active !== doc.body) || !available(sidebar)) return;
    if (inRoster) {
      if (!roster.contains(action) || !available(action)) {
        if (visibleFallback(search)) search.focus();
        else if (visibleFallback(heading)) heading.focus();
        if ((doc.activeElement === action || doc.activeElement === doc.body) && visibleFallback(trigger)) {
          trigger.focus({ preventScroll: true });
        }
        return;
      }
      // Reparenting a surviving row can blur the original button.
      if (measured && active === doc.body && available(action)) action.focus({ preventScroll: true });
    }
    if (visibleAt === undefined || doc.activeElement !== action || !sidebar.contains(action) ||
        !available(action) || sidebar.scrollTop !== visibleAt) return;
    const reveal = measureControlReveal(sidebar, action);
    if (reveal?.offset) sidebar.scrollTop += reveal.offset;
  }

  return { beforeChange, finish };
}
