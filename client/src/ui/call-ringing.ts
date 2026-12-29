/** A connected video dock can have less room for names than for its
 * controls. Measure the original text every time so expansion and returning
 * to the full list do not depend on the previous compact choice. */
export function fitRinging(dock: HTMLElement) {
  const header = dock.querySelector<HTMLElement>(".call-panel-header");
  const info = header?.querySelector<HTMLElement>(".call-panel-header-left");
  const expand = header?.querySelector<HTMLButtonElement>(".call-panel-header-actions button:last-child");
  if (!header || !info || !expand) return;

  const count = header.querySelector<HTMLElement>(".call-ringing-count:not(:empty)");
  if (!count && !header.dataset.ringing) return;
  const scroll = info.scrollTop;
  delete header.dataset.ringing;
  const controls = dock.querySelector<HTMLElement>(".call-controls");
  const picture = dock.querySelector<HTMLElement>(".call-tiles");
  if (count && controls && picture && header.getClientRects().length) {
    // Keep the full painted outline above the first row of sticky buttons.
    const bottom = controls.getBoundingClientRect().top - 4;
    const fits = (line?: HTMLElement) => {
      const bounds = info.getBoundingClientRect();
      // scrollWidth rounds to an integer. A single unwrapped count must
      // also clear the neighboring button at fractional font sizes.
      return bounds.bottom <= bottom && info.scrollWidth <= info.clientWidth &&
        (!line || line.getBoundingClientRect().width <= bounds.width);
    };
    const fitsWithPicture = (line?: HTMLElement) => fits(line) && picture.getBoundingClientRect().height > 0;
    if (header.closest(".is-theater")) {
      const space = bottom - header.getBoundingClientRect().top;
      header.style.setProperty("--ringing-space", Math.max(0, Math.floor(space)) + "px");
      if (!fits() || info.scrollHeight > info.clientHeight) header.dataset.ringing = "list";
    } else if (!fitsWithPicture()) {
      header.dataset.ringing = "summary";
      if (!fitsWithPicture(count)) {
        header.dataset.ringing = "count";
        if (!fits(count)) {
          header.dataset.ringing = "short";
          const short = info.querySelector<HTMLElement>(".call-ringing-count.is-short");
          if (!short || !fits(short)) header.dataset.ringing = "cue";
        }
      }
    }
  }

  if (header.dataset.ringing !== "list") header.style.removeProperty("--ringing-space");
  if (header.dataset.ringing && header.dataset.ringing !== "list") {
    const title = info.querySelector<HTMLElement>(".call-panel-title");
    if (title) title.id = "call-ringing-title";
    expand.setAttribute("aria-describedby", "call-ringing-title call-ringing-names");
  } else expand.removeAttribute("aria-describedby");

  if (header.dataset.ringing === "list" && info.scrollHeight > info.clientHeight) {
    info.tabIndex = 0;
    info.setAttribute("role", "region");
    info.setAttribute("aria-label", "Call and pending invitations");
    // Reassigning even the same offset cancels a native Home/End scroll.
    if (info.scrollTop !== scroll) info.scrollTop = scroll;
  } else if (info.hasAttribute("tabindex")) {
    if (info === document.activeElement) dock.focus({ preventScroll: true });
    info.removeAttribute("tabindex");
    info.removeAttribute("role");
    info.removeAttribute("aria-label");
  }
}
