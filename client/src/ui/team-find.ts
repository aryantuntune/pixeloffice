/** One transient disclosure for the current Team view. It receives only
 * the two displayed strings of each eligible row, never the player map. */
export function createTeamFind(root: HTMLElement, filter: () => void, focus?: (active: boolean) => void) {
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "team-find-toggle";
  toggle.textContent = "Find";
  toggle.setAttribute("aria-label", "Find in Team");
  toggle.setAttribute("aria-expanded", "false");
  const search = document.createElement("div");
  search.id = "team-find";
  search.className = "team-find";
  search.hidden = true;
  toggle.setAttribute("aria-controls", search.id);
  const field = document.createElement("input");
  field.type = "search";
  field.autocomplete = "off";
  field.spellcheck = false;
  field.placeholder = "Name or department";
  field.setAttribute("aria-label", field.placeholder);
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "team-find-clear";
  clear.setAttribute("aria-label", "Clear search");
  clear.title = "Clear search";
  clear.textContent = "×";
  clear.hidden = true;
  const count = document.createElement("span");
  count.id = "team-find-count";
  count.className = "team-find-count";
  count.setAttribute("role", "status");
  field.setAttribute("aria-describedby", count.id);
  search.append(field, clear, count);

  let query = "", composing = false, locked = false;
  function lock(active: boolean) {
    if (locked === active) return;
    locked = active;
    focus?.(active);
  }

  function update() {
    if (search.hidden) field.value = "";
    clear.hidden = !field.value;
    const next = field.value.trim().toLowerCase();
    if (next === query) return;
    query = next;
    filter();
  }
  function close(fallback?: HTMLElement) {
    if (search.hidden) return;
    visibility.disconnect();
    composing = false;
    const active = document.activeElement;
    if (active instanceof HTMLElement && search.contains(active)) {
      if (fallback && !fallback.closest("[hidden], [inert], .hud-hidden")) fallback.focus();
      if (document.activeElement === active) active.blur();
    }
    search.hidden = true;
    toggle.textContent = "Find";
    toggle.setAttribute("aria-label", "Find in Team");
    toggle.setAttribute("aria-expanded", "false");
    lock(false);
    update();
  }
  function dismiss() {
    close();
    toggle.focus();
  }
  // Settings can hide the HUD without changing the Team drawer itself.
  const visibility = new MutationObserver(() => {
    if (root.matches(".hud-hidden, [hidden]")) close();
  });
  toggle.onclick = () => {
    if (!toggle.isConnected || toggle.closest("[hidden], [inert], .hud-hidden")) return;
    if (!search.hidden) return dismiss();
    visibility.observe(root, { attributes: true, attributeFilter: ["class", "hidden"] });
    search.hidden = false;
    toggle.textContent = "Close";
    toggle.setAttribute("aria-label", "Close Find in Team");
    toggle.setAttribute("aria-expanded", "true");
    field.focus();
  };
  clear.onclick = () => {
    if (search.hidden || clear.hidden) return;
    field.focus();
    field.value = "";
    update();
  };

  field.oninput = update;
  field.onfocus = () => lock(!search.hidden);
  field.onblur = () => { composing = false; lock(false); };
  field.addEventListener("compositionstart", () => { composing = true; });
  field.addEventListener("compositionend", () => { composing = false; });
  function keys(event: KeyboardEvent) {
    // Keep editing native, including held spaces and IME confirmation.
    if (event.target === field) event.stopPropagation();
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && (!search.hidden || event.repeat)) {
      event.stopPropagation();
      event.preventDefault();
      if (!event.repeat) dismiss();
    } else if (event.target === field && event.key === "Enter") event.preventDefault();
  }
  toggle.onkeydown = search.onkeydown = keys;

  return {
    toggle, search, field, close,
    retire(fallback?: HTMLElement) {
      // A new roster will provide its own counts. Don't filter the previous
      // rows against a replacement map, or repaint during teardown.
      query = "";
      close(fallback);
    },
    matches(name: string, department: string) {
      return !query || name.toLowerCase().includes(query) || department.toLowerCase().includes(query);
    },
    report(matches: number, total: number) {
      const text = matches + " of " + total;
      if (count.textContent !== text) count.textContent = text;
    },
  };
}
