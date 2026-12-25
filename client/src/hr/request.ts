/** Only session owners can consume a response. Canceled requests may still
 * finish on the provider, so a timeout never causes a second POST. */
export interface HrReply {
  status: number;
  body: unknown;
}

export class HrRequest {
  private active?: AbortController;

  constructor(private readonly request: typeof fetch = (...args) => fetch(...args)) {}

  get busy() { return this.active !== undefined; }

  cancel() {
    const old = this.active;
    this.active = undefined;
    old?.abort();
  }

  send(url: string, token?: string, input?: object): Promise<HrReply | undefined> {
    if (this.active) return Promise.resolve(undefined);
    const controller = this.active = new AbortController();
    const { signal } = controller;
    // The local ESS proxy allows up to 120 seconds by default for sign-in.
    const timer = setTimeout(() => controller.abort(), input ? 125_000 : 15_000);
    const interrupted: HrReply = { status: 0, body: null };
    const aborted = new Promise<HrReply>(resolve =>
      signal.addEventListener("abort", () => resolve(interrupted), { once: true }));
    let result: Promise<HrReply>;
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
