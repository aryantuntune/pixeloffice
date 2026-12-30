// Optional Google Calendar HUD widget. Only the exact WELCOME owner can
// discover or change its connection; never infer connection from capability.
// Connecting is an explicit same-tab OAuth navigation, not a background action.
import { OwnedJsonRequest } from "../net/owned-json-request";
import { absentLegacyRoute } from "../integrations/office-integrations";

export interface MountCalendarConnectOptions {
  token?: string;
  fetchBase: string;
  /** Capture the room session once, not the next reconnect's ID. */
  sessionId: string;
  isCurrent(): boolean;
  /** Missing only on older servers. Explicit false means no widget or request. */
  offered?: boolean;
  fetchFn?: typeof fetch;
  /** A confirmation can supply its own exact removal handle. */
  onConnected?(): void | (() => void);
  /** Explicit navigation seam for local tests. */
  navigate?(url: string): void;
}

export interface CalendarConnectHandle {
  refresh(): Promise<void>;
  destroy(): void;
}

type Status = "hidden" | "unknown" | "connected" | "disconnected";
function connectedFlag(body: unknown): boolean | undefined {
  return body && typeof body === "object" && "connected" in body && typeof body.connected === "boolean"
    ? body.connected : undefined;
}

export function mountCalendarConnect(container: HTMLElement, opts: MountCalendarConnectOptions): CalendarConnectHandle {
  if (opts.offered === false) return { refresh: async () => {}, destroy() {} };
  const owner = { ...opts };
  const base = owner.fetchBase.replace(/\/+$/, "");
  const request = new OwnedJsonRequest(owner.fetchFn);
  const root = document.createElement("div");
  root.className = "calendar-connect";
  root.hidden = true;
  const row = document.createElement("div");
  row.className = "calendar-connect-row";
  const icon = document.createElement("span");
  icon.className = "calendar-connect-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "📆";
  const label = document.createElement("span");
  label.className = "calendar-connect-label";
  label.setAttribute("role", "status");
  label.setAttribute("aria-atomic", "true");
  // Initial discovery can already have an explicit OAuth return notice.
  label.setAttribute("aria-live", "off");
  const actions = document.createElement("div");
  actions.className = "calendar-connect-actions";
  const connectBtn = document.createElement("button");
  connectBtn.type = "button";
  connectBtn.className = "calendar-connect-btn";
  connectBtn.textContent = "Sign in";
  const disconnectBtn = document.createElement("button");
  disconnectBtn.type = "button";
  disconnectBtn.className = "calendar-disconnect-btn";
  disconnectBtn.textContent = "Disconnect";
  const checkBtn = document.createElement("button");
  checkBtn.type = "button";
  checkBtn.className = "calendar-connect-btn calendar-check-btn";
  checkBtn.textContent = "Check status";
  actions.append(connectBtn, disconnectBtn, checkBtn);
  row.append(icon, label, actions);
  root.append(row);
  container.appendChild(root);

  let state: Status = owner.offered === true ? "unknown" : "hidden";
  let lastConfirmed: "connected" | "disconnected" | undefined;
  let destroyed = false, absent = false;
  let pending: "status" | "disconnect" | undefined;
  let removeConfirmation: (() => void) | undefined;
  let generation = 0;
  const active = () => !destroyed && !absent && !!owner.sessionId && owner.isCurrent();
  const owns = (value: number) => generation === value && active();

  function clearConfirmation() {
    removeConfirmation?.();
    removeConfirmation = undefined;
  }

  function render() {
    const focused = root.ownerDocument.activeElement;
    root.hidden = state === "hidden" || !active();
    const connected = state === "connected", disconnected = state === "disconnected";
    let message = connected ? "Google Workspace connected" : disconnected ? "Sign in with Google to sync Workspace" :
      "Calendar status unavailable";
    if (pending === "status") message = "Checking Google Calendar…";
    if (pending === "disconnect") message = "Disconnecting Google Calendar…";
    if (lastConfirmed && (pending === "status" || state === "unknown")) {
      message += (pending ? " " : ". ") + "Last checked as " + lastConfirmed + ".";
    }
    if (label.textContent !== message) label.textContent = message;
    label.classList.toggle("is-connected", connected && !pending);
    connectBtn.hidden = !disconnected;
    disconnectBtn.hidden = !connected;
    // Keep the same focusable control through each result. The request
    // guards also reject direct clicks while the control is aria-disabled.
    for (const btn of [connectBtn, disconnectBtn, checkBtn]) {
      btn.setAttribute("aria-disabled", String(!!pending || root.hidden));
    }
    checkBtn.setAttribute("aria-busy", String(pending === "status"));
    if (!root.hidden && (focused === connectBtn && connectBtn.hidden || focused === disconnectBtn && disconnectBtn.hidden)) {
      checkBtn.focus({ preventScroll: true });
    }
  }

  async function refresh() {
    if (!active() || pending) return;
    const attempt = ++generation;
    pending = "status";
    render();
    const reply = await request.send(
      `${base}/api/auth/google/calendar/status?sessionId=${encodeURIComponent(owner.sessionId)}`, owner.token,
    );
    if (!reply || !owns(attempt)) return;
    pending = undefined;
    if (owner.offered === undefined && absentLegacyRoute(reply.status, reply.body)) {
      absent = true; destroy(); return;
    }
    const flag = reply.status === 200 ? connectedFlag(reply.body) : undefined;
    if (flag === undefined) state = "unknown";
    else {
      state = flag ? "connected" : "disconnected";
      lastConfirmed = state;
    }
    if (state !== "connected") clearConfirmation();
    else if (!removeConfirmation) {
      const remove = owner.onConnected?.();
      if (!owns(attempt)) {
        remove?.();
        return;
      }
      removeConfirmation = remove || undefined;
      // A confirmed OAuth return already has its own one-time announcement.
      if (removeConfirmation) label.setAttribute("aria-live", "off");
    }
    if (owns(attempt)) render();
  }

  function connect() {
    if (!active() || pending || state !== "disconnected") return;
    const target = `${base}/api/auth/google/calendar/connect?sessionId=${encodeURIComponent(owner.sessionId)}`;
    (owner.navigate ?? (url => location.assign(url)))(target);
  }

  async function disconnect() {
    if (!active() || pending || state !== "connected") return;
    const attempt = ++generation;
    pending = "disconnect";
    label.setAttribute("aria-live", "polite");
    lastConfirmed = undefined;
    clearConfirmation();
    render();
    const reply = await request.send(`${base}/api/auth/google/calendar/disconnect`, owner.token, { sessionId: owner.sessionId });
    if (!reply || !owns(attempt)) return;
    pending = undefined;
    // The server may have consumed an ambiguous write; no automatic retry
    // or optimistic connection claim. Require a fresh explicit status read.
    state = reply.status === 200 && connectedFlag(reply.body) === false ? "disconnected" : "unknown";
    if (state === "disconnected") lastConfirmed = state;
    render();
  }

  function destroy() {
    if (destroyed) return;
    const doc = root.ownerDocument;
    const focused = doc.activeElement;
    const fallback = root.contains(focused)
      ? root.closest("dialog.office-tools[open]")?.querySelector<HTMLButtonElement>(".office-tools-close")
        ?? container.closest("#hud-root")?.querySelector<HTMLButtonElement>(".hud-toggle-btn")
      : undefined;
    destroyed = true;
    generation++;
    clearConfirmation();
    pending = undefined;
    request.cancel();
    connectBtn.removeEventListener("click", connect);
    disconnectBtn.removeEventListener("click", disconnectClick);
    checkBtn.removeEventListener("click", refreshClick);
    root.remove();
    if (fallback?.isConnected && !fallback.closest("[hidden], [inert]") &&
        (doc.activeElement === doc.body || doc.activeElement === focused)) fallback.focus({ preventScroll: true });
  }
  const disconnectClick = () => void disconnect();
  const refreshClick = () => {
    if (!active() || pending) return;
    label.setAttribute("aria-live", "polite");
    void refresh();
  };
  actions.addEventListener("keydown", event => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  connectBtn.addEventListener("click", connect);
  disconnectBtn.addEventListener("click", disconnectClick);
  checkBtn.addEventListener("click", refreshClick);
  render();
  void refresh();
  return { refresh, destroy };
}
