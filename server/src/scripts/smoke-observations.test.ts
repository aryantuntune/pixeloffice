import { afterEach, describe, expect, it, vi } from "vitest";
import { assertOfficeOnly, connectCalendarAfterWelcome, createdAndObserved, StepTimeout } from "./smoke-observations";
import { runSmoke } from "./smoke-runner";

afterEach(() => vi.useRealTimers());
const response = (status: number, value: unknown) => Response.json(value, { status });

describe("offline Calendar smoke readiness", () => {
  const welcome = { self: { sessionId: "joined" }, integrations: { googleCalendar: true } };

  it("waits for the matching welcome before connecting and checking status once", async () => {
    vi.useFakeTimers();
    const welcomes: unknown[] = [];
    const connect = vi.fn(async () => {});
    const status = vi.fn(async () => response(200, { connected: true }));
    const pending = connectCalendarAfterWelcome("joined", welcomes, connect, status);
    await vi.advanceTimersByTimeAsync(450);
    expect(connect).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    welcomes.push(welcome);
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    expect(connect).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledOnce();
    expect(connect.mock.invocationCallOrder[0]).toBeLessThan(status.mock.invocationCallOrder[0]);
  });

  it("times out without starting Calendar if the room never sends WELCOME", async () => {
    vi.useFakeTimers();
    const connect = vi.fn();
    const status = vi.fn();
    const failed = expect(connectCalendarAfterWelcome("joined", [], connect, status)).rejects.toThrow("Calendar WELCOME");
    await vi.advanceTimersByTimeAsync(7100);
    await failed;
    expect(connect).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it.each([
    { self: { sessionId: "other" }, integrations: welcome.integrations },
    { self: welcome.self, integrations: { googleCalendar: false } },
    { self: welcome.self },
    {},
  ])("rejects a mismatched or incomplete welcome before any request", async message => {
    const connect = vi.fn();
    const status = vi.fn();
    await expect(connectCalendarAfterWelcome("joined", [message], connect, status)).rejects.toThrow("WELCOME");
    expect(connect).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it.each([
    () => response(400, { error: "private fixture" }),
    () => response(200, { connected: false }),
    () => new Response("private fixture"),
  ])("stops at unconfirmed status with a fixed diagnostic and no second connect", async reply => {
    const connect = vi.fn(async () => {});
    const status = vi.fn(async () => reply());
    await expect(connectCalendarAfterWelcome("joined", [welcome], connect, status))
      .rejects.toThrow("Calendar status did not confirm connection");
    expect(connect).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledOnce();
  });
});

describe("office-only protocol smoke preflight", () => {
  it("accepts only the actual absent Calendar route response", async () => {
    await expect(assertOfficeOnly(response(404, { error: "Not found" }))).resolves.toBeUndefined();
    for (const status of [200, 400, 401, 403, 429, 503]) {
      await expect(assertOfficeOnly(response(status, { error: "Not found" }))).rejects.toThrow("office-only");
    }
    await expect(assertOfficeOnly(response(404, { error: "Unknown or missing session" }))).rejects.toThrow("office-only");
    await expect(assertOfficeOnly(new Response("<html>", { status: 404 }))).rejects.toThrow();
  });
});

describe.each(["event", "meeting"] as const)("%s authoritative creation receipt", resource => {
  const notice = (id: unknown, title = "Smoke Standup") => ({ [resource]: { id, title } });
  const receipt = (id: unknown) => ({
    ...notice(id), ...(resource === "meeting" && { source: "mock" }),
  });

  it.each([400, 403, 404, 429, 500, 503, 200, 202])("rejects HTTP %s even with same-title and matching newly buffered messages", async status => {
    const messages: unknown[] = [notice("stale")];
    const write = vi.fn(async () => {
      messages.push(notice("same-title"), notice("expected"));
      return response(status, receipt("expected"));
    });
    await expect(createdAndObserved(resource, write, messages)).rejects.toThrow("201");
    expect(write).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, 0, {}, [], "", " \t\n "])("rejects a missing or malformed resource id (%s)", async id => {
    const messages: unknown[] = [];
    await expect(createdAndObserved(resource, async () => {
      messages.push(notice("wrong"), notice(id));
      return response(201, receipt(id));
    }, messages)).rejects.toThrow("receipt");
  });

  it("rejects a malformed JSON body before waiting for the protocol notice", async () => {
    await expect(createdAndObserved(resource, async () => new Response("not json", { status: 201 }),
      [notice("same")])).rejects.toThrow();
  });

  it("accepts exact resource notification before the HTTP response, not earlier or same-title mismatches", async () => {
    const messages: unknown[] = [notice("previous")];
    const request = vi.fn(async () => {
      messages.push(notice("wrong"), notice({}), null, notice("exact-opaque-id"));
      await Promise.resolve();
      return response(201, receipt("exact-opaque-id"));
    });
    await expect(createdAndObserved(resource, request, messages)).resolves.toBe("exact-opaque-id");
    expect(request).toHaveBeenCalledOnce();
  });

  it("accepts the exact ID arriving after the receipt without normalizing it", async () => {
    vi.useFakeTimers();
    const messages: unknown[] = [];
    const waiting = createdAndObserved(resource, async () => {
      setTimeout(() => messages.push(notice("Opaque")), 100);
      setTimeout(() => messages.push(notice(" opaque ")), 200);
      return response(201, receipt(" opaque "));
    }, messages);
    let completed = false;
    void waiting.then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(150);
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await expect(waiting).resolves.toBe(" opaque ");
  });

  it("times out when only an old exact ID or newly observed wrong/same-title IDs exist", async () => {
    vi.useFakeTimers();
    const messages: unknown[] = [notice("expected")];
    const waiting = createdAndObserved(resource, async () => {
      messages.push(notice("different"), notice(null), {});
      return response(201, receipt("expected"));
    }, messages);
    const rejected = expect(waiting).rejects.toBeInstanceOf(StepTimeout);
    await vi.advanceTimersByTimeAsync(7100);
    await rejected;
  });

  it("fails the actual bounded runner on rejected creation and cannot be counted as a pass", async () => {
    const log = vi.fn();
    const failures = await runSmoke(async ({ pass, fail }) => {
      const messages: unknown[] = [];
      try {
        await createdAndObserved(resource, async () => {
          messages.push(notice("created"));
          return response(503, receipt("created"));
        }, messages);
        pass("creation");
      } catch { fail("creation"); }
    }, { totalMs: 1000, cleanupMs: 100 }, log);
    expect(failures).toBe(1);
    expect(log.mock.calls).toEqual([["FAIL  creation"]]);
  });
});

it("never conflates an external meeting receipt with the local office's event", async () => {
  for (const source of ["google", undefined]) {
    const messages: unknown[] = [];
    const meeting = { id: "google-provider-id", title: "Smoke Standup" };
    await expect(createdAndObserved("meeting", async () => {
      messages.push({ meeting });
      return response(201, { meeting, source });
    }, messages)).rejects.toThrow("office creation receipt");
  }
});
