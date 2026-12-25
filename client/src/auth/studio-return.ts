import { loginReturn, type LoginReturn, type TabSession } from "./tab-session";

const attemptKey = "pixeloffice.studio.attempt";
const valid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function studioSignInUrl(url: string, storage: Storage, random: Crypto = crypto): string {
  const nonce = Array.from(random.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
  // A failed storage write cannot safely bind the returning redirect.
  storage.setItem(attemptKey, nonce);
  if (storage.getItem(attemptKey) !== nonce) throw new Error("Sign-in attempt unavailable");
  return url + "?" + new URLSearchParams({ destination: "studio", studioAttempt: nonce });
}

export function studioLoginReturn(hash: string, strip: () => void, session: Pick<TabSession, "read">, storage: () => Storage = () => sessionStorage): LoginReturn {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const isReturn = params.has("token") || params.has("error") || params.has("studioAttempt");
  const failed = () => {
    strip();
    return { error: "This Map Studio sign-in is no longer current. Please try again." };
  };
  try {
    const tab = storage();
    if (!isReturn) {
      // A fresh direct visit explicitly abandons any previous attempt.
      tab.removeItem(attemptKey);
      return undefined;
    }
    const expected = tab.getItem(attemptKey);
    const received = params.getAll("studioAttempt");
    if (!valid(expected) || received.length !== 1 || received[0] !== expected) return failed();
    // Only this matched attempt can be consumed; an older returned fragment
    // must not cancel another, newer pending redirect in the same tab.
    tab.removeItem(attemptKey);
    if (tab.getItem(attemptKey) !== null || session.read() !== null) return failed();
  } catch {
    return isReturn ? failed() : undefined;
  }
  const result = loginReturn(hash, strip);
  if (!result) strip();
  return result ?? { error: "Sign-in did not finish. Please try again." };
}
