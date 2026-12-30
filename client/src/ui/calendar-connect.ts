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
  icon.textContent = "📆";
  const label = document.createElement("span");
  label.className = "calendar-connect-label";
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
  checkBtn.className = "calendar-connect-btn";
  checkBtn.textContent = "Check status";
  row.append(icon, label, connectBtn, disconnectBtn, checkBtn);
  root.append(row);
  container.appendChild(root);

  let state: Status = owner.offered === true ? "unknown" : "hidden";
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
    root.hidden = state === "hidden" || !active();
    const connected = state === "connected", disconnected = state === "disconnected";
    label.textContent = connected ? "Google Workspace connected" : disconnected ? "Sign in with Google to sync Workspace" :
      pending ? "Checking Google Calendar…" : "Calendar status unavailable";
    label.classList.toggle("is-connected", connected);
    connectBtn.hidden = !disconnected;
    disconnectBtn.hidden = !connected;
    checkBtn.hidden = state !== "unknown";
    for (const btn of [connectBtn, disconnectBtn, checkBtn]) btn.disabled = !!pending || !active();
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
    else state = flag ? "connected" : "disconnected";
    render();
    if (state !== "connected") clearConfirmation();
    else if (!removeConfirmation) removeConfirmation = owner.onConnected?.() || undefined;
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
    clearConfirmation();
    render();
    const reply = await request.send(`${base}/api/auth/google/calendar/disconnect`, owner.token, { sessionId: owner.sessionId });
    if (!reply || !owns(attempt)) return;
    pending = undefined;
    // The server may have consumed an ambiguous write; no automatic retry
    // or optimistic connection claim. Require a fresh explicit status read.
    state = reply.status === 200 && connectedFlag(reply.body) === false ? "disconnected" : "unknown";
    render();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation++;
    clearConfirmation();
    pending = undefined;
    request.cancel();
    connectBtn.removeEventListener("click", connect);
    disconnectBtn.removeEventListener("click", disconnectClick);
    checkBtn.removeEventListener("click", refreshClick);
    root.remove();
  }
  const disconnectClick = () => void disconnect();
  const refreshClick = () => void refresh();
  connectBtn.addEventListener("click", connect);
  disconnectBtn.addEventListener("click", disconnectClick);
  checkBtn.addEventListener("click", refreshClick);
  render();
  void refresh();
  return { refresh, destroy };
}
