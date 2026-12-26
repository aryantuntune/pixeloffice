import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleTokenStore } from "../../auth/google-token.store";
import type { FetchLike } from "../../auth/oauth-provider";
import { GoogleCalendarAdapter } from "./google-calendar.adapter";

const NOW = 1_700_000_000_000;
const INTERVAL = 1_000;
const USER = "fixture-user";
const OTHER = "fixture-other";
const CACHED = "fixture-cached";
const event = {
  id: "fixture-meeting", summary: "Synthetic meeting",
  start: { dateTime: new Date(NOW - 1_000).toISOString() },
  end: { dateTime: new Date(NOW + 10_000).toISOString() },
};
// One cold sweep reads the grant at entry, after minting the token, before
// the first page and at the final commit. No other user may be touched.
function coldGrantReads(id: string, committed = true) {
  return committed ? [[id], [id], [id], [id]] : [[id], [id], [id]];
}
function response(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("scheduled Google Calendar round ownership", () => {
  const adapters: GoogleCalendarAdapter[] = [];
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const adapter of adapters.splice(0)) adapter.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const flush = () => advance(0);

  function fixture(warn: (message: string) => void = vi.fn()) {
    const census = vi.fn<GoogleTokenStore["connectedUserIds"]>().mockReturnValue([]);
    const get = vi.fn<GoogleTokenStore["get"]>().mockReturnValue({ refreshToken: "fixture-only" });
    const remove = vi.fn<GoogleTokenStore["delete"]>();
    const tokens: GoogleTokenStore = { save: vi.fn(), get, delete: remove, connectedUserIds: census };
    const fetch = vi.fn<FetchLike>().mockImplementation(async url => url.startsWith("https://fixture-token.invalid/")
      ? response({ access_token: "fixture-access", expires_in: 3600 })
      : response({ items: [event] }));
    const calendar = new GoogleCalendarAdapter({
      clientId: "fixture-id", clientSecret: "fixture-not-real",
      tokenBase: "https://fixture-token.invalid", apiBase: "https://fixture-calendar.invalid",
      pollIntervalMs: INTERVAL, now: () => NOW, warn,
    }, tokens, fetch);
    adapters.push(calendar);
    return { calendar, census, get, remove, fetch, warn };
  }

  it("reserves before immediate dispatch, drops many missed ticks, and never catches up", async () => {
    const f = fixture();
    const census = deferred<string[]>();
    f.census.mockReturnValueOnce(census.promise);
    const intervals = vi.spyOn(globalThis, "setInterval");
    f.calendar.start();
    f.calendar.start();
    expect(f.census).toHaveBeenCalledOnce();
    expect(intervals).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(2); // interval and the bounded census deadline
    const timer = intervals.mock.results[0].value;
    expect(timer.hasRef()).toBe(false);
    await advance(4 * INTERVAL); // before the five-second census cutoff
    expect(f.census).toHaveBeenCalledOnce();
    expect(f.get).not.toHaveBeenCalled();
    census.resolve([USER]);
    await flush();
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER));
    expect(f.calendar.getCurrentMeeting(USER, NOW)?.id).toBe(event.id);
    expect(f.census).toHaveBeenCalledOnce();
    await advance(INTERVAL - 1);
    expect(f.census).toHaveBeenCalledOnce();
    await advance(1);
    expect(f.census).toHaveBeenCalledTimes(2);
    f.calendar.stop();
    f.calendar.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expires the census result without releasing a silent store or relaunching through restart", async () => {
    const f = fixture();
    const held = deferred<string[]>();
    f.census.mockReturnValueOnce(held.promise).mockReturnValueOnce([USER]);
    f.calendar.start();
    await advance(8 * INTERVAL);
    expect(f.census).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.calendar.calendarFreshness(USER, NOW)).toBe("unknown");
    f.calendar.stop();
    f.calendar.start();
    await advance(3 * INTERVAL);
    expect(f.census).toHaveBeenCalledOnce();
    held.resolve([OTHER]);
    await flush();
    expect(f.get).not.toHaveBeenCalled();
    expect(f.calendar.calendarFreshness(USER, NOW)).toBe("unknown");
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(2);
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER));
    expect(f.calendar.calendarFreshness(USER, NOW)).toBe("fresh");
  });

  it.each(["grant", "body"] as const)("holds the scheduled reservation through a timed-out %s operation", async kind => {
    const f = fixture();
    const held = deferred<void>();
    f.census.mockReturnValueOnce([USER, OTHER]);
    if (kind === "grant") {
      f.get.mockReturnValueOnce(held.promise.then(() => ({ refreshToken: "fixture-only" })));
    } else {
      f.fetch.mockResolvedValueOnce(response({ access_token: "fixture-access", expires_in: 3600 }))
        .mockResolvedValueOnce({ ...response({}), json: () => held.promise.then(() => ({ items: [event] })) });
    }
    f.calendar.start();
    await advance(18 * INTERVAL);
    expect(f.census).toHaveBeenCalledOnce();
    expect(f.get.mock.calls).toEqual(kind === "grant" ? [[USER]] : coldGrantReads(USER, false));
    expect(f.calendar.calendarFreshness(USER, NOW)).toBe("unknown");
    expect(f.warn).toHaveBeenCalledOnce();
    f.calendar.stop();
    f.calendar.start();
    await advance(2 * INTERVAL);
    expect(f.census).toHaveBeenCalledOnce();
    held.resolve();
    await flush();
    expect(f.get).not.toHaveBeenCalledWith(OTHER);
    expect(f.calendar.getCurrentMeeting(USER, NOW)).toBeNull();
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(2);
  });

  it("does not let an older scheduled census erase an independently completed manual refresh", async () => {
    const f = fixture();
    const held = deferred<string[]>();
    f.census.mockReturnValueOnce(held.promise).mockReturnValueOnce([USER]);
    f.calendar.start();
    await f.calendar.refreshAll();
    expect(f.calendar.getCurrentMeeting(USER, NOW)?.id).toBe(event.id);
    held.resolve([OTHER]);
    await flush();
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER));
    expect(f.calendar.getCurrentMeeting(USER, NOW)?.id).toBe(event.id);
    expect(f.calendar.calendarFreshness(OTHER, NOW)).toBe("unconnected");
  });

  it("keeps the exact old reservation across a synchronous reentrant stop/restart before census returns", async () => {
    const f = fixture();
    const held = deferred<string[]>();
    f.census.mockImplementationOnce(() => {
      f.calendar.stop();
      f.calendar.start();
      return held.promise;
    }).mockReturnValueOnce([USER]);
    f.calendar.start();
    expect(f.census).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    await advance(3 * INTERVAL);
    expect(f.census).toHaveBeenCalledOnce();
    held.resolve([OTHER]);
    await flush();
    expect(f.get).not.toHaveBeenCalled();
    expect(f.census).toHaveBeenCalledOnce();
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(2);
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER));
  });

  it("a stopped late census cannot prune cached meetings or launch users into the replacement schedule", async () => {
    const f = fixture();
    await f.calendar.refreshUser(CACHED);
    expect(f.calendar.getCurrentMeeting(CACHED, NOW)?.id).toBe(event.id);
    f.get.mockClear();
    f.fetch.mockClear();
    const held = deferred<string[]>();
    f.census.mockReturnValueOnce(held.promise);
    f.calendar.start();
    f.calendar.stop();
    f.calendar.start();
    // Stopping invalidates previous evidence. A new explicit refresh must
    // survive the retired scheduled census until the next current census.
    expect(f.calendar.calendarFreshness(CACHED, NOW)).toBe("unknown");
    await f.calendar.refreshUser(CACHED);
    expect(f.calendar.getCurrentMeeting(CACHED, NOW)?.id).toBe(event.id);
    f.get.mockClear();
    f.fetch.mockClear();
    await advance(4 * INTERVAL);
    expect(f.census).toHaveBeenCalledOnce();
    held.resolve([USER, OTHER]); // would also prune CACHED if wrongly applied
    await flush();
    expect(f.calendar.getCurrentMeeting(CACHED, NOW)?.id).toBe(event.id);
    expect(f.get).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(2);
    expect(f.calendar.getCurrentMeeting(CACHED, NOW)).toBeNull();
  });

  it("holds the first pending request through stop, discards its late response and never starts a later user", async () => {
    const f = fixture();
    const held = deferred<ReturnType<typeof response>>();
    f.census.mockReturnValueOnce([USER, OTHER]);
    f.fetch.mockImplementation(async url => url.startsWith("https://fixture-token.invalid/")
      ? response({ access_token: "fixture-access", expires_in: 3600 })
      : held.promise);
    f.calendar.start();
    await flush();
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER, false));
    expect(f.fetch).toHaveBeenCalledTimes(2);
    f.calendar.stop();
    f.calendar.start();
    await advance(3 * INTERVAL);
    expect(f.census).toHaveBeenCalledOnce();
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER, false));
    held.resolve(response({ items: [event] }));
    await flush();
    expect(f.calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER, false));
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(2);
  });

  it("ignores a stopped pending census rejection without warning and recovers on a later regular tick", async () => {
    const warn = vi.fn();
    const f = fixture(warn);
    const held = deferred<string[]>();
    f.census.mockReturnValueOnce(held.promise).mockReturnValueOnce([USER]);
    f.calendar.start();
    f.calendar.stop();
    f.calendar.start();
    held.reject(new Error("private-fixture-store"));
    await flush();
    expect(warn).not.toHaveBeenCalled();
    expect(f.census).toHaveBeenCalledOnce();
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(2);
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER));
  });

  it("recovers on regular ticks from throwing, rejecting, and noniterable censuses despite throwing, rejecting, or hung warning sinks", async () => {
    const warn = vi.fn<(message: string) => void>()
      .mockImplementationOnce(() => { throw new Error("private-warning"); })
      .mockImplementationOnce(async () => { throw new Error("private-async-warning"); })
      .mockImplementationOnce(() => new Promise<void>(() => {}));
    const f = fixture(warn);
    f.census.mockImplementationOnce(() => { throw new Error("private-store-throw"); })
      .mockImplementationOnce(async () => { throw new Error("private-store-rejection"); })
      .mockReturnValueOnce({} as string[])
      .mockReturnValueOnce([USER]);
    f.calendar.start();
    await flush();
    expect(f.census).toHaveBeenCalledOnce();
    await advance(INTERVAL);
    await advance(INTERVAL);
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(4);
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER));
    expect(warn.mock.calls).toEqual([
      ["[google-calendar] connected user lookup unavailable"],
      ["[google-calendar] connected user lookup unavailable"],
      ["[google-calendar] connected user lookup unavailable"],
    ]);
  });

  it("observes rejected diagnostic promises for an admitted scheduled provider failure and does not retry that round", async () => {
    const warn = vi.fn(async () => { throw Error("private-warning"); });
    const f = fixture(warn);
    f.census.mockReturnValue([USER]);
    f.fetch.mockRejectedValueOnce(new Error("private-provider"));
    f.calendar.start();
    await flush();
    expect(warn.mock.calls).toEqual([["[google-calendar] refresh unavailable"]]);
    expect(f.fetch).toHaveBeenCalledOnce();
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(2);
    expect(f.calendar.getCurrentMeeting(USER, NOW)?.id).toBe(event.id);
    expect(f.fetch).toHaveBeenCalledTimes(3);
  });

  it("retired admitted work can fail without a stale scheduled warning or subsequent user", async () => {
    const warn = vi.fn();
    const f = fixture(warn);
    const held = deferred<ReturnType<typeof response>>();
    f.census.mockReturnValueOnce([USER, OTHER]);
    f.fetch.mockImplementation(async url => url.startsWith("https://fixture-token.invalid/")
      ? response({ access_token: "fixture-access", expires_in: 3600 })
      : held.promise);
    f.calendar.start();
    await flush();
    expect(f.fetch).toHaveBeenCalledTimes(2);
    f.calendar.stop();
    held.reject(new Error("private-provider"));
    await flush();
    expect(warn).not.toHaveBeenCalled();
    expect(f.get.mock.calls).toEqual(coldGrantReads(USER, false));
  });

  it("manual full and per-user refreshes remain independent while a scheduled round is outstanding or stopped", async () => {
    const f = fixture();
    const held = deferred<string[]>();
    f.census.mockReturnValueOnce(held.promise).mockReturnValueOnce([USER]).mockReturnValueOnce([OTHER]);
    f.calendar.start();
    await f.calendar.refreshAll();
    await f.calendar.refreshUser(OTHER);
    expect(f.census).toHaveBeenCalledTimes(2);
    expect(f.get.mock.calls).toEqual([...coldGrantReads(USER), ...coldGrantReads(OTHER)]);
    expect(f.calendar.getCurrentMeeting(USER, NOW)?.id).toBe(event.id);
    expect(f.calendar.getCurrentMeeting(OTHER, NOW)?.id).toBe(event.id);
    f.calendar.stop();
    held.resolve([CACHED]);
    await flush();
    expect(f.get.mock.calls).toEqual([...coldGrantReads(USER), ...coldGrantReads(OTHER)]);
    await f.calendar.refreshAll();
    expect(f.census).toHaveBeenCalledTimes(3);
    expect(f.calendar.getCurrentMeeting(USER, NOW)).toBeNull();
    expect(f.calendar.getCurrentMeeting(OTHER, NOW)?.id).toBe(event.id);
  });

  it("a delayed callback belonging to a previous timer cannot schedule a round in the replacement generation", async () => {
    const f = fixture();
    const intervals = vi.spyOn(globalThis, "setInterval");
    f.calendar.start();
    await flush();
    const retiredTick = intervals.mock.calls[0][0] as () => void;
    f.calendar.stop();
    f.calendar.start();
    await flush();
    expect(f.census).toHaveBeenCalledTimes(2);
    retiredTick();
    await flush();
    expect(f.census).toHaveBeenCalledTimes(2);
    await advance(INTERVAL);
    expect(f.census).toHaveBeenCalledTimes(3);
  });
});
