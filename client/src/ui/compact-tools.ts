import { watchControlVisibility } from "./control-visibility";

/** Allow a five-line update with padding and the stack's top/bottom gaps.
 * Measure the available slot, never the folded stack. Using the hidden
 * stack's height would repeatedly expand and collapse it on short screens. */
export const minimumUpdateSlot = { width: 180, height: 128 } as const;
export function fitsOfficeUpdate(width: number, height: number, following: boolean): boolean {
  const followSpace = following ? 52 : 0;
  return width >= minimumUpdateSlot.width && height >= minimumUpdateSlot.height + followSpace;
}

/** Let the focused scroller handle its own vertical arrows instead of
 * passing them on to movement. Key releases must still reach the game. */
export function scrollUpdates(event: KeyboardEvent) {
  if (event.target === event.currentTarget && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    event.stopPropagation();
  }
}

/** The dialog has one scroller for notices and the controls below them.
 * Keep a focused control at its current position, accounting for any native
 * scroll anchoring. Otherwise follow new arrivals only from the latest one. */
export function beforeToolUpdate(notices: HTMLElement, arriving: boolean) {
  const body = notices.closest<HTMLElement>(".office-tools-body");
  if (!body) return;
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && focused !== body && body.contains(focused)) {
    const top = focused.getBoundingClientRect().top;
    return () => {
      if (focused === document.activeElement && body.contains(focused)) {
        body.scrollTop += focused.getBoundingClientRect().top - top;
      }
    };
  }
  if (!arriving) return;
  const last = notices.querySelector(".toast:last-child")?.getBoundingClientRect();
  const view = body.getBoundingClientRect();
  const following = last ? last.top >= view.top - 1 && last.bottom <= view.bottom + 1 : body.scrollTop <= 1;
  if (following) {
    return () => notices.querySelector(".toast:last-child")?.scrollIntoView({ block: "nearest" });
  }
}

/** Keep one copy of each integration and notice. A short screen can host
 * the same controls in a native dialog without remounting their sessions. */
