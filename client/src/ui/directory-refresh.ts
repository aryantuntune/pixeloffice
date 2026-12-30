/** The native button stays in the tab order while the directory updates.
 * Only manual activation is gated. A new scope or a final audience recheck
 * can always start a fresh read and supersede the in-flight result. */
export function directoryRefresh(region: HTMLElement, reload: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "admin-refresh";
  button.textContent = "Refresh";
  let pending = false;
  let busyPress = false;
  // A press can finish after the request settles. Leave keyboard and assistive
  // clicks independent of the last pointer, which may have been cancelled.
  button.addEventListener("pointerdown", event => {
    busyPress = pending;
    if (busyPress) event.preventDefault();
  });
  button.addEventListener("keydown", event => {
    if ((pending || event.repeat) && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  button.addEventListener("click", event => {
    if (pending || (event.detail > 0 && busyPress)) return;
    reload();
  });

  return {
    button,
    get pending() { return pending; },
    setPending(value: boolean) {
      pending = value;
      button.setAttribute("aria-disabled", String(value));
      // Keep the separate loading / error status available during the read.
      region.setAttribute("aria-busy", String(value));
    },
  };
}
