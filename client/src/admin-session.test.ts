import { describe, expect, it, vi } from "vitest";
import { AdminPanel } from "./admin-session";

const session = { base: "https://office.invalid", token: "original", isCurrent: () => true };
function delayed() {
  let finish!: (response: Response) => void;
  const promise = new Promise<Response>(r => { finish = r; });
  const send = vi.fn<typeof fetch>(() => promise);
  return { send, finish };
}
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
    const send = vi.fn().mockResolvedValueOnce(Response.json({ error: "Check time" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const panel = new AdminPanel(session, send);
    expect(await panel.write("/api/events", {})).toEqual({ ok: false, error: "Check time" });
    expect(panel.writable).toBe(true);
    expect(await panel.write("/api/events", {})).toEqual({ ok: true, data: { ok: true } });
    expect(panel.writable).toBe(false);
  });
});