export function mountOfficeTools(hud: HTMLElement, changed: () => void) {
  const bar = hud.querySelector<HTMLElement>(".emote-bar");
  const cards = hud.querySelector<HTMLElement>("#hud-bl-stack");
  const notices = hud.querySelector<HTMLElement>(".toast-stack");
  const status = hud.querySelector<HTMLElement>(".toast-status");
  const follow = hud.querySelector<HTMLElement>(".follow-chip");
  if (!bar || (!cards && !notices && !follow)) return;

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.hidden = true;
  trigger.className = "office-tools-trigger";
  trigger.textContent = "Tools";
  trigger.setAttribute("aria-haspopup", "dialog");
  bar.append(trigger);

  const dialog = document.createElement("dialog");
  dialog.className = "office-tools";
  const heading = document.createElement("h2");
  heading.id = "office-tools-title";
  heading.textContent = "Office tools";
  dialog.setAttribute("aria-labelledby", heading.id);
  const close = document.createElement("button");
  close.type = "button";
  close.className = "office-tools-close";
  close.textContent = "Close";
  close.setAttribute("aria-label", "Close office tools");
  const header = document.createElement("header");
  const latest = document.createElement("button");
  latest.type = "button";
  latest.className = "office-tools-latest";
  latest.textContent = "Latest";
  latest.setAttribute("aria-label", "Show latest office update");
  latest.hidden = true;
  // Focus moves between Tools and Close. A held key must not activate
  // the next control, including Close when a focused update expires.
  for (const button of [trigger, close, latest]) {
    button.onkeydown = event => {
      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    };
  }
  header.append(heading, latest, close);
  const content = document.createElement("div");
  content.className = "office-tools-body";
  content.setAttribute("role", "group");
  content.setAttribute("aria-label", "Office updates and tools");
  content.onkeydown = scrollUpdates;
  const empty = document.createElement("p");
  empty.textContent = "No current updates.";
  content.append(empty);
  dialog.append(header, content);
  hud.append(dialog);

  let foldCards = false, foldNotices = false;
  const borrowed = new Map<HTMLElement, Comment>();
  const newest = () => notices?.querySelector<HTMLElement>(".toast:last-child");
  // Jump back explicitly after scrolling to an earlier update or a card.
  latest.onclick = () => newest()?.scrollIntoView({ block: "nearest" });
  function refresh() {
    const hasCards = !!cards?.querySelector(".calendar-connect:not([hidden]),.attendance-widget:not([hidden])");
    const hasUpdates = !!notices?.childElementCount || !!follow && !follow.hidden;
    const updates = foldNotices && hasUpdates;
    const visible = (foldCards && hasCards) || updates;
    const focusLost = !visible && document.activeElement === trigger;
    trigger.hidden = !visible;
    trigger.classList.toggle("has-updates", updates);
    trigger.title = updates ? "Office tools and new updates" : "Office tools";
    trigger.setAttribute("aria-label", trigger.title);
    empty.hidden = hasCards || hasUpdates;
    const hasNotice = !!newest();
    content.tabIndex = hasNotice ? 0 : -1;
    if (!hasNotice && document.activeElement === latest) close.focus({ preventScroll: true });
    latest.hidden = !hasNotice;
    if (focusLost) focusTrigger();
  }

  function focusTrigger() {
    const target = trigger.hidden ? hud.querySelector<HTMLElement>(".hud-toggle-btn") : trigger;
    target?.focus({ preventScroll: true });
  }

  let stopWatching: (() => void) | undefined;
  function restore() {
    stopWatching?.();
    stopWatching = undefined;
    for (const [element, marker] of borrowed) marker.replaceWith(element);
    borrowed.clear();
  }

  trigger.onclick = () => {
    if (trigger.hidden || dialog.open || borrowed.size || !dialog.isConnected) return;
    // Keep the existing live region inside the modal with the original
    // notices so a copy result is audible while the rest of the HUD is inert.
    for (const element of [notices, status, follow, cards]) {
      if (!element) continue;
      const marker = document.createComment("office tools");
      element.before(marker);
      borrowed.set(element, marker);
      content.append(element);
    }
    dialog.showModal();
    close.focus({ preventScroll: true });
    content.scrollTop = 0;
    newest()?.scrollIntoView({ block: "nearest" });
    stopWatching = watchControlVisibility(dialog, undefined, content);
    changed();
  };
  dialog.onkeydown = event => {
    // A native child dialog owns its own cancellation. Let Escape disarm
    // a pending check-out without also dismissing this sheet.
    if (event.key === "Escape" && cards?.querySelector(".attendance-check-out.is-armed")) {
      event.preventDefault();
    }
  };
  close.onclick = () => dialog.close();
  dialog.onclose = () => {
    if (dialog.open) return;
    restore();
    refresh();
    focusTrigger();
    changed();
  };

  const observer = new MutationObserver(refresh);
  if (cards) observer.observe(cards, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  if (notices) observer.observe(notices, { childList: true });
  if (follow) observer.observe(follow, { attributes: true, attributeFilter: ["hidden"] });

  return {
    get open() { return dialog.open; },
    fitCards(fold: boolean) {
      if (fold === foldCards) return;
      const focused = cards?.contains(document.activeElement);
      foldCards = fold;
      hud.classList.toggle("fold-office-cards", fold);
      refresh();
      if (fold && focused && !dialog.open) focusTrigger();
    },
    fitNotices(fold: boolean) {
      if (fold === foldNotices) return;
      const focused = notices?.contains(document.activeElement);
      foldNotices = fold;
      hud.classList.toggle("fold-office-notices", fold);
      refresh();
      if (fold && focused && !dialog.open) focusTrigger();
    },
    destroy() {
      observer.disconnect();
      dialog.onclose = null;
      if (dialog.open) dialog.close();
      restore();
      dialog.remove();
      trigger.remove();
      hud.classList.remove("fold-office-cards", "fold-office-notices");
    },
  };
}
