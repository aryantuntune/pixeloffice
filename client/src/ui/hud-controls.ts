interface Disclosure {
  wrap: HTMLElement;
  trigger: HTMLButtonElement;
  menu: HTMLElement;
}

/** Status and Floor share one movement lock. Switching directly between them
 * or opening Profile must not re-enable walking even for a single callback. */
export function createHudMenus(root: HTMLElement, changed?: (open: boolean) => void) {
  const doc = root.ownerDocument;
  const triggers = new Set<HTMLButtonElement>();
  let active: Disclosure | undefined;

  const available = (button: HTMLButtonElement) => root.isConnected && root.contains(button) &&
    !button.disabled && !button.closest("[hidden], [inert], .hud-hidden");

  function hide({ trigger, menu }: Disclosure) {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }

  function close(current: Disclosure, restore?: HTMLButtonElement, action?: () => void) {
    if (current !== active) return;
    const owned = current.wrap.contains(doc.activeElement);
    active = undefined;
    observer.disconnect();
    doc.removeEventListener("click", outside, true);
    doc.removeEventListener("focusin", outside, true);
    doc.removeEventListener("keydown", keydown);
    hide(current);
    try {
      if (owned && restore && available(restore)) restore.focus({ preventScroll: true });
      action?.();
    } finally {
      if (!active) changed?.(false);
    }
  }

  const observer = new MutationObserver(() => {
    if (active && !available(active.trigger)) close(active);
  });

  function outside(event: Event) {
    const target = event.target as Node;
    if (!active || active.wrap.contains(target)) return;
    // A direct click (including a click without focus) transfers the lock
    // in toggle. Tabbing to another trigger still leaves this disclosure.
    for (const button of triggers) {
      if (button.contains(target) && (event.type === "click" || button.matches(":active"))) return;
    }
    close(active);
  }

  function keydown(event: KeyboardEvent) {
    if (!active || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close(active, active.trigger);
    } else if (event.key.startsWith("Arrow") && active.wrap.contains(event.target as Node)) {
      // Let the browser scroll, without passing this key to Phaser's window listener.
      event.stopPropagation();
    }
  }

  return function bind(wrap: HTMLElement, trigger: HTMLButtonElement, menu: HTMLElement, fit: () => void) {
    const current = { wrap, trigger, menu };
    triggers.add(trigger);
    trigger.setAttribute("aria-controls", menu.id);
    trigger.setAttribute("aria-expanded", "false");

    function toggle() {
      if (!available(trigger)) return;
      if (active === current) return close(current, trigger);
      const previous = active;
      if (previous) hide(previous);
      active = current;
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      if (!previous) {
        doc.addEventListener("click", outside, true);
        doc.addEventListener("focusin", outside, true);
        doc.addEventListener("keydown", keydown);
        observer.observe(root, { attributes: true, attributeFilter: ["class", "hidden", "inert"] });
        changed?.(true);
      }
      fit();
      menu.scrollTop = 0;
    }
    function freshPress(event: KeyboardEvent) {
      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    }
    trigger.addEventListener("click", toggle);
    wrap.addEventListener("keydown", freshPress);
    return {
      choose(button: HTMLButtonElement, action: () => void) {
        if (menu.contains(button) && available(button)) close(current, trigger, action);
      },
      retire(fallback = trigger) {
        if (active === current) close(current, fallback);
        else if (fallback !== trigger && doc.activeElement === trigger && available(fallback)) {
          fallback.focus({ preventScroll: true });
        }
      },
      destroy() {
        close(current);
        triggers.delete(trigger);
        trigger.removeEventListener("click", toggle);
        wrap.removeEventListener("keydown", freshPress);
      },
    };
  };
}

/** Compact Team is a temporary overlay. Folding the desktop list should
 * survive a phone/desktop transition without re-opening an input lock. */
export function bindTeamPanel(
  root: HTMLElement, trigger: HTMLButtonElement, panel: HTMLElement, onHide?: () => void,
) {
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
    if (!open) onHide?.();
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
