import { watchControlVisibility } from "./control-visibility";

interface ForegroundOptions {
  panelClass: string;
  titleId: string;
  initialFocus: string;
  opener?: HTMLElement;
  fallback?: () => HTMLElement | null;
}

/** The foreground borrows the live call dock and inbox for the duration
 * of one modal. Standalone games can still own their own dialog. */
export function mountOfficeForeground(
  parent: HTMLElement, shared: HTMLDialogElement | undefined, leave: () => void,
  options: ForegroundOptions = {
    panelClass: "game-dialog", titleId: "game-dialog-title", initialFocus: ".game-leave-btn",
  },
) {
  const origin = options.opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const modal = shared ?? document.createElement("dialog");
  const panel = shared ? document.createElement("section") : modal;
  panel.className = options.panelClass;
  modal.removeAttribute("role");
  modal.setAttribute("aria-labelledby", options.titleId);
  modal.setAttribute("closedby", shared ? "closerequest" : "any");
  if (shared) {
    // A temporarily overflowing panel must not become a separate Tab stop.
    panel.tabIndex = -1;
    shared.prepend(panel);
  } else parent.append(modal);

  const events = new AbortController();
  const listeners = { signal: events.signal };
  modal.addEventListener("cancel", event => {
    event.preventDefault();
    if (!shared || panel.contains(document.activeElement) || document.activeElement === modal) leave();
  }, listeners);
  modal.addEventListener("keydown", event => {
    if (event.key === "Escape" && (event.repeat || (event.target !== modal && !panel.contains(event.target as Node)))) {
      event.preventDefault();
    }
    // A held activation must not follow focus across an acknowledgement.
    if (event.repeat && (event.key === "Enter" || event.key === " ") &&
        event.target instanceof Element && event.target.matches("button, a, input, select")) event.preventDefault();
    if (shared && event.key === "Tab" && !event.defaultPrevented) wrapTab(modal, event);
  }, { ...listeners, capture: true });

  if (shared) {
    // The transparent part of this full-size dialog is the backdrop. Both
    // ends of the same press must belong to it, even if an offer disappears.
    let backdrop: number | undefined;
    modal.addEventListener("pointerdown", event => {
      backdrop = event.target === modal && event.isPrimary && event.button === 0 ? event.pointerId : undefined;
      // WebKit does not focus a clicked button. Transfer keyboard ownership
      // before a call press can leave a paddle moving or Escape on the game.
      if (event.target instanceof Element && !panel.contains(event.target) && event.target !== modal) {
        const button = event.target.closest<HTMLElement>("button:enabled");
        (button ?? modal).focus({ preventScroll: true });
      }
    }, { ...listeners, capture: true });
    modal.addEventListener("pointerup", event => {
      const dismiss = backdrop !== undefined && event.target === modal && event.pointerId === backdrop;
      backdrop = undefined;
      if (dismiss) leave();
    }, listeners);
    modal.addEventListener("pointercancel", () => { backdrop = undefined; }, listeners);
  } else if (!("closedBy" in HTMLDialogElement.prototype)) {
    modal.addEventListener("click", event => {
      if (event.target !== modal) return;
      const { left, top, right, bottom } = modal.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) leave();
    }, listeners);
  }

  let stopWatching: (() => void) | undefined;
  return {
    panel,
    show(scrollport: HTMLElement = panel) {
      if (shared) {
        shared.style.removeProperty("display");
        panel.querySelector(options.initialFocus)?.setAttribute("autofocus", "");
        stopWatching = watchControlVisibility(modal, undefined, scrollport);
      }
      modal.showModal();
    },
    destroy() {
      stopWatching?.();
      events.abort();
      const focused = document.activeElement;
      const restore = document.hasFocus() && modal.contains(focused);
      const target = shared && focused instanceof HTMLElement && focused !== modal && !panel.contains(focused)
        ? focused : origin;
      if (modal.open) modal.close();
      panel.remove();
      if (shared) {
        shared.style.display = "contents";
        shared.setAttribute("role", "none");
        shared.removeAttribute("aria-labelledby");
        shared.removeAttribute("closedby");
      }
      if (!restore || (document.activeElement !== document.body && document.activeElement !== origin &&
          document.activeElement !== modal)) return;
      const available = (el: HTMLElement | null) => el?.isConnected && el !== modal &&
        !el.closest("[hidden], [inert], [aria-hidden=true], :disabled") &&
        el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false;
      const next = available(target) ? target : options.fallback?.() ?? null;
      if (available(next)) next?.focus({ preventScroll: true });
    },
  };
}

/** Let the browser navigate between controls, including real range inputs.
 * Only wrap at the two ends of the combined interaction. */
function wrapTab(modal: HTMLDialogElement, event: KeyboardEvent) {
  const controls = Array.from(modal.querySelectorAll<HTMLElement>(
    "button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], [tabindex='0']",
  ))
    .filter(el => el.tabIndex >= 0 && !el.closest("[hidden], [inert]") && el.getClientRects().length &&
      getComputedStyle(el).visibility === "visible");
  const from = event.target as Node;
  const direction = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  const wrap = event.shiftKey ? controls.at(-1) : controls[0];
  if (wrap && !controls.some(el => from.compareDocumentPosition(el) & direction)) {
    event.preventDefault();
    wrap.focus();
  }
}
