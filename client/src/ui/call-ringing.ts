/** A connected video dock can have less room for names than for its
 * controls. Measure the original text every time so expansion and returning
 * to the full list do not depend on the previous compact choice. */
export function fitRinging(dock: HTMLElement) {
  const header = dock.querySelector<HTMLElement>(".call-panel-header");
  const info = header?.querySelector<HTMLElement>(".call-panel-header-left");
  const expand = header?.querySelector<HTMLButtonElement>(".call-panel-header-actions button:last-child");
  if (!header || !info || !expand) return;

  const hasPending = header.querySelector(".call-ringing-count:not(:empty)");
  if (!hasPending && !header.dataset.ringing) return;
  const scroll = info.scrollTop;
  delete header.dataset.ringing;
  header.style.removeProperty("--ringing-space");
  const active = hasPending && header.getClientRects().length;
  const controls = dock.querySelector<HTMLElement>(".call-controls");
  const picture = dock.querySelector<HTMLElement>(".call-tiles");
  if (active && controls && picture) {
    // Keep the full painted outline above the first row of sticky buttons.
    const bottom = controls.getBoundingClientRect().top - 4;
    const fits = () => info.getBoundingClientRect().bottom <= bottom && info.scrollWidth <= info.clientWidth;
    const fitsWithPicture = () => fits() && picture.getBoundingClientRect().height > 0;
    if (header.closest(".is-theater")) {
      if (!fits()) {
        const space = bottom - header.getBoundingClientRect().top;
        header.style.setProperty("--ringing-space", Math.max(0, Math.floor(space)) + "px");
        header.dataset.ringing = "list";
      }
    } else if (!fitsWithPicture()) {
      header.dataset.ringing = "summary";
      if (!fitsWithPicture()) header.dataset.ringing = "count";
    }
  }

  if (header.dataset.ringing === "summary" || header.dataset.ringing === "count") {
    const title = info.querySelector<HTMLElement>(".call-panel-title");
    if (title) title.id = "call-ringing-title";
    expand.setAttribute("aria-describedby", "call-ringing-title call-ringing-names");
  } else expand.removeAttribute("aria-describedby");

  if (header.dataset.ringing === "list" && info.scrollHeight > info.clientHeight) {
    info.tabIndex = 0;
    info.setAttribute("role", "region");
    info.setAttribute("aria-label", "Call and pending invitations");
    info.scrollTop = scroll;
  } else if (info.hasAttribute("tabindex")) {
    if (info === document.activeElement) dock.focus({ preventScroll: true });
    info.removeAttribute("tabindex");
    info.removeAttribute("role");
    info.removeAttribute("aria-label");
  }
}
