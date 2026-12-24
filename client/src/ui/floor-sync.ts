import type { FloorSyncView } from "../floor-sync";

export interface FloorSyncActions {
  onLocationSync(enabled: boolean): void;
  onLocationRequest(kind: "pair" | "network"): void;
}

function statusText(view: Readonly<FloorSyncView>): string {
  switch (view.status) {
    case "off": return "";
    case "offline": return "Disconnected. You can turn off sync now.";
    case "waiting": return "Waiting for the office…";
    case "checking": return "Checking your network…";
    case "detected": return view.paired ? "Wi-Fi helper connected." : "Network check complete.";
    case "paired": return "Paired. Waiting for a reading…";
    case "code": return "Code ready. It expires in 2 minutes.";
    case "expired": return "Pairing expired. Request a new code.";
    case "busy": return "Please wait a moment and try again.";
    case "denied": return "Sync couldn’t start. Try turning it on again.";
    case "unavailable":
      if (view.paired) return "Wi-Fi unavailable. The helper will check again.";
      if (!view.canCheck && view.canPair) return "Pair a Wi-Fi helper to detect your floor.";
      if (!view.canCheck) return "Network detection is unavailable in this office.";
      return "Couldn’t detect your floor. You can check again.";
  }
}

export function createFloorSyncControls(actions: FloorSyncActions) {
  const root = document.createElement("div");
  root.className = "settings-floor";
  // Static markup only. Private values are always assigned as text.
  root.innerHTML = `
    <label class="settings-field settings-toggle settings-loc">
      <span class="settings-loc-text">
        <span class="settings-label">Sync my floor</span>
        <span class="settings-note" id="floor-privacy">Show Office or Remote and move to a detected floor. This login only. No location history.</span>
      </span>
      <input type="checkbox" aria-label="Sync my floor" aria-describedby="floor-privacy">
    </label>
    <p class="settings-sync-state" role="status"></p>
    <button type="button" class="settings-check" hidden>Check network again</button>
    <details class="settings-wifi" hidden>
      <summary>Pair a Wi-Fi helper</summary>
      <p>Start the helper from your office administrator. It sends your current Wi-Fi name to this office while paired.</p>
      <div class="settings-code" hidden>
        <code aria-label="One-time pairing code"></code>
        <button type="button">Copy code</button>
      </div>
      <p class="settings-copy-note" role="status"></p>
      <button type="button" class="settings-issue">Show pairing code</button>
      <p class="settings-pair-note"></p>
    </details>
  `;
  const input = root.querySelector("input")!;
  const status = root.querySelector<HTMLElement>(".settings-sync-state")!;
  const check = root.querySelector<HTMLButtonElement>(".settings-check")!;
  const details = root.querySelector("details")!;
  const issue = root.querySelector<HTMLButtonElement>(".settings-issue")!;
  const pairNote = root.querySelector<HTMLElement>(".settings-pair-note")!;
  const row = root.querySelector<HTMLElement>(".settings-code")!;
  const output = root.querySelector("code")!;
  const copy = row.querySelector("button")!;
  const copied = root.querySelector<HTMLElement>(".settings-copy-note")!;
  input.addEventListener("change", () => actions.onLocationSync(input.checked));
  check.addEventListener("click", () => actions.onLocationRequest("network"));
  issue.addEventListener("click", () => actions.onLocationRequest("pair"));
  copy.addEventListener("click", async () => {
    const code = output.textContent;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      if (output.textContent === code) copied.textContent = "Code copied.";
    } catch {
      if (output.textContent === code) copied.textContent = "Select the code and copy it manually.";
    }
  });

  return {
    root,
    collapse: () => { details.open = false; },
    render(view: Readonly<FloorSyncView>) {
      input.checked = view.enabled;
      input.disabled = !view.online && !view.enabled;
      status.textContent = statusText(view);
      check.hidden = !view.enabled || !view.canCheck || view.paired || !!view.code;
      const pending = view.status === "waiting" || view.status === "checking";
      check.setAttribute("aria-disabled", String(pending));
      details.hidden = !view.enabled || !view.canPair;
      if (details.hidden) details.open = false;
      if (!view.code && document.activeElement === copy) issue.focus();
      output.textContent = view.code;
      row.hidden = !view.code;
      copied.textContent = "";
      issue.textContent = view.paired ? "Replace helper" : view.code ? "Refresh code" : "Show pairing code";
      issue.setAttribute("aria-disabled", String(view.status === "waiting"));
      pairNote.textContent = view.paired ? "Replacing disconnects the current helper immediately."
        : view.code ? "Enter the code at the helper prompt. Refreshing cancels this code." : "";
    },
  };
}
