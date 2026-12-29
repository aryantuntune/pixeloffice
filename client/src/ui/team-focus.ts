import { measureControlReveal } from "./control-visibility";

function available(node: HTMLElement): boolean {
  return node.isConnected && !node.closest(
    '[hidden], [inert], .hud-hidden, [aria-hidden="true"], :disabled, [aria-disabled="true"], dialog, [role="dialog"]',
  );
}

function visibleFallback(node: HTMLElement): boolean {
  return available(node) && node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false;
}

function retainVisibleAction(sidebar: HTMLElement, action: HTMLElement, margin = 0) {
  if (!measureControlReveal(sidebar, action)?.visible) return;
  const scroll = sidebar.scrollTop;
  return () => {
    if (sidebar.ownerDocument.activeElement !== action || !sidebar.contains(action) ||
        !available(action) || sidebar.scrollTop !== scroll) return;
    const reveal = measureControlReveal(sidebar, action, margin);
    if (reveal?.offset) sidebar.scrollTop += reveal.offset;
  };
}

/** Leave is available before the destination map. Only reveal it if the
 * user could already see its focus ring before Team lost that space. */
export function retainLeaveFocus(root: HTMLElement) {
  const action = root.ownerDocument.activeElement;
  if (!(action instanceof HTMLElement) || !root.contains(action) ||
      !action.matches(".event-btn.leave:focus-visible") || !available(action)) return;
  const sidebar = action.closest<HTMLElement>(".hud-sidebar");
  if (!sidebar) return;
  // Include the card's bottom padding and border beside the focus ring.
  const restore = retainVisibleAction(sidebar, action, 12);
  if (!restore) return;
  const height = sidebar.clientHeight;
  return () => { if (sidebar.clientHeight < height) restore(); };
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
  let restore: (() => void) | undefined;

  function beforeChange() {
    if (measured || roster.hidden || doc.activeElement !== action) return;
    measured = true;
    restore = retainVisibleAction(sidebar, action);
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
    restore?.();
  }

  return { beforeChange, finish };
}
