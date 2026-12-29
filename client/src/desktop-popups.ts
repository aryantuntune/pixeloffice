const KEY = "pixeloffice.settings.reactionPopups";
type Permission = NotificationPermission | "unsupported";
type Request = "reactions" | "calls";

export interface DesktopPopupView {
  online: boolean;
  permission: Permission;
  checked: boolean;
  pending?: Request;
  unconfirmed: boolean;
  temporary: boolean;
  savedForNextOpen: boolean;
}

export interface DesktopPopupPort {
  permission(): Permission;
  request(): Promise<NotificationPermission>;
  notify(body: string): void;
  read(): boolean;
  write(enabled: boolean): void;
}

const browser: DesktopPopupPort = {
  permission() {
    if (typeof Notification !== "function") return "unsupported";
    const permission = Notification.permission;
    if (permission === "granted" || permission === "denied") return permission;
    return permission === "default" && typeof Notification.requestPermission === "function"
      ? "default" : "unsupported";
  },
  request: () => Notification.requestPermission(),
  notify: body => { new Notification("PixelOffice", { body }); },
  read: () => localStorage.getItem(KEY) === "1",
  write: enabled => enabled ? localStorage.setItem(KEY, "1") : localStorage.removeItem(KEY),
};

/** One subscription per Settings surface, independent of office reconnects. */
export function watchPopupChoice(controller: DesktopPopups): () => void {
  function changed(event: StorageEvent) {
    if (event.key !== null && event.key !== KEY) return;
    try {
      if (event.storageArea !== window.localStorage) return;
    } catch { return; }
    controller.restore(event.key === null || event.newValue !== "1");
  }
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}

/** Settings survives a new WELCOME. Only a confirmed choice survives with it.
 * Call alerts already use the browser grant independently in the call panel. */
export class DesktopPopups {
  private owner?: () => boolean;
  private attempt?: { kind: Request };
  private enabled = false;
  private saved = false;
  private temporary = false;
  private unconfirmed = false;

  constructor(
    private readonly render: (view: Readonly<DesktopPopupView>) => void,
    private readonly port: DesktopPopupPort = browser,
  ) {
    try { this.enabled = this.saved = port.read(); } catch { /* Off until explicitly enabled. */ }
  }

  connect(isCurrent: () => boolean): void {
    this.owner = isCurrent;
    this.attempt = undefined;
    this.unconfirmed = false;
    this.restore();
  }

  disconnect(): void {
    this.owner = undefined;
    this.attempt = undefined;
    this.unconfirmed = false;
    this.refresh();
  }

  private save(enabled: boolean): void {
    this.enabled = enabled;
    try {
      this.port.write(enabled);
      this.saved = enabled;
      this.temporary = false;
    } catch {
      this.temporary = true;
    }
  }

  // An event can arrive after a newer write. Re-read the current choice.
  // A saved On is for a new tab or reload, never consent in an open tab.
  private reconcile(removed = false): void {
    if (this.temporary && !removed) return;
    let current: boolean;
    try { current = this.port.read(); } catch {
      if (!removed) return;
      current = false;
    }
    if (!current && (this.saved || removed)) {
      this.enabled = false;
      this.temporary = false;
      if (this.attempt?.kind === "reactions") this.attempt = undefined;
    }
    this.saved = current;
  }

  restore(removed = false): void {
    this.reconcile(removed);
    this.refresh();
  }

  private permission(): Permission {
    try {
      const permission = this.port.permission();
      // After revocation, a later calls-only grant must not restore reactions.
      if (this.enabled && (permission === "denied" || permission === "default")) this.save(false);
      return permission;
    } catch { return "unsupported"; }
  }

  refresh(): void {
    const permission = this.permission();
    this.render({
      online: !!this.owner?.(), permission,
      checked: this.attempt?.kind === "reactions" || (this.enabled && permission === "granted"),
      pending: this.attempt?.kind, unconfirmed: this.unconfirmed, temporary: this.temporary,
      savedForNextOpen: this.saved && !this.enabled && !this.temporary,
    });
  }

  setReactions(enabled: boolean): void {
    if (!enabled) {
      if (this.attempt?.kind === "reactions") this.attempt = undefined;
      this.unconfirmed = false;
      if (this.enabled) this.save(false);
      this.refresh();
      return;
    }
    void this.enable("reactions");
  }

  allowCalls(): void {
    void this.enable("calls");
  }

  private async enable(kind: Request): Promise<void> {
    const owner = this.owner;
    if (!owner?.() || this.attempt) return;
    const permission = this.permission();
    this.unconfirmed = false;
    if (permission !== "default") {
      if (kind === "reactions" && permission === "granted") this.save(true);
      this.refresh();
      return;
    }

    // Each deliberate gesture owns one request, even across Off → On in the
    // same session. The browser can still grant permission after we retire it.
    const attempt = this.attempt = { kind };
    this.refresh();
    let result: NotificationPermission | undefined;
    try { result = await this.port.request(); } catch { /* Permission remains unconfirmed. */ }
    if (this.attempt === attempt && owner() && kind === "reactions") this.reconcile();
    if (this.attempt !== attempt || owner !== this.owner || !owner()) {
      // A late browser grant can affect calls even in a replacement office.
      // Only read current permission. Never apply the retired result.
      if (!this.attempt && this.owner?.()) this.refresh();
      return;
    }
    this.attempt = undefined;
    if (result === "granted" && this.permission() === "granted") {
      if (kind === "reactions") this.save(true);
    } else this.unconfirmed = true;
    this.refresh();
  }

  reaction(body: string): void {
    if (!this.owner?.() || !this.enabled) return;
    // The storage event can still be queued when the next greeting arrives.
    this.reconcile();
    if (!this.enabled || this.permission() !== "granted") return this.refresh();
    try { this.port.notify(body); } catch { /* The in-office bubble and toast came first. */ }
  }
}
