import { OwnedJsonRequest } from "./net/owned-json-request";
import { isEventReceipt, isMeetingReceipt, isRecord, UNCONFIRMED_EVENT, UNCONFIRMED_MEETING } from "./scheduling-receipt";

/** Requests belong to one rendered panel of one authenticated session. */
export interface AdminSession {
  base: string;
  token: string | null;
  isCurrent(): boolean;
}

type Result<T> = { ok: true; data: T } | { ok: false; error: string; uncertain?: boolean };

function confirmed(path: string, status: number, data: Record<string, unknown>, draft: object) {
  if (path === "/api/events") return status === 201 && isEventReceipt(data, draft);
  if (path === "/api/meetings") return status === 201 && isMeetingReceipt(data, draft);
  // Older broadcast receipts omit partial. A 202 only confirms enqueueing.
  return path === "/api/broadcast" && status === 202 && Object.hasOwn(data, "ok") && data.ok === true &&
    (!Object.hasOwn(data, "partial") || typeof data.partial === "boolean");
}

export class AdminPanel {
  private readonly abort = new AbortController();
  private sending = false;
  private finished = false;

  constructor(private readonly session: AdminSession, private readonly send: typeof fetch = (...args) => fetch(...args)) {}

  get signal() { return this.abort.signal; }
  get current() { return !this.signal.aborted && this.session.isCurrent(); }
  get posting() { return this.sending; }
  get writable() { return this.current && !this.sending && !this.finished; }
  dispose() { this.abort.abort(); }

  async read<T>(path: "/api/users" | "/api/meetings/rooms") {
    if (!this.current) return;
    const result = await this.request<T>(path);
    if (this.current) return result;
  }

  async write<T>(path: "/api/meetings" | "/api/events" | "/api/broadcast", body: object) {
    if (!this.writable) return;
    this.sending = true;
    const result = await this.request<T>(path, body);
    this.sending = false;
    if (!this.current) return;
    // A second intent must use a fresh form after success or a lost reply.
    this.finished = result.ok || !!result.uncertain;
    return result;
  }

  private async request<T>(path: string, body?: object): Promise<Result<T>> {
    const { token, base } = this.session;
    // Room and audience reads can overlap. Each request owns a separate
    // deadline covering both fetch and JSON, including transports ignoring abort.
    let rejection = 0;
    const request = new OwnedJsonRequest(async (url, init) => {
      const response = await this.send(url, init);
      if (!this.current || init?.signal?.aborted) throw new Error("Request retired");
      // These endpoints reject before mutation. Keep that fact even if
      // the explanatory JSON never arrives or cannot be decoded.
      if ([400, 401, 403, 413, 415, 429].includes(response.status)) rejection = response.status;
      return response;
    });
    const cancel = () => request.cancel();
    this.signal.addEventListener("abort", cancel, { once: true });
    try {
      const reply = await request.send(base + path, token ?? undefined, body);
      const status = reply?.status || rejection;
      const data = reply?.body;
      if (status >= 200 && status < 300 && isRecord(data) && (!body || confirmed(path, status, data, body))) {
        return { ok: true, data: data as T };
      }
      if (status === 401 || status === 403) {
        return { ok: false, error: "You no longer have access. Sign in again or contact your administrator." };
      }
      if (status === 400) {
        return { ok: false, error: isRecord(data) && typeof data.error === "string" && data.error.trim()
          ? data.error : "Check the form and try again." };
      }
      if (path === "/api/events" || path === "/api/meetings") {
        // The JSON parser rejects these requests before entering the scheduler.
        if (status === 413) return { ok: false, error: path === "/api/events"
          ? "This request is too large. Try a shorter event title."
          : "This request is too large. Shorten the title or invite fewer people." };
        if (status === 415) return { ok: false, error: "The office could not read this request format. Contact your administrator." };
      }
      // A publication hold explicitly rejects creation before any mutation.
      // A plain 503, even with a similar message, cannot establish that.
      if (path === "/api/events" && status === 503 && isRecord(data) &&
          data.code === "EVENT_CREATION_PAUSED" && typeof data.error === "string" && data.error.trim()) {
        return { ok: false, error: data.error };
      }
      if (status === 429) return { ok: false, error: "Too many requests. Wait a moment before trying again." };
    } finally {
      this.signal.removeEventListener("abort", cancel);
    }
    return body
      ? { ok: false, uncertain: true, error: path === "/api/broadcast"
          ? "No broadcast confirmation received. Check with recipients before retrying."
          : path === "/api/events" ? UNCONFIRMED_EVENT : UNCONFIRMED_MEETING }
      : { ok: false, error: "Could not load this list. Try again in a moment." };
  }
}
