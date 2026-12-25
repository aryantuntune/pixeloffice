/** A tab can still join when sessionStorage is blocked. A failed write or
 * removal shadows only the exact storage entry we observed, never its successor. */
export interface TabSession {
  read(): string | null;
  replace(expected: string | null, value: string | null): "saved" | "volatile" | "changed";
}

const key = "pixeloffice.token";

export function tabSession(storage: () => Storage = () => sessionStorage): TabSession {
  let current: string | null = null;
  let shadow: { original: string | null } | undefined;
  const read = () => {
    try {
      const stored = storage().getItem(key) || null;
      if (!shadow || stored !== shadow.original) {
        current = stored;
        shadow = undefined;
      }
    } catch { /* Access may be disabled by the browser. */ }
    return current;
  };
  return {
    read,
    replace(expected, value) {
      if (read() !== expected) return "changed";
      const original = shadow ? shadow.original : expected;
      try {
        const tab = storage();
        if ((tab.getItem(key) || null) !== original) return "changed";
        if (value === null) tab.removeItem(key);
        else tab.setItem(key, value);
        shadow = undefined;
      } catch {
        shadow = { original };
      }
      current = value;
      return shadow ? "volatile" : "saved";
    },
  };
}

export type LoginReturn = { token: string } | { error: string } | undefined;

/** Consume once. Provider diagnostics are untrusted and never rendered. */
export function loginReturn(hash: string, strip: () => void): LoginReturn {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  if (!params.has("token") && !params.has("error")) return;
  strip();
  const tokens = params.getAll("token");
  if (!params.has("error") && tokens.length === 1 && /^[!-~]{1,8192}$/.test(tokens[0])) {
    return { token: tokens[0] };
  }
  if (params.get("error") === "domain_not_allowed") {
    return { error: "This account cannot enter this office. Check with your administrator." };
  }
  return { error: "Sign-in did not finish. Choose a sign-in method to try again." };
}
