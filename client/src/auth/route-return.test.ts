// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeEntryReturn, currentEntryReturn } from "./route-return";
import { studioSignInUrl } from "./studio-return";
import { tabSession } from "./tab-session";

afterEach(() => {
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});

describe("callback handoff before the route loads", () => {
  it("removes only the callback fragment before fetching route dependencies", () => {
    history.replaceState(null, "", "/studio/?office=demo#error=diagnostic");
    const entry = currentEntryReturn("studio");
    expect(location.pathname + location.search + location.hash).toBe("/studio/?office=demo");
    expect(entry.takeLogin()).toHaveProperty("error");
  });

  it("cleans a sign-in return immediately and passes it to the owner only once", () => {
    const strip = vi.fn();
    const entry = consumeEntryReturn("app", "#token=sample", strip);
    expect(strip).toHaveBeenCalledOnce();
    expect(entry.session.read()).toBeNull();
    expect(entry.takeLogin()).toEqual({ token: "sample" });
    expect(entry.takeLogin()).toBeUndefined();
  });

  it("consumes errors without forwarding provider detail, even on a failed import", () => {
    const strip = vi.fn();
    const entry = consumeEntryReturn("app", "#error=provider-detail&token=sample", strip);
    expect(strip).toHaveBeenCalledOnce();
    const reply = entry.takeLogin();
    expect(reply).toHaveProperty("error");
    expect(JSON.stringify(reply)).not.toMatch(/provider-detail|sample/);
  });

  it("keeps a calendar-only return out of sign-in and preserves the current account", () => {
    const session = tabSession();
    session.replace(null, "prior");
    const strip = vi.fn();
    const entry = consumeEntryReturn("app", "#calendar=connected", strip, session);
    expect(strip).toHaveBeenCalledOnce();
    expect(entry.takeCalendarConnected()).toBe(true);
    expect(entry.takeCalendarConnected()).toBe(false);
    expect(entry.takeLogin()).toBeUndefined();
    expect(entry.session.read()).toBe("prior");
    consumeEntryReturn("app", "#section", strip, session);
    expect(strip).toHaveBeenCalledOnce();
  });

  it("strips a failed Calendar callback without changing accounts or announcing success", () => {
    const session = tabSession();
    session.replace(null, "prior");
    const strip = vi.fn();
    const entry = consumeEntryReturn("app", "#calendar=error", strip, session);
    expect(strip).toHaveBeenCalledOnce();
    expect(entry.takeLogin()).toBeUndefined();
    expect(entry.takeCalendarConnected()).toBe(false);
    expect(session.read()).toBe("prior");
  });

  it("never credits a later account with a prior Calendar return", () => {
    const session = tabSession();
    session.replace(null, "prior");
    const entry = consumeEntryReturn("app", "#calendar=connected", vi.fn(), session);
    session.replace("prior", "new");
    expect(entry.takeCalendarConnected()).toBe(false);
    expect(session.read()).toBe("new");
  });

  it.each(["#calendar=error&token=sample", "#calendar=connected&error=detail", "#calendar=connected&calendar=error"])(
    "discards ambiguous callbacks (%s)", hash => {
      const strip = vi.fn();
      const entry = consumeEntryReturn("app", hash, strip);
      expect(strip).toHaveBeenCalledOnce();
      expect(entry.takeLogin()).toHaveProperty("error");
      expect(entry.takeCalendarConnected()).toBe(false);
      expect(entry.session.read()).toBeNull();
    },
  );

  it.each(["app", "studio"] as const)("preserves a newer %s account during import", destination => {
    const strip = vi.fn();
    const session = tabSession();
    const params = new URL(studioSignInUrl("https://office.invalid", sessionStorage)).searchParams;
    const hash = "#token=sample" + (destination === "studio" ? "&" + params : "");
    const entry = consumeEntryReturn(destination, hash, strip, session);
    expect(strip).toHaveBeenCalledOnce();
    session.replace(null, "new-account");
    expect(entry.takeLogin()).toEqual({ error: expect.stringContaining("account in this tab changed") });
    expect(entry.session.read()).toBe("new-account");
  });

  it("preserves Studio's matched one-use return and rejects an unmatched attempt", () => {
    const params = new URL(studioSignInUrl("https://office.invalid", sessionStorage)).searchParams;
    const strip = vi.fn();
    const hash = "#token=sample&" + params;
    const entry = consumeEntryReturn("studio", hash, strip);
    expect(strip).toHaveBeenCalledOnce();
    expect(entry.takeLogin()).toEqual({ token: "sample" });
    expect(consumeEntryReturn("studio", hash, strip).takeLogin()).toHaveProperty("error");
    expect(strip).toHaveBeenCalledTimes(2);
  });
});
