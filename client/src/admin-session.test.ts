import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminPanel } from "./admin-session";

const session = { base: "https://office.invalid", token: "original", isCurrent: () => true };
function delayed() {
  let finish!: (response: Response) => void;
  const promise = new Promise<Response>(r => { finish = r; });
  const send = vi.fn<typeof fetch>(() => promise);
  return { send, finish };
}

describe("independent admin deadlines", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["headers", "body"])("settles a stuck %s even when abort is ignored and fences late success", async stall => {
    const { send, finish } = delayed();
    const panel = new AdminPanel(session, send);
    const write = panel.write("/api/events", { title: "Coffee" });
    const valid = { event: { id: "created", type: "COFFEE_BREAK", title: "Coffee", areaName: "Coffee Area",
      startTime: 0, endTime: 1, participantIds: [] } };
    const response = Response.json(valid, { status: 201 });
    let release!: () => void;
    const json = vi.spyOn(response, "json").mockImplementation(() =>
      new Promise(resolve => { release = () => resolve(valid); }));
    await vi.advanceTimersByTimeAsync(10_000);
    if (stall === "body") finish(response);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(panel.posting).toBe(true);
    expect(send.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await write).toMatchObject({ ok: false, uncertain: true });
    expect(panel.posting).toBe(false);
    expect(panel.current).toBe(true);
    expect(panel.writable).toBe(false);
    expect(send.mock.calls[0][1]?.signal?.aborted).toBe(true);
    if (stall === "headers") finish(response);
    else release();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(json).toHaveBeenCalledTimes(stall === "body" ? 1 : 0);
    expect(await panel.write("/api/events", {})).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let a timed out room read cancel the audience, a fresh read or a write", async () => {
    const rooms = delayed(), users = delayed(), submit = delayed();
    const send = vi.fn<typeof fetch>().mockImplementationOnce(rooms.send).mockImplementationOnce(users.send)
      .mockImplementationOnce(submit.send).mockResolvedValueOnce(Response.json({ rooms: [] }));
    const panel = new AdminPanel(session, send);
    const first = panel.read("/api/meetings/rooms");
    await vi.advanceTimersByTimeAsync(5_000);
    const audience = panel.read("/api/users");
    const post = panel.write("/api/meetings", {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toEqual({ ok: false, error: expect.stringContaining("load") });
    expect(send.mock.calls.map(([, options]) => options?.signal?.aborted)).toEqual([true, false, false]);
    expect(await panel.read("/api/meetings/rooms")).toEqual({ ok: true, data: { rooms: [] } });
    expect(panel.posting).toBe(true);
    rooms.finish(Response.json({ rooms: [{ roomName: "Retired" }] }));
    users.finish(Response.json({ users: [] }));
    submit.finish(Response.json({ error: "Check time" }, { status: 400 }));
    expect(await audience).toEqual({ ok: true, data: { users: [] } });
    expect(await post).toEqual({ ok: false, error: "Check time" });
    expect(panel.writable).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([400, 401, 403, 413, 415, 429])("keeps a definitive HTTP %i rejection correctable when its body stalls", async status => {
    const response = Response.json({}, { status });
    vi.spyOn(response, "json").mockReturnValue(new Promise(() => {}));
    const panel = new AdminPanel(session, async () => response);
    const write = panel.write("/api/meetings", {});
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await write).toEqual({ ok: false, error: expect.any(String) });
    expect(panel.writable).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recognizes only an explicit event publication hold as a correctable 503", async () => {
    const paused = { code: "EVENT_CREATION_PAUSED", error: "Publication in progress." };
    for (const [path, body, correctable] of [
      ["/api/events", paused, true],
      ["/api/events", { error: paused.error }, false],
      ["/api/events", { ...paused, error: "  " }, false],
      ["/api/events", { code: paused.code }, false],
      ["/api/meetings", paused, false],
      ["/api/broadcast", paused, false],
    ] as const) {
      const panel = new AdminPanel(session, async () => Response.json(body, { status: 503 }));
      const result = await panel.write(path, {});
      expect(panel.writable).toBe(correctable);
      if (correctable) expect(result).toEqual({ ok: false, error: paused.error });
      else expect(result).toMatchObject({ ok: false, uncertain: true });
    }
  });

  it("disposes outstanding reads and a response body immediately without awaiting the network", async () => {
    const { send } = delayed();
    const response = Response.json({}, { status: 201 });
    vi.spyOn(response, "json").mockReturnValue(new Promise(() => {}));
    send.mockResolvedValueOnce(response);
    const panel = new AdminPanel(session, send);
    const write = panel.write("/api/meetings", {});
    const read = panel.read("/api/users");
    await vi.advanceTimersByTimeAsync(0);
    expect(response.json).toHaveBeenCalledOnce();
    panel.dispose();
    expect(await Promise.all([write, read])).toEqual([undefined, undefined]);
    expect(send.mock.calls.every(([, opts]) => opts?.signal?.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("session-owned panels", () => {
  it("binds credentials to one mount and aborts panel reads even if the transport ignores cancellation", async () => {
    const { send, finish } = delayed();
    const panel = new AdminPanel(session, send);
    const reply = panel.read("/api/users");
    const [url, request] = send.mock.calls[0];
    expect(url).toBe("https://office.invalid/api/users");
    expect(request?.headers).toMatchObject({ Authorization: "Bearer original" });
    expect(request?.cache).toBe("no-store");
    panel.dispose();
    expect(request?.signal?.aborted).toBe(true);
    finish(Response.json({ users: [] }));
    expect(await reply).toBeUndefined();
    await panel.write("/api/events", {});
    await panel.read("/api/users");
    expect(send).toHaveBeenCalledOnce();
  });

  it("rejects an old identity before and after an await", async () => {
    let current = true;
    const { send, finish } = delayed();
    const panel = new AdminPanel({ ...session, isCurrent: () => current }, send);
    const reply = panel.write("/api/meetings", {});
    current = false;
    finish(Response.json({ ok: true }));
    expect(await reply).toBeUndefined();
    await panel.write("/api/meetings", {});
    expect(send).toHaveBeenCalledOnce();
  });

  it("sends one intent and keeps an interrupted submission uncertain", async () => {
    const { send, finish } = delayed();
    const panel = new AdminPanel({ ...session, token: null }, send);
    const first = panel.write("/api/meetings", { title: "A" });
    expect(panel.posting).toBe(true);
    expect(await panel.write("/api/meetings", { title: "B" })).toBeUndefined();
    expect(send.mock.calls[0][1]?.headers).toEqual({ "Content-Type": "application/json" });
    panel.dispose();
    expect(panel.posting).toBe(true);
    finish(Response.json({ ok: true }));
    expect(await first).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["lost", "unreadable", "empty", "server"])("requires a fresh intent after a %s response", async kind => {
    const send = vi.fn(async () => {
      if (kind === "lost") throw new TypeError("Transport failed");
      if (kind === "empty") return Response.json(null);
      return new Response("private failure", { status: kind === "server" ? 503 : 200 });
    });
    const panel = new AdminPanel(session, send);
    expect(await panel.write("/api/broadcast", {})).toEqual({
      ok: false, uncertain: true, error: expect.stringMatching(/before retrying/),
    });
    expect(panel.writable).toBe(false);
    expect(await panel.write("/api/broadcast", {})).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });

  it("allows correcting a rejected form, then retires the successful intent", async () => {
    const receipt = { event: { id: "coffee", title: "Break", type: "COFFEE_BREAK", areaName: "Coffee Area",
      participantIds: [], startTime: 1000, endTime: 61000 } };
    const send = vi.fn().mockResolvedValueOnce(Response.json({ error: "Check time" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json(receipt, { status: 201 }));
    const panel = new AdminPanel(session, send);
    expect(await panel.write("/api/events", {})).toEqual({ ok: false, error: "Check time" });
    expect(panel.writable).toBe(true);
    expect(await panel.write("/api/events", {})).toEqual({ ok: true, data: receipt });
    expect(panel.writable).toBe(false);
  });
});
