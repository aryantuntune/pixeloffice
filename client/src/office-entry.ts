import { loadEntry } from "./entry-load";
import { OfficeLaunch } from "./auth/office-launch";
import type { EntryReturn } from "./auth/route-return";
import { createLogin } from "./ui/login";

/** The office route can show sign-in without a game, connection or HUD. */
export function bootSignIn(entry: EntryReturn, unavailable: () => void): void {
  document.body.classList.remove("public-route");
  document.body.classList.add("office-route");

  const launch = new OfficeLaunch({
    readSession: () => entry.session.read(),
    async load() {
      const { bootOffice } = await loadEntry(import("./main"));
      return () => bootOffice(login, entry.takeCalendarConnected());
    },
    interrupted: token => login.recover("interrupted", token),
    unavailable() {
      login.hide();
      unavailable();
    },
  });
  const login = createLogin({
    parent: document.getElementById("login-root")!,
    session: entry.session,
    onSubmit: profile => void launch.submit(profile),
  }, entry.takeLogin());

  window.addEventListener("pagehide", () => launch.suspend());
  window.addEventListener("pageshow", event => {
    if (event.persisted) launch.restore();
  });
}
