import type { FloorSyncCodePayload, FloorSyncStatus, SetLocationSyncPayload } from "@pixeloffice/shared";

export type FloorSyncRequest = "pair" | "network" | "landing";

export interface FloorSyncView {
  enabled: boolean;
  online: boolean;
  status: FloorSyncStatus | "off" | "waiting" | "offline";
  canCheck: boolean;
  canPair: boolean;
  paired: boolean;
  code: string;
  retryLanding?: number;
}

interface FloorSyncPorts {
  send(payload: SetLocationSyncPayload): void;
  render(view: Readonly<FloorSyncView>): void;
}

type Check = (ticket: string, signal: AbortSignal) => Promise<boolean>;

export function networkCheck(base: string, token?: string): Check {
  return async (ticket, signal) => {
    const response = await fetch(base + "/api/location/network", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: JSON.stringify({ ticket }), cache: "no-store", redirect: "error", signal,
    });
    return response.ok;
  };
}

function empty(online: boolean): FloorSyncView {
  return {
    online, enabled: false, status: "off", code: "",
    canCheck: false, canPair: false, paired: false,
  };
}

/** One login, including automatic transport reconnects. Nothing in browser storage. */
export class FloorSyncController {
  private owner?: string;
  private session?: string;
  private check?: Check;
  private consentId = 0;
  private pending?: AbortController;
  private expiry?: ReturnType<typeof setTimeout>;
  private view = empty(false);

  constructor(private readonly ports: FloorSyncPorts) {}

  // The local stand-in mints a fresh userId per transport. It has no signed
  // subject, so the explicit login boundary (reset) identifies that user.
  connected(session: string, owner: string | undefined, check: Check): void {
    if (this.session === session && this.owner === owner) return;
    const restore = this.view.enabled && this.owner === owner;
    this.clear();
    this.session = session;
    this.owner = owner;
    this.check = check;
    this.view = empty(true);
    if (restore) this.enable(true);
    else this.publish({});
  }

  disconnected(): void {
    this.clear();
    this.session = undefined;
    this.check = undefined;
    const enabled = this.view.enabled;
    this.publish({ ...empty(false), enabled, status: enabled ? "offline" : "off" });
  }

  reset(withdraw = true): void {
    if (withdraw && this.view.online && this.view.enabled) this.ports.send({ enabled: false });
    this.owner = undefined;
    this.view = empty(false);
    this.disconnected();
  }

  enable(enabled: boolean): void {
    if (enabled === this.view.enabled || (enabled && !this.view.online)) return;
    this.clear();
    const online = this.view.online;
    this.view = empty(online);
    if (!enabled) {
      this.publish({});
      if (online) this.ports.send({ enabled: false });
      return;
    }
    ++this.consentId;
    this.request();
  }

  request(request?: FloorSyncRequest): void {
    if (!this.view.online || (!request && this.view.enabled)) return;
    if (request && (!this.view.enabled || this.view.status === "waiting")) return;
    if (request === "pair" && !this.view.canPair) return;
    if (request === "network" && (!this.view.canCheck || this.view.paired || this.view.status === "checking")) return;
    const retryLanding = request === "landing" ? this.view.retryLanding : undefined;
    if (request === "landing" && !retryLanding) return;
    this.clear();
    this.publish({ enabled: true, code: "", status: "waiting", retryLanding });
    this.schedule(retryLanding ? "busy" : "unavailable", 10000);
    const action = request === "landing" ? { retryLanding } : request ? { request } : {};
    this.ports.send({ enabled: true, consentId: this.consentId, ...action });
  }

  receive(message: FloorSyncCodePayload): void {
    if (!this.view.enabled || !this.view.online || message.consentId !== this.consentId || !message.status) return;
    this.clear();
    const status = message.status;
    if (status === "denied") {
      this.publish({ ...empty(true), status });
      return;
    }
    const code = status === "code" ? message.code : "";
    const retryLanding = (status === "detected" || status === "busy") &&
      Number.isSafeInteger(message.retryLanding) && message.retryLanding! > 0 ? message.retryLanding : undefined;
    this.publish({
      status, code, retryLanding, canPair: message.canPair ?? this.view.canPair,
      canCheck: message.canCheck ?? this.view.canCheck, paired: message.paired ?? this.view.paired,
    });
    if (code) this.schedule("expired", message.expiresInMs ?? 120000);
    if (status === "checking" && message.networkTicket && this.check) {
      this.schedule("unavailable", message.expiresInMs ?? 30000);
      const controller = this.pending = new AbortController();
      void this.submit(this.check, message.networkTicket, controller);
    }
  }

  private async submit(check: Check, ticket: string, controller: AbortController): Promise<void> {
    try {
      // Only the private socket response confirms the result. A late HTTP
      // failure after that response (or after a newer check) has no effect.
      if (await check(ticket, controller.signal)) return;
    } catch { /* network errors stay local and never include the ticket */ }
    if (this.pending !== controller) return;
    this.clear();
    this.publish({ status: "unavailable" });
  }

  private schedule(status: "expired" | "unavailable" | "busy", ms: number): void {
    this.expiry = setTimeout(() => {
      this.clear();
      this.publish({ status, code: "", retryLanding: undefined });
    }, ms);
  }

  private clear(): void {
    clearTimeout(this.expiry);
    this.pending?.abort();
    this.pending = undefined;
  }

  private publish(patch: Partial<FloorSyncView>): void {
    this.view = { ...this.view, ...patch };
    this.ports.render(this.view);
  }
}
