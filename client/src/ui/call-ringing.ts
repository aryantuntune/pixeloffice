/** Removing the cue can unwrap a line, clamp scrollTop and stop an
 * in-progress keyboard scroll. Measure the cue-free column alongside the
 * expanded list instead. Keep the real list and its native scroll range. */
function fitsWithoutCue(header: HTMLElement, info: HTMLElement, tools: HTMLElement, height: number) {
  const probe = document.createElement("div");
  probe.className = "call-panel-header";
  probe.inert = true;
  probe.setAttribute("aria-hidden", "true");
  probe.style.setProperty("--ringing-space", header.style.getPropertyValue("--ringing-space"));
  Object.assign(probe.style, {
    position: "absolute", visibility: "hidden", overflow: "clip", top: "0", left: "0",
    width: header.getBoundingClientRect().width + "px",
  });
  const column = info.cloneNode(true) as HTMLElement;
  column.removeAttribute("id");
  column.removeAttribute("tabindex");
  column.removeAttribute("role");
  column.removeAttribute("aria-label");
  column.querySelectorAll("[id]").forEach(el => el.removeAttribute("id"));
  // Use the same flex layout and typography, without duplicating controls.
  const spacer = document.createElement("div");
  const buttons = tools.getBoundingClientRect();
  spacer.style.flex = "0 0 " + buttons.width + "px";
  spacer.style.height = buttons.height + "px";
  probe.append(column, spacer);
  header.after(probe);
  try {
    return column.getBoundingClientRect().bottom - probe.getBoundingClientRect().top <= height &&
      column.scrollHeight <= column.clientHeight && column.scrollWidth <= column.clientWidth;
  } finally {
    probe.remove();
  }
}

/** A connected video dock can have less room for names than for its
 * controls. Measure the original text every time so expansion and returning
 * to the full list do not depend on the previous compact choice. */
export function fitRinging(dock: HTMLElement) {
  const header = dock.querySelector<HTMLElement>(".call-panel-header");
  const info = header?.querySelector<HTMLElement>(".call-panel-header-left");
  const tools = header?.querySelector<HTMLElement>(".call-panel-header-actions");
  const expand = tools?.querySelector<HTMLButtonElement>("button:last-child");
  if (!header || !info || !tools || !expand) return;

  const count = header.querySelector<HTMLElement>(".call-ringing-count:not(:empty)");
  if (!count && !header.dataset.ringing) return;
  const controls = dock.querySelector<HTMLElement>(".call-controls");
  const picture = dock.querySelector<HTMLElement>(".call-tiles");
  const theater = header.closest(".is-theater");
  const measuring = count && controls && picture && header.getClientRects().length;
  const reading = measuring && theater && header.dataset.ringing === "list";
  if (!reading) delete header.dataset.ringing;
  if (measuring) {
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
    if (theater) {
      const space = bottom - header.getBoundingClientRect().top;
      header.style.setProperty("--ringing-space", Math.max(0, Math.floor(space)) + "px");
      if (reading) {
        if (fitsWithoutCue(header, info, tools, space)) delete header.dataset.ringing;
      } else if (!fits() || info.scrollHeight > info.clientHeight) {
        header.dataset.ringing = "list";
      }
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
  } else if (info.hasAttribute("tabindex")) {
    if (info === document.activeElement) dock.focus({ preventScroll: true });
    info.removeAttribute("tabindex");
    info.removeAttribute("role");
    info.removeAttribute("aria-label");
  }
}
