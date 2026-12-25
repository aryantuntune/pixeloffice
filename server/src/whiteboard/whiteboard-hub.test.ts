import { describe, expect, it, vi } from "vitest";
import { S2C } from "@pixeloffice/shared";
import { WhiteboardService } from "./whiteboard.service";
import { WhiteboardHub } from "./whiteboard-hub";

const peer = (room = {}) => ({ room, key: {}, deliver: vi.fn((_type: string, _message: unknown) => true) });
const one = [{ id: "a", version: 2 }];

describe("whiteboard membership", () => {
  it("shares subscribers across rooms while isolating departments and non-subscribers", () => {
    const hub = new WhiteboardHub(new WhiteboardService());
    const a = peer(), b = peer(a.room), c = peer(), d = peer(c.room), other = peer(a.room);
    for (const p of [a, b, c]) expect(hub.open(p, "Design")).toBeUndefined();
    hub.open(d, "Product");
    expect(hub.dependencies(c.room)).toEqual(["Design", "Product"]);
    expect(hub.update(other.key, "Design", one)).toBe("closed");
    expect(hub.clear(d.key, "Design")).toBe("closed");
    for (const p of [a, b, c, d]) p.deliver.mockClear();
    hub.update(a.key, "Design", one);
    hub.update(b.key, "Design", one); // same version
    for (const p of [b, c]) {
      expect(p.deliver).toHaveBeenCalledTimes(1);
      expect(p.deliver).toHaveBeenCalledWith(S2C.WHITEBOARD_UPDATE, { board: "Design", elements: one });
    }
    expect(a.deliver).not.toHaveBeenCalled();
    hub.clear(c.key, "Design");
    for (const p of [a, b, c]) expect(p.deliver).toHaveBeenCalledWith(S2C.WHITEBOARD_CLEAR, { board: "Design" });
    for (const p of [d, other]) expect(p.deliver).not.toHaveBeenCalled();
    hub.open(c, "Product");
    hub.close(c.key, "Design");
    expect(hub.dependencies(c.room)).toEqual(["Product"]);
    hub.disposeRoom(a.room);
    expect(hub.dependencies(a.room)).toEqual([]);
    expect(hub.clear(a.key, "Design")).toBe("closed");
    expect(hub.clear(c.key, "Product")).toBeUndefined();
  });

  it("detaches a failed recipient without cutting off the rest of a broadcast", () => {
    const hub = new WhiteboardHub(new WhiteboardService());
    const sender = peer(), broken = peer(), slow = peer(), good = peer();
    for (const p of [sender, broken, slow, good]) hub.open(p, "Engineering");
    broken.deliver.mockImplementation(() => { throw Error(); });
    slow.deliver.mockReturnValueOnce(false);
    expect(hub.update(sender.key, "Engineering", one)).toBeUndefined();
    expect(hub.dependencies(broken.room)).toEqual([]);
    expect(hub.dependencies(slow.room)).toEqual([]);
    expect(slow.deliver).toHaveBeenLastCalledWith(S2C.WHITEBOARD_REJECTED, expect.objectContaining({ reason: "delivery" }));
    expect(good.deliver).toHaveBeenLastCalledWith(S2C.WHITEBOARD_UPDATE, expect.objectContaining({ elements: one }));
    expect(hub.dependencies(good.room)).toEqual(["Engineering"]);
  });

  it("releases provisional membership when a later chunk fails and drops the previous board on switch", () => {
    const store = new WhiteboardService(100_000);
    const hub = new WhiteboardHub(store);
    const client = peer();
    store.applyElements("Design", Array.from({ length: 401 }, (_, i) => ({ id: String(i), version: 1 })));
    hub.open(client, "HR");
    client.deliver.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(hub.open(client, "Design")).toBe("delivery");
    expect(hub.dependencies(client.room)).toEqual([]);
    expect(hub.update(client.key, "Design", one)).toBe("closed");
    expect(hub.update(client.key, "HR", one)).toBe("closed");
  });

  it("leaves no membership when snapshot construction fails", () => {
    const store = new WhiteboardService();
    vi.spyOn(store, "snapshot").mockImplementation(() => { throw Error(); });
    const hub = new WhiteboardHub(store);
    const a = peer();
    expect(hub.open(a, "Design")).toBe("delivery");
    expect(hub.dependencies(a.room)).toEqual([]);
    expect(a.deliver).not.toHaveBeenCalled();
  });

  it("surfaces validation and storage rejection without rebroadcasting", () => {
    const hub = new WhiteboardHub(new WhiteboardService(131));
    const a = peer(), b = peer();
    for (const p of [a, b]) hub.open(p, "HR");
    expect(hub.update(a.key, "HR", one)).toBeUndefined();
    b.deliver.mockClear();
    expect(hub.update(a.key, "HR", [{ id: "next", version: 1 }])).toBe("capacity");
    expect(hub.update(a.key, "HR", [{ ...one[0], updated: 2n ** 54n }])).toBe("invalid");
    expect(hub.update(a.key, "HR", Array(2_001).fill(one[0]))).toBe("size");
    expect(b.deliver).not.toHaveBeenCalled();
  });
});
