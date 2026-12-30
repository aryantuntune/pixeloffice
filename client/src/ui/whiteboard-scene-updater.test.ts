// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { changesAfterRestore, DeferredSceneUpdater } from "./whiteboard-scene-updater";

describe("changes after SDK restore", () => {
  const a = { id: "A", index: "a0", version: 1, versionNonce: 3 };
  const b = { ...a, id: "B" }, c = { ...a, id: "C", index: "a2" };
  const fixed = { ...b, index: "a1", version: 2, versionNonce: 20 };
  const step = { ...c, index: "a0V", version: 2, versionNonce: 21 };
  const ready = () => changesAfterRestore([a, b, c], [a, fixed, c]);
  function activation() {
    const target = document.createElement("button");
    target.className = "zIndexButton";
    return { target, type: "click", isTrusted: true, eventPhase: 3 };
  }

  it("requires the current gesture, current selection and a real move, once only", () => {
    const restore = ready(), event = activation();
    const order = [a, step, fixed];
    expect(restore.movement(order)).toBeUndefined();
    restore.capture(event as unknown as Event, [a, fixed, c], { A: true });
    expect(restore.movement(order)).toBeUndefined();
    restore.capture(event as unknown as Event, [a, fixed, c], { C: true });
    expect(restore.movement([a, fixed, c])).toBeUndefined();
    expect(restore.movement([a, c, fixed])).toBeUndefined();
    const move = restore.movement(order)!;
    expect(move.order).toEqual(["A", "C", "B"]);
    expect(move.moved).toEqual(new Set(["C"]));
    expect(move.repairs.get("B")?.source).toEqual({ index: "a0", version: 1, versionNonce: 3 });
    expect(restore.movement(order)).toBeUndefined();
  });

  it("rejects synthetic, unrelated, expired, superseded and newly edited repairs", () => {
    const order = [a, step, fixed];
    for (const event of [{ ...activation(), isTrusted: false }, { ...activation(), target: document.body }]) {
      const restore = ready();
      restore.capture(event as unknown as Event, [a, fixed, c], { C: true });
      expect(restore.movement(order)).toBeUndefined();
    }
    const restore = ready(), event = activation();
    restore.capture(event as unknown as Event, [a, fixed, c], { C: true });
    expect(ready().movement(order)).toBeUndefined();
    event.eventPhase = 0;
    expect(restore.movement(order)).toBeUndefined();
    restore.capture(activation() as unknown as Event, [a, fixed, c], { C: true });
    const edited = { ...fixed, versionNonce: 99 };
    expect(restore.movement([a, step, edited])).toBeUndefined();
    expect(restore.filter([a, step, edited])).toContainEqual(edited);
  });

  const old = { id: "A", index: "a1", version: 1, versionNonce: 4 };
  const moved = { id: "B", index: "a1", version: 6, versionNonce: 12 };
  const repaired = { ...old, index: "a0", version: 2, versionNonce: 44 };

  it("separates repeated programmatic repairs from edits in the same callback", () => {
    const input = { ...repaired };
    const actual = changesAfterRestore([old, moved], [input, moved]).filter;
    const stroke = { id: "stroke", version: 1 };
    expect(actual([input, moved, stroke])).toEqual([moved, stroke]);
    expect(actual([{ ...input }])).toEqual([]);
    input.version++;
    input.index = "a2";
    expect(actual([input])).toEqual([input]);
    expect(actual([{ ...repaired }])).toEqual([]);
  });

  it("keeps a genuine move, undo, new nonce and deletion even on a repaired record", () => {
    const actual = changesAfterRestore([old], [repaired]).filter;
    for (const item of [{ ...repaired, index: "a7" }, { ...old, version: 4 }, { ...repaired, versionNonce: 32 },
      { ...repaired, isDeleted: true }]) expect(actual([item])).toEqual([item]);
  });

  it("binds the normalization baseline to the applied scene, including legacy zero versions", () => {
    const pending = { ...old, version: 0, index: undefined };
    const first = changesAfterRestore([pending], [old]).filter;
    const next = changesAfterRestore([old], [repaired]).filter;
    const fresh = changesAfterRestore([], []).filter;
    expect(first([old, moved])).toEqual([moved]);
    expect(first([repaired])).toEqual([repaired]);
    expect(next([repaired])).toEqual([]);
    expect(fresh([repaired])).toEqual([repaired]);
  });
});

describe("DeferredSceneUpdater", () => {
  it("replays the latest scene once the Excalidraw API becomes ready", () => {
    const updater = new DeferredSceneUpdater();
    const api = { updateScene: vi.fn() };

    updater.update([{ id: "old" }]);
    updater.update([{ id: "latest" }]);
    expect(api.updateScene).not.toHaveBeenCalled();

    updater.setApi(api);

    expect(api.updateScene).toHaveBeenCalledTimes(1);
    expect(api.updateScene).toHaveBeenCalledWith({ elements: [{ id: "latest" }] });
  });

  it("applies later scenes immediately after the API is ready", () => {
    const updater = new DeferredSceneUpdater();
    const api = { updateScene: vi.fn() };

    updater.setApi(api);
    updater.update([{ id: "live" }]);

    expect(api.updateScene).toHaveBeenCalledWith({ elements: [{ id: "live" }] });
  });
});
