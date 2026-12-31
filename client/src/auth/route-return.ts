import type { AppRoute } from "../public-routes";
import { studioLoginReturn } from "./studio-return";
import { loginReturn, tabSession, type LoginReturn, type TabSession } from "./tab-session";

export interface EntryReturn {
  session: TabSession;
  takeLogin(): LoginReturn;
  takeCalendarConnected(): boolean;
}

/** Direct entry points consume their own callback. The route dispatcher can
 * pass this same handoff through a slow module load without consuming twice. */
export function currentEntryReturn(destination: AppRoute): EntryReturn {
  return consumeEntryReturn(destination, location.hash,
    () => history.replaceState(null, "", location.pathname + location.search));
}

/** Remove provider material synchronously, before a route import can stall.
 * A late module must never replace a different sign-in in the same tab. */
export function consumeEntryReturn(
  destination: AppRoute, hash: string, strip: () => void, session = tabSession(),
): EntryReturn {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  let calendarOwner: string | null = null;
  let login: LoginReturn;
  if (destination === "studio") {
    login = studioLoginReturn(hash, strip, session);
  } else if (params.has("calendar")) {
    strip();
    if (params.has("token") || params.has("error") || params.getAll("calendar").length !== 1) {
      login = { error: "Sign-in did not finish. Choose a sign-in method to try again." };
    } else if (params.get("calendar") === "connected") {
      calendarOwner = session.read();
    }
  } else {
    login = loginReturn(hash, strip);
  }

  let owner = login && "token" in login ? session.read() : null;
  return {
    session,
    takeLogin() {
      const result = login;
      login = undefined;
      const expected = owner;
      owner = null;
      if (result && "token" in result && session.read() !== expected) {
        return { error: "The account in this tab changed. Check the current sign-in before continuing." };
      }
      return result;
    },
    takeCalendarConnected() {
      const expected = calendarOwner;
      calendarOwner = null;
      return expected !== null && session.read() === expected;
    },
  };
}
