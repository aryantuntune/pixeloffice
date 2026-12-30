// Draw the available action, even when the platform has no emoji fonts.
const artwork = {
  preview: [
    ["Hide my video", "M3 3l18 18 M6 6.5Q3.5 8.4 1.5 12Q6 19 12 19Q14.2 19 16 18 M10 5.2Q17 4 22.5 12Q21 14.3 19 16 M9 9a4.2 4.2 0 0 0 6 6"],
    ["Show my video", "M1.5 12Q6 5 12 5T22.5 12Q18 19 12 19T1.5 12Z M15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0"],
  ],
  theater: [
    ["Expand theater mode", "M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5"],
    ["Restore compact dock", "M4 9h5V4 M15 4v5h5 M20 15h-5v5 M9 20v-5H4"],
  ],
} as const;

/** Keep the focusable button and its decorative drawing in place during roster updates. */
export function mountDockTool(button: HTMLButtonElement, tool: keyof typeof artwork) {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("fill", "none");
  icon.setAttribute("stroke", "currentColor");
  icon.setAttribute("stroke-width", "2.3");
  icon.setAttribute("stroke-linecap", "round");
  icon.setAttribute("stroke-linejoin", "round");
  const path = icon.appendChild(document.createElementNS(ns, "path"));
  button.appendChild(icon);
  return (active: boolean) => {
    const [action, drawing] = artwork[tool][active ? 1 : 0];
    if (button.title === action) return;
    button.classList.toggle("is-active", active);
    button.title = action;
    button.setAttribute("aria-label", action);
    path.setAttribute("d", drawing);
  };
}
