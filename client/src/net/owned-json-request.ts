/** Only session owners can consume a response. Canceled requests may still
 * finish on the provider, so a timeout never causes a second POST. */
export interface OwnedJsonReply {
  status: number;
  body: unknown;
}

export class OwnedJsonRequest {
  private active?: AbortController;

  constructor(
    private readonly request: typeof fetch = (...args) => fetch(...args),
    private readonly writeTimeoutMs = 15_000,
  ) {}

  get busy() { return this.active !== undefined; }

  cancel() {
    const old = this.active;
    this.active = undefined;
    old?.abort();
  }

  send(url: string, token?: string, input?: object): Promise<OwnedJsonReply | undefined> {
    if (this.active) return Promise.resolve(undefined);
    const controller = this.active = new AbortController();
    const { signal } = controller;
    // A caller can choose its provider's bounded action timeout. The owner
    // still fences any response after cancellation or replacement.
    const timer = setTimeout(() => controller.abort(), input ? this.writeTimeoutMs : 15_000);
    const interrupted: OwnedJsonReply = { status: 0, body: null };
    const aborted = new Promise<OwnedJsonReply>(resolve =>
      signal.addEventListener("abort", () => resolve(interrupted), { once: true }));
    let result: Promise<OwnedJsonReply>;
    try {
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = "Bearer " + token;
      if (input) headers["Content-Type"] = "application/json";
      result = this.request(url, {
        method: input ? "POST" : "GET", headers, signal, cache: "no-store", redirect: "error",
        body: input ? JSON.stringify(input) : undefined,
      }).then(async res => ({ status: res.status, body: await res.json() as unknown }))
        .catch(() => interrupted);
    } catch {
      result = Promise.resolve(interrupted);
    }
    return Promise.race([aborted, result]).then(reply => {
      clearTimeout(timer);
      if (this.active !== controller) return;
      this.active = undefined;
      return reply;
    });
  }
}
