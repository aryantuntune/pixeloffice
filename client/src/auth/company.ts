import { DEPARTMENTS, type Department } from "@pixeloffice/shared";

export type CompanyLogin =
  | { token: string; name: string; department: Department }
  | "blocked" | "denied" | "unavailable";

const handle = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{43}$/.test(value);

/** Called synchronously from a user gesture. No opener, web storage,
 * fragment or cookie contains the tab proof. Only the original closure can
 * finish the exchange, even if another tab receives a broadcast. */
export async function openCompany(
  base: string, signal: AbortSignal, request: typeof fetch = fetch,
): Promise<CompanyLogin> {
  if (base !== location.origin || location.protocol !== "https:" || !window.BroadcastChannel ||
      signal.aborted) return "unavailable";
  const popup = window.open("about:blank", "_blank");
  if (!popup) return "blocked";
  const expiry = new AbortController();
  const timeout = setTimeout(() => expiry.abort(), 180_000);
  let channel: BroadcastChannel | undefined;
  let attempt: { state: string; proof: string } | undefined;
  const post = async (path: string, body: object, active: AbortSignal) => {
    const result = await request(base + "/api/auth/company/" + path, {
      method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json", "X-PixelOffice-Company": "1" },
      signal: AbortSignal.any([active, AbortSignal.timeout(12_000)]),
      body: JSON.stringify(body),
    });
    if (result.status !== 200) throw new Error("Sign-in unavailable");
    return result.json();
  };

  try {
    popup.opener = null;
    popup.document.title = "PixelOffice";
    popup.document.body.textContent = "Opening your company’s sign-in page…";
    const active = AbortSignal.any([expiry.signal, signal]);
    const start = await post("start", {}, active);
    if (!handle(start?.state) || !handle(start?.proof)) return "unavailable";
    const { state, proof } = start;
    attempt = { state, proof };
    active.throwIfAborted();
    const url = new URL(start.authorizationUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.hash ||
        url.searchParams.get("state") !== state || url.searchParams.get("response_mode") !== "form_post" ||
        url.searchParams.get("redirect_uri") !== base + "/api/auth/company/callback") return "unavailable";

    const bus = channel = new BroadcastChannel("pixeloffice.company." + state);
    const receipt = await new Promise<{ ticket?: string; error?: string }>((resolve, reject) => {
      active.addEventListener("abort", () => reject(new Error("Sign-in stopped")), { once: true });
      bus.onmessage = event => {
        if (event.origin === location.origin && event.data?.state === state) resolve(event.data);
      };
      popup.location.replace(url.href);
    });
    active.throwIfAborted();
    if (receipt.error) {
      attempt = undefined;
      return receipt.error === "denied" ? "denied" : "unavailable";
    }
    if (!handle(receipt.ticket)) return "unavailable";
    const user = await post("finish", { state, proof, ticket: receipt.ticket }, active);
    active.throwIfAborted();
    attempt = undefined;
    if (typeof user?.token !== "string" || !/^[!-~]{1,8192}$/.test(user.token) ||
        typeof user.name !== "string" || !user.name.trim() || !DEPARTMENTS.includes(user.department)) return "unavailable";
    return { token: user.token, name: user.name, department: user.department };
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timeout);
    channel?.close();
    try { popup.close(); } catch { /* A provider may isolate its own window. */ }
    if (attempt) {
      void request(base + "/api/auth/company/cancel", {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: { "Content-Type": "application/json", "X-PixelOffice-Company": "1" },
        body: JSON.stringify(attempt), keepalive: true, signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }
  }
}
