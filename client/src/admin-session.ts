/** Requests belong to one rendered panel of one authenticated session. */
export interface AdminSession {
  base: string;
  token: string | null;
  isCurrent(): boolean;
}

type Result<T> = { ok: true; data: T } | { ok: false; error: string; uncertain?: boolean };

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
    const result = await this.request<T>(path, JSON.stringify(body));
    this.sending = false;
    if (!this.current) return;
    // A second intent must use a fresh form after success or a lost reply.
    this.finished = result.ok || !!result.uncertain;
    return result;
  }

  private async request<T>(path: string, body?: string): Promise<Result<T>> {
    const { token, base } = this.session;
    try {
      const response = await this.send(base + path, {
        method: body ? "POST" : "GET", cache: "no-store", signal: this.signal,
        headers: {
          ...(body && { "Content-Type": "application/json" }),
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body,
      });
      if (response.ok) {
        const data = await response.json();
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid reply");
        // Broadcast success is a specific enqueue receipt, not merely an
        // arbitrary successful JSON response. Preserve the older {ok:true}
        // response but never accept a malformed or contradictory receipt.
        if (body && path === "/api/broadcast" && (
          response.status !== 202 || !Object.hasOwn(data, "ok") || data.ok !== true ||
          (Object.hasOwn(data, "partial") && typeof data.partial !== "boolean")
        )) throw new Error("Invalid broadcast receipt");
        return { ok: true, data: data as T };
      }
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: "You no longer have access. Sign in again or contact your administrator." };
      }
      if (response.status === 400) {
        const data = await response.json().catch(() => null);
        return { ok: false, error: typeof data?.error === "string" ? data.error : "Check the form and try again." };
      }
      if (path === "/api/events" && response.status === 503) {
        // Only this explicit pre-creation rejection leaves the draft writable.
        // A generic service failure might follow an accepted write.
        const data = await response.json().catch(() => null);
        if (data?.code === "EVENT_CREATION_PAUSED" && typeof data.error === "string" && data.error.trim()) {
          return { ok: false, error: data.error };
        }
      }
      if (response.status === 429) return { ok: false, error: "Too many requests. Wait a moment before trying again." };
    } catch {
      // Transport failures and unreadable successful replies are ambiguous.
    }
    return body
      ? { ok: false, uncertain: true, error: path === "/api/broadcast"
          ? "No broadcast confirmation received. Check with recipients before retrying."
          : "No confirmation received. Check the office and your calendar before retrying." }
      : { ok: false, error: "Could not load this list. Try again in a moment." };
  }
}
