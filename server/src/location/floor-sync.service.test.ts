import { describe, expect, it, vi } from "vitest";
import type { FloorSyncCodePayload } from "@pixeloffice/shared";
import { SessionFloorSync, type FloorSyncTarget } from "./floor-sync.service";
import { DefaultSsidFloorResolver } from "./ssid-floor";

function fixture(network = true, mapping = "studio=one,kitchen=two") {
  let now = 10;
  let live = true;
  const floors = new Set(["one", "two"]);
  const service = new SessionFloorSync(network, new DefaultSsidFloorResolver(mapping), () => now);
  const notify = vi.fn<(payload: FloorSyncCodePayload) => void>();
  const apply = vi.fn<FloorSyncTarget["apply"]>();
  const target = { apply, notify, userId: "fixture", anonymousDev: true, live: () => live, hasFloor: (id: string) => floors.has(id) };
  const consent = service.open(target, 1);
  const last = () => notify.mock.calls.at(-1)![0];
  const request = () => { consent.request("network"); return last().networkTicket!; };
  const pair = () => { consent.request("pair"); return last().code; };
  const advance = (ms: number) => { now += ms; };
  return {
    apply, notify, floors, service, target, consent, last, request, pair, advance,
    disconnect: () => { live = false; },
  };
}

describe("one live consent per connection", () => {
  it("mints a one-use browser ticket and never treats a ticket as a pairing code", () => {
    const f = fixture();
    const ticket = f.request();
    expect(f.last()).toMatchObject({ code: "", status: "checking", consentId: 1, expiresInMs: 30_000 });
    expect(ticket).toMatch(/^[\w-]{43}$/);
    expect(f.service.exchange(ticket)).toBeNull();
    expect(f.service.report(ticket, 1, "studio")).toBe(false);
    expect(f.service.claim(ticket, "other")).toBeNull();
    const finish = f.service.claim(ticket, "fixture")!;
    expect(f.service.claim(ticket)).toBeNull();
    expect(finish({ place: "OFFICE" })).toBe(true);
    expect(finish({ place: "REMOTE" })).toBe(false);
    expect(f.apply.mock.calls).toEqual([[{ place: "OFFICE" }]]);
  });

  it.each(["disable", "disconnect", "retry", "pair", "expiry"] as const)(
    "rejects a delayed browser completion after %s", mode => {
      const f = fixture();
      const finish = f.service.claim(f.request())!;
      if (mode === "disable") f.consent.revoke();
      if (mode === "disconnect") f.disconnect();
      if (mode === "retry") f.request();
      if (mode === "pair") {
        const token = f.service.exchange(f.pair())!;
        f.service.report(token, 1, "home");
        f.apply.mockClear();
      }
      if (mode === "expiry") f.advance(30_000);
      expect(finish({ place: "OFFICE", floorId: "two" })).toBe(false);
      expect(f.apply).not.toHaveBeenCalled();
    },
  );

  it("bounds code lifetime, rotates credentials and resets ordering only for a new pairing", () => {
    const f = fixture();
    const discarded = f.pair();
    expect(discarded).toMatch(/^[A-Z2-9]{10}$/);
    expect(f.last()).toMatchObject({ expiresInMs: 120_000, paired: false });
    const code = f.pair();
    expect(f.service.exchange(discarded)).toBeNull();
    const token = f.service.exchange(code.toLowerCase())!;
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(f.service.exchange(code)).toBeNull();
    expect(f.service.report(code, 1, "studio")).toBe(false);
    expect(f.last()).toMatchObject({ status: "paired", paired: true, code: "" });
    for (const invalid of [-1, 0, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(f.service.report(token, invalid, "studio")).toBe(false);
    }
    expect(f.service.report(token, 9, "other")).toBe(true);
    expect(f.service.report(token, 8, "studio")).toBe(true);
    expect(f.service.report(token, 9, "studio")).toBe(true);
    expect(f.apply.mock.calls).toEqual([[{ place: "REMOTE" }]]);
    const renewed = f.pair();
    expect(f.service.report(token, 10, "studio")).toBe(false);
    const next = f.service.exchange(renewed)!;
    expect(next).not.toBe(token);
    expect(f.service.report(next, 1, "studio")).toBe(true);
    expect(f.apply).toHaveBeenLastCalledWith({ place: "OFFICE", floorId: "one" });
    f.consent.revoke();
    f.consent.revoke();
    expect(f.service.report(next, 2, "kitchen")).toBe(false);
  });

  it("requires an active floor and a real observation, and remembers physical state independently", () => {
    const f = fixture();
    const token = f.service.exchange(f.pair())!;
    f.service.report(token, 1, "studio");
    f.notify.mockClear();
    f.service.report(token, 2, "studio");
    expect(f.notify).not.toHaveBeenCalled();
    f.service.report(token, 3, null);
    expect(f.last().status).toBe("unavailable");
    f.service.report(token, 4, "studio");
    expect(f.last().status).toBe("detected");
    f.floors.delete("two");
    f.service.report(token, 5, "kitchen");
    expect(f.last().status).toBe("unavailable");
    expect(f.apply).toHaveBeenCalledTimes(1);
    f.floors.add("two");
    f.service.report(token, 6, "kitchen");
    f.service.report(token, 7, "elsewhere");
    f.service.report(token, 8, "kitchen");
    expect(f.apply.mock.calls).toEqual([
      [{ place: "OFFICE", floorId: "one" }],
      [{ place: "OFFICE", floorId: "two" }],
      [{ place: "REMOTE" }],
      [{ place: "OFFICE", floorId: "two" }],
    ]);
  });

  it("consumes a blocked landing once and requires a fresh choice after another block", () => {
    const f = fixture();
    const token = f.service.exchange(f.pair())!;
    f.apply.mockReturnValueOnce("blocked").mockReturnValueOnce("blocked");
    f.service.report(token, 1, "studio");
    const first = f.last().retryLanding!;
    expect(f.last()).toMatchObject({ status: "detected", paired: true, retryLanding: first });
    expect(first).toBeGreaterThan(0);
    f.service.report(token, 2, "studio");
    expect(f.apply).toHaveBeenCalledTimes(1);
    f.consent.retryLanding(first);
    const next = f.last().retryLanding!;
    expect(next).not.toBe(first);
    f.consent.retryLanding(first);
    f.service.report(token, 3, "studio");
    expect(f.apply).toHaveBeenCalledTimes(2);
    f.consent.retryLanding(next);
    expect(f.apply).toHaveBeenCalledTimes(3);
    expect(f.apply).toHaveBeenLastCalledWith({ place: "OFFICE", floorId: "one" }, true);
    expect(f.last()).not.toHaveProperty("retryLanding");
    f.consent.retryLanding(next);
    expect(f.apply).toHaveBeenCalledTimes(3);
  });

  it.each(["unknown", "missing", "replacement", "expiry", "revoke", "disconnect"] as const)(
    "retires the landing after %s without reviving it on a repeat",
    mode => {
      const f = fixture();
      const token = f.service.exchange(f.pair())!;
      f.apply.mockReturnValueOnce("blocked");
      f.service.report(token, 1, "studio");
      const attempt = f.last().retryLanding!;
      if (mode === "unknown") f.service.report(token, 2, null);
      if (mode === "missing") f.floors.delete("one");
      if (mode === "replacement") f.service.report(f.service.exchange(f.pair())!, 1, "studio");
      if (mode === "expiry") f.advance(86_400_000);
      if (mode === "revoke") f.consent.revoke();
      if (mode === "disconnect") f.disconnect();
      f.consent.retryLanding(attempt);
      f.floors.add("one");
      f.service.report(token, 3, "studio");
      expect(f.apply).toHaveBeenCalledTimes(1);
      expect(f.consent.pendingLanding).toBeUndefined();
      if (mode !== "revoke" && mode !== "disconnect") expect(f.last()).not.toHaveProperty("retryLanding");
    },
  );

  it("binds a new blocked choice to the current observation and clears it on Remote", () => {
    const f = fixture();
    const token = f.service.exchange(f.pair())!;
    f.apply.mockReturnValueOnce("blocked").mockReturnValueOnce("blocked");
    f.service.report(token, 1, "studio");
    const old = f.last().retryLanding!;
    f.service.report(token, 2, "kitchen");
    const current = f.last().retryLanding!;
    expect(current).not.toBe(old);
    f.consent.retryLanding(old);
    expect(f.apply).toHaveBeenCalledTimes(2);
    f.service.report(token, 3, "elsewhere");
    expect(f.last().status).toBe("detected");
    expect(f.last()).not.toHaveProperty("retryLanding");
    f.consent.retryLanding(current);
    expect(f.apply).toHaveBeenCalledTimes(3);
    expect(f.apply).toHaveBeenLastCalledWith({ place: "REMOTE" });
  });

  it("retains physical deduplication when a walk supersedes a pending network check", () => {
    const f = fixture();
    const reading = { place: "OFFICE", floorId: "one" } as const;
    f.apply.mockReturnValueOnce("blocked");
    f.service.claim(f.request())!(reading);
    const attempt = f.last().retryLanding!;
    const finish = f.service.claim(f.request())!;
    f.consent.abandonLanding();
    expect(f.last().status).toBe("checking");
    finish(reading);
    f.consent.retryLanding(attempt);
    expect(f.apply).toHaveBeenCalledTimes(1);
    expect(f.last()).toMatchObject({ status: "detected", paired: false });
    expect(f.last()).not.toHaveProperty("retryLanding");
  });

  it("handles exact expiry inside a request and during periodic cleanup", () => {
    const f = fixture();
    const code = f.pair();
    f.advance(120_000);
    expect(f.service.exchange(code)).toBeNull();
    expect(f.last().status).toBe("expired");
    const token = f.service.exchange(f.pair())!;
    f.advance(86_400_000);
    f.service.prune();
    expect(f.last()).toMatchObject({ status: "expired", paired: false });
    expect(f.service.report(token, 1, "studio")).toBe(false);
    const pending = f.request();
    f.advance(30_000);
    f.service.prune();
    expect(f.last().status).toBe("unavailable");
    expect(f.service.claim(pending)).toBeNull();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("does not assume any local network when neither adapter is configured", () => {
    const f = fixture(false, "");
    expect(f.request()).toBeUndefined();
    expect(f.pair()).toBe("");
    expect(f.last()).toMatchObject({ status: "unavailable", canCheck: false, canPair: false });
    expect(f.apply).not.toHaveBeenCalled();
  });
});
