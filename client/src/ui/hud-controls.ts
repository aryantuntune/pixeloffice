/** Each disclosure contains ordinary links/buttons in their normal Tab order.
 * Only an open control needs document listeners. Capture outside activations
 * even on HUD buttons which stop bubbling to the game. */
export function bindHudMenu(
  wrap: HTMLElement, trigger: HTMLButtonElement, menu: HTMLElement, fit: () => void,
) {
  trigger.setAttribute("aria-controls", menu.id);
  trigger.setAttribute("aria-expanded", "false");

  function close(restore = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", outside, true);
    document.removeEventListener("focusin", outside, true);
    document.removeEventListener("keydown", escape);
    if (restore) trigger.focus({ preventScroll: true });
  }
  function outside(event: Event) {
    if (!wrap.contains(event.target as Node)) close();
  }
  function escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    close(true);
  }
  function toggle() {
    if (!menu.hidden) return close();
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    fit();
    menu.scrollTop = 0;
    document.addEventListener("click", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape);
  }
  trigger.addEventListener("click", toggle);
  return {
    close,
    destroy() {
      close();
      trigger.removeEventListener("click", toggle);
    },
  };
}

/** Compact Team is a temporary overlay. Folding the desktop list should
 * survive a phone/desktop transition without re-opening an input lock. */
export function bindTeamPanel(root: HTMLElement, trigger: HTMLButtonElement, panel: HTMLElement) {
  panel.id = "hud-sidebar";
  panel.tabIndex = -1;
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", "Team and events");
  trigger.setAttribute("aria-controls", panel.id);
  let compact = root.classList.contains("compact-office");
  let desktopOpen = true;

  // Only the compact drawer covers other controls. Let Tab, Shift+Tab
  // or an opening dialog keep its own destination when leaving the drawer.
  function onFocus(event: FocusEvent) {
    const target = event.target as Node;
    if (!panel.contains(target) && !trigger.contains(target)) display(false);
  }
  function display(open: boolean) {
    if (compact && open) document.addEventListener("focusin", onFocus, true);
    else document.removeEventListener("focusin", onFocus, true);
    panel.hidden = !open;
    panel.classList.toggle("collapsed", !open);
    trigger.setAttribute("aria-expanded", String(open));
    trigger.setAttribute("aria-label", open ? "Close team & events panel" : "Open team & events panel");
    trigger.title = open ? "Close Team" : "Open Team";
  }
  function dismiss() {
    if (!compact) desktopOpen = false;
    display(false);
    trigger.focus({ preventScroll: true });
  }
  function escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || panel.hidden) return;
    event.preventDefault();
    dismiss();
  }
  function toggle() {
    const next = panel.hidden;
    if (!compact) desktopOpen = next;
    display(next);
    // An invitation may follow Team in the toolbar. Start on the neutral
    // region so the first Tab enters the list without activating a row.
    if (compact && next) panel.focus({ preventScroll: true });
  }
  trigger.addEventListener("click", toggle);
  panel.addEventListener("keydown", escape);
  trigger.addEventListener("keydown", escape);
  display(!compact);
  return {
    sync() {
      const next = root.classList.contains("compact-office");
      if (next === compact) return;
      compact = next;
      const moveFocus = panel.contains(document.activeElement);
      display(!compact && desktopOpen);
      if (moveFocus && panel.hidden) trigger.focus({ preventScroll: true });
    },
    showDestination() {
      if (compact && !panel.hidden) dismiss();
    },
    destroy() {
      document.removeEventListener("focusin", onFocus, true);
      trigger.removeEventListener("click", toggle);
      trigger.removeEventListener("keydown", escape);
      panel.removeEventListener("keydown", escape);
    },
  };
}
