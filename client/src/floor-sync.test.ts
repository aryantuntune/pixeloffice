import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FloorSyncController, networkCheck, type FloorSyncView } from "./floor-sync";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function login(owner?: string) {
  const send = vi.fn();
  let view!: Readonly<FloorSyncView>;
  const sync = new FloorSyncController({ send, render: value => { view = value; } });
  const check = vi.fn(async (_: string, _signal: AbortSignal) => true);
  sync.connected("first", owner, check);
  return { sync, view: () => view, send, check };
}

const checking = {
  status: "checking", code: "", canCheck: true, canPair: true, consentId: 1, networkTicket: "single-use",
} as const;
const code = { status: "code", code: "EXAMPLE123", expiresInMs: 120000, consentId: 1 } as const;

it.each(["owner", undefined])("restores one opt-in on the same login, identity %s", owner => {
  const { sync, send, check, view } = login(owner);
  expect(view()).toMatchObject({ enabled: false, online: true });
  expect(send).not.toHaveBeenCalled();
  sync.enable(true);
  sync.enable(true);
  sync.receive(checking);
  expect(check).toHaveBeenCalledTimes(1);
  expect(view()).not.toHaveProperty("networkTicket");
  sync.request("pair");
  expect(check.mock.calls[0][1].aborted).toBe(true);
  sync.receive(code);
  expect(view().code).toBe(code.code);
  sync.disconnected();
  expect(view()).toMatchObject({ code: "", online: false, enabled: true, paired: false });
  sync.receive(code);
  expect(view().code).toBe("");
  sync.connected("second", owner, check);
  sync.connected("second", owner, check);
  sync.receive(code);
  expect(view().code).toBe("");
  expect(send.mock.calls.map(([p]) => p)).toEqual([
    { enabled: true, consentId: 1 },
    { enabled: true, request: "pair", consentId: 1 },
    { enabled: true, consentId: 2 },
  ]);
});

it.each(["changed", "logout", "disable", "offline disable"])("starts off after %s", reason => {
  const { sync, view, check, send } = login("owner");
  sync.enable(true);
  sync.receive(checking);
  if (reason === "logout") sync.reset();
  if (reason === "disable") sync.enable(false);
  sync.disconnected();
  if (reason === "offline disable") sync.enable(false);
  sync.connected("second", reason === "changed" ? "different" : "owner", check);
  expect(check.mock.calls[0][1].aborted).toBe(true);
  expect(view()).toMatchObject({ enabled: false, code: "", paired: false });
  expect(send.mock.calls.filter(([p]) => p.enabled)).toHaveLength(1);
  expect(send.mock.calls.filter(([p]) => !p.enabled))
    .toHaveLength(reason === "logout" || reason === "disable" ? 1 : 0);
});

it("clears the revealed code at expiry and ignores the cancelled timer after pairing", () => {
  const { sync, view } = login();
  sync.enable(true);
  sync.receive(checking);
  sync.request("pair");
  sync.receive(code);
  vi.advanceTimersByTime(119999);
  expect(view().code).toBe(code.code);
  vi.advanceTimersByTime(1);
  expect(view()).toMatchObject({ code: "", status: "expired" });
  sync.request("pair");
  sync.receive(code);
  sync.receive({ status: "paired", paired: true, consentId: 1, code: "" });
  vi.advanceTimersByTime(120001);
  expect(view()).toMatchObject({ code: "", status: "paired", paired: true });
});

it("never applies an old failure to a new opt-in or a newer socket notification", async () => {
  const { sync, view, check } = login();
  let fail!: (error: Error) => void;
  check.mockImplementationOnce(() => new Promise<boolean>((_, reject) => { fail = reject; }));
  sync.enable(true);
  sync.receive(checking);
  sync.enable(false);
  sync.enable(true);
  sync.receive({ ...checking, consentId: 2 });
  sync.receive({ code: "", consentId: 2, status: "detected" });
  fail(new Error("private request"));
  await vi.advanceTimersByTimeAsync(30000);
  expect(view().status).toBe("detected");
  sync.receive({ code: "", consentId: 1, status: "denied" });
  expect(view().enabled).toBe(true);
});

it("offers a retry on transport failure and on timeout, and reverts to off on denial", async () => {
  const { sync, view, check, send } = login();
  check.mockResolvedValueOnce(false);
  sync.enable(true);
  sync.receive(checking);
  await vi.advanceTimersByTimeAsync(0);
  expect(view()).toMatchObject({ status: "unavailable", canCheck: true });
  sync.request("network");
  sync.request("network");
  expect(send).toHaveBeenCalledTimes(2);
  sync.receive(checking);
  await vi.advanceTimersByTimeAsync(30001);
  expect(view()).toMatchObject({ status: "unavailable", canCheck: true });
  expect(check.mock.calls[1][1].aborted).toBe(true);
  sync.receive({ code: "", consentId: 1, status: "denied" });
  sync.request("pair");
  expect(view()).toMatchObject({ status: "denied", enabled: false });
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([true, false])("sends one private landing action without a network check when paired is %s", paired => {
  const { sync, send, check, view } = login();
  sync.enable(true);
  const result = { code: "", status: "detected", paired, consentId: 1 } as const;
  sync.receive({ ...result, retryLanding: 4 });
  sync.request("landing");
  sync.request("landing");
  expect(send.mock.calls.map(([payload]) => payload)).toEqual([
    { enabled: true, consentId: 1 },
    { enabled: true, consentId: 1, retryLanding: 4 },
  ]);
  expect(view().status).toBe("waiting");
  sync.receive({ ...result, retryLanding: 5 });
  expect(view().retryLanding).toBe(5);
  sync.request("landing");
  sync.receive(result);
  sync.request("landing");
  expect(view().retryLanding).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(3);
  expect(check).not.toHaveBeenCalled();
});

it("drops the choice on timeout, lost detection, opt-out and a replacement session", () => {
  const { sync, send, check, view } = login("owner");
  const blocked = { code: "", consentId: 1, status: "detected", retryLanding: 1, paired: true } as const;
  sync.enable(true);
  sync.receive(blocked);
  sync.request("landing");
  vi.advanceTimersByTime(10000);
  expect(view().retryLanding).toBeUndefined();
  sync.receive(blocked);
  sync.receive({ ...blocked, status: "unavailable" });
  sync.request("landing");
  expect(view().retryLanding).toBeUndefined();
  sync.receive(blocked);
  sync.enable(false);
  sync.enable(true);
  sync.receive(blocked);
  expect(view().retryLanding).toBeUndefined();
  sync.receive({ ...blocked, consentId: 2 });
  sync.disconnected();
  sync.connected("second", "owner", check);
  sync.receive({ ...blocked, consentId: 2 });
  sync.request("landing");
  expect(view().retryLanding).toBeUndefined();
  expect(send.mock.calls.filter(([payload]) => payload.retryLanding)).toHaveLength(1);
  expect(check).not.toHaveBeenCalled();
});

it("submits only the ticket in the request body with the current login's credential and no redirects", async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", fetch);
  const { signal } = new AbortController();
  expect(await networkCheck("https://office.invalid", "credential")("example", signal)).toBe(true);
  expect(fetch).toHaveBeenCalledWith("https://office.invalid/api/location/network", {
    method: "POST", cache: "no-store", redirect: "error", signal,
    headers: { Authorization: "Bearer credential", "Content-Type": "application/json" },
    body: JSON.stringify({ ticket: "example" }),
  });
});
