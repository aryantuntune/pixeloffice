import { DesktopPopups, type DesktopPopupView } from "../desktop-popups";

function explanation(view: Readonly<DesktopPopupView>): string {
  if (!view.online) return "Reconnect to allow desktop popups.";
  if (view.pending === "reactions") return "Waiting for permission. Uncheck to stay off.";
  if (view.pending === "calls") return "Waiting for permission. Reactions stay off.";
  switch (view.permission) {
    case "unsupported": return "Desktop popups are unavailable here. Calls and reactions still appear in the office.";
    case "denied": return "Notifications are blocked. To allow popups, change this site’s browser settings.";
    case "granted": return view.savedForNextOpen
      ? "Reaction popups are off in this tab. They’re on for new tabs and after reload. Call popups are allowed."
      : "Your browser allows incoming call popups.";
    case "default": return view.unconfirmed
      ? "No permission yet. This also allows call alerts."
      : "Turning this on also allows incoming call alerts.";
  }
}

export function createDesktopPopupControls() {
  const root = document.createElement("div");
  root.className = "settings-popups";
  root.innerHTML = `
    <label class="settings-field settings-toggle">
      <span class="settings-label">Desktop popups for greetings and reactions</span>
      <input type="checkbox" aria-describedby="popup-status">
    </label>
    <p id="popup-status" role="status" tabindex="-1"></p>
    <button type="button" aria-describedby="popup-status" hidden>Allow call popups only</button>
  `;
  const input = root.querySelector("input")!;
  const status = root.querySelector("p")!;
  const calls = root.querySelector("button")!;
  const controller = new DesktopPopups(view => {
    const disable = !view.checked && (!view.online || view.pending === "calls" ||
      view.permission === "unsupported" || view.permission === "denied");
    const hideCalls = !view.online || view.permission !== "default";
    const message = explanation(view) + (view.temporary ? " Couldn’t save this choice. It applies only in this tab until reload." : "");
    if (status.textContent !== message) status.textContent = message;
    if ((hideCalls && document.activeElement === calls) || (disable && document.activeElement === input)) {
      status.focus({ preventScroll: true });
    }
    input.checked = view.checked;
    input.disabled = disable;
    calls.hidden = hideCalls;
    calls.setAttribute("aria-disabled", String(!!view.pending));
  });
  input.addEventListener("change", () => controller.setReactions(input.checked));
  calls.addEventListener("click", () => {
    if (!calls.hidden && calls.getAttribute("aria-disabled") !== "true") controller.allowCalls();
  });
  root.addEventListener("keydown", event => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  return { root, controller };
}
