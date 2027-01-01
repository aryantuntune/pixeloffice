import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BOARD_CHUNKS, type WhiteboardElement } from "@pixeloffice/shared";
import { WhiteboardSession, type BoardNotice, type BoardView } from "./whiteboard-session";

const board = "Engineering";
const one = { id: "x", version: 2, versionNonce: 80 };
const address = { board, attemptId: 1 };
const position = { ...address, epoch: 1, revision: 0 };
const batch = { ...position, operationId: 1 };
const afterClear = { ...address, epoch: 2, revision: 1 };
const chunk = { ...position, elements: [one], chunkIndex: 0, totalChunks: 1 };

function fixture() {
  const wire = { open: vi.fn(), confirm: vi.fn(), close: vi.fn(), clear: vi.fn(), update: vi.fn() };
  const editor = { ready: Promise.resolve(), updateScene: vi.fn(), destroy: vi.fn() };
  const show = vi.fn(), sharing = vi.fn();
  const factory = vi.fn((_initial: WhiteboardElement[], _change: (elements: WhiteboardElement[]) => void,
    _refuse: (notice: BoardNotice) => void) => editor);
  let ready!: () => void;
  let fail!: () => void;
  const loading = new Promise<typeof factory>((resolve, reject) => {
    ready = () => resolve(factory);
    fail = () => reject(Error("import"));
  });
  const view: BoardView = { show, sharing, load: () => loading };
  const session = new WhiteboardSession(board, wire, view, 1);
  session.start();
  return { wire, editor, factory, session, show, sharing, ready, fail };
}

async function editing(elements: WhiteboardElement[] = [one]) {
  const f = fixture();
  f.ready();
  f.session.snapshot({ ...chunk, elements });
  await vi.advanceTimersByTimeAsync(1);
  f.session.ready(position);
  return { ...f, change: f.factory.mock.calls[0][1] };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("whiteboard baseline and local edits", () => {
  it("orders chunks, ignores duplicates and folds newer deltas while the editor loads", async () => {
    const { session, wire, factory, ready, show } = fixture();
    const second = { id: "y", version: 5 };
    session.snapshot({ ...chunk, chunkIndex: 1, totalChunks: 2, elements: [second] });
    session.snapshot({ ...chunk, chunkIndex: 1, totalChunks: 2 });
    session.snapshot({ ...chunk, totalChunks: 2 });
    session.update({ ...position, revision: 1, elements: [{ ...one, versionNonce: 81 }] });
    session.snapshot(chunk);
    session.requestClear();
    expect(wire.clear).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(1);
    expect(wire.confirm).toHaveBeenCalledWith({ ...position, revision: 1, renew: false });
    expect(show).toHaveBeenLastCalledWith("loading");
    session.ready({ ...position, revision: 1 });
    expect(factory.mock.calls[0][0]).toEqual([{ ...one, versionNonce: 81 }, second]);
    expect(show).toHaveBeenLastCalledWith("editing");
    session.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never enables editing on a partial snapshot, even after loading", async () => {
    const { session, wire, factory, ready, show } = fixture();
    ready();
    session.snapshot({ ...chunk, totalChunks: 2 });
    await vi.advanceTimersByTimeAsync(15_001);
    expect(wire.close).toHaveBeenCalledWith(address);
    expect(show).toHaveBeenLastCalledWith("failed", "timeout");
    session.snapshot({ ...chunk, totalChunks: 2, chunkIndex: 1 });
    expect(factory).not.toHaveBeenCalled();
    session.close();
    expect(wire.close).toHaveBeenCalledTimes(1);
  });

  it.each([{ totalChunks: 0 }, { totalChunks: MAX_BOARD_CHUNKS + 1 }, { chunkIndex: 1 }, { chunkIndex: -1 },
    { chunkIndex: NaN }, { elements: Array(401).fill(one) }])("rejects invalid snapshot metadata", bad => {
    const { session, wire, show } = fixture();
    session.snapshot({ ...chunk, ...bad });
    expect(wire.close).toHaveBeenCalledWith(address);
    expect(show).toHaveBeenLastCalledWith("failed", "invalid");
  });

  it("releases a failed import and ignores a late load after close", async () => {
    const f = fixture(), late = fixture();
    f.fail();
    late.session.snapshot(chunk);
    late.session.close();
    late.ready();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(f.show).toHaveBeenLastCalledWith("failed", "load");
    for (const x of [f, late]) {
      expect(x.wire.close).toHaveBeenCalledTimes(1);
      expect(x.factory).not.toHaveBeenCalled();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles a mutating editor, nonce changes and remote tombstones without echo", async () => {
    const { session, wire, change, editor } = await editing();
    const elem = { ...one };
    change([elem]);
    elem.versionNonce++;
    change([elem]);
    await vi.advanceTimersByTimeAsync(151);
    expect(wire.update).toHaveBeenCalledWith({ ...batch, elements: [elem] });
    session.acknowledged({ ...batch, action: "update", result: "applied", revision: 1, elements: [{ ...elem }] });
    elem.version++;
    change([elem]);
    const incoming = { ...one, version: 4, isDeleted: true };
    session.update({ ...position, revision: 2, elements: [incoming] });
    expect(editor.updateScene).toHaveBeenLastCalledWith([]);
    change([elem, incoming]);
    await vi.advanceTimersByTimeAsync(301);
    expect(wire.update).toHaveBeenCalledTimes(1);
  });

  it("flushes the last change before close and ignores callbacks after disposal", async () => {
    const { session, change, wire, editor } = await editing();
    change([{ ...one, version: 3 }]);
    expect(session.close()).toBe(false);
    expect(wire.close).not.toHaveBeenCalled();
    change([{ ...one, version: 4 }]);
    session.acknowledged({ ...batch, action: "update", result: "applied", revision: 1,
      elements: [{ ...one, version: 3 }] });
    await vi.advanceTimersByTimeAsync(300);
    expect(wire.update).toHaveBeenCalledTimes(1);
    expect(wire.update.mock.invocationCallOrder[0]).toBeLessThan(wire.close.mock.invocationCallOrder[0]);
    expect(editor.destroy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains a downloadable drawing on send or validation failure", async () => {
    for (const reason of ["delivery", "size"]) {
      const { wire, session, change, show } = await editing();
      const shape = { ...one, version: 4, text: "a".repeat(reason === "size" ? 140_000 : 5) };
      change([shape]);
      wire.update.mockImplementation(() => { throw Error(); });
      expect(session.close()).toBe(false);
      expect(show).toHaveBeenLastCalledWith("failed", reason);
      expect(JSON.parse(session.exportScene()).elements).toEqual([shape]);
      expect(wire.close).toHaveBeenCalledTimes(1);
      expect(session.close()).toBe(true);
    }
  });

  it("waits for a confirmed clear and discards the old editor's undo callbacks", async () => {
    const { session, factory, wire, editor, change } = await editing();
    session.requestClear();
    expect(wire.clear).toHaveBeenCalledWith(batch);
    expect(editor.destroy).not.toHaveBeenCalled();
    expect(JSON.parse(session.exportScene()).elements).toEqual([one]);
    session.acknowledged({ ...batch, ...afterClear, action: "clear", result: "applied", elements: [] });
    expect(editor.destroy).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[1][0]).toEqual([]);
    change([{ ...one, version: 999 }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(wire.update).not.toHaveBeenCalled();
  });

  it("keeps work locally when a peer clears during the throttle window", async () => {
    const { wire, session, change, show } = await editing();
    change([{ ...one, version: 4 }]);
    session.cleared(afterClear);
    await vi.advanceTimersByTimeAsync(500);
    expect(show).toHaveBeenLastCalledWith("failed", "cleared");
    expect(JSON.parse(session.exportScene()).elements[0].version).toBe(4);
    expect(wire.update).not.toHaveBeenCalled();
  });
});

describe("shape and text sharing", () => {
  const image = { id: "image", type: "image", fileId: "missing", version: 3, versionNonce: 15 };
  const text = { id: "label", type: "text", version: 1, text: "Draft" };

  it("restores only the optimistic scene after a mixed change, including mutated objects and nested points", async () => {
    const { editor, change, factory, session, wire, sharing } = await editing();
    const seed = factory.mock.calls[0][0][0];
    const line = { id: "line", version: 1, points: [[1, 2]] };
    change([seed, line]);
    seed.version++;
    line.points[0][0] = 999;
    line.version++;
    const bad = [seed, line, text, image];
    editor.updateScene.mockImplementationOnce(() => change(bad)); // renderer feedback
    change(bad);
    const prior = [one, { id: "line", version: 1, points: [[1, 2]] }];
    expect(editor.updateScene.mock.calls).toEqual([[prior]]);
    expect(sharing).toHaveBeenLastCalledWith("image");
    expect(session.hasImages).toBe(false);
    expect(session.hasLocalEdits).toBe(true);
    const restored = editor.updateScene.mock.calls[0][0];
    change(restored);
    restored[1].points[0][1] = 999;
    expect(JSON.parse(session.exportScene()).elements).toEqual(prior);
    await vi.advanceTimersByTimeAsync(151);
    expect(wire.update.mock.calls).toEqual([[{ ...batch, elements: [prior[1]] }]]);
    session.acknowledged({ ...batch, revision: 1, action: "update", result: "applied", elements: [prior[1]] });
    expect(session.hasLocalEdits).toBe(false);
    expect(session.close()).toBe(true);
  });

  it("keeps an in-flight edit and newer local work, then drains both without the image", async () => {
    const { change, wire, editor, session } = await editing();
    const newer = { ...text, version: 2, text: "Review" };
    change([one, text]);
    await vi.advanceTimersByTimeAsync(151);
    change([one, newer]);
    change([one, { ...newer, version: 3 }, { id: "linked", version: 1, fileId: image.fileId }]);
    expect(editor.updateScene.mock.calls).toEqual([[[one, newer]]]);
    expect(wire.update.mock.calls).toEqual([[{ ...batch, elements: [text] }]]);
    session.acknowledged({ ...batch, revision: 1, action: "update", result: "applied", elements: [text] });
    await vi.advanceTimersByTimeAsync(41);
    expect(wire.update).toHaveBeenLastCalledWith({ ...batch, operationId: 2, revision: 1, elements: [newer] });
    session.cleared({ ...afterClear, revision: 2 });
    expect(session.failed).toBe(true);
    expect(JSON.parse(session.exportScene())).toMatchObject({ elements: [one, newer], files: {} });
    expect(wire.clear).not.toHaveBeenCalled();
  });

  it("preserves historical references in the editor, exports supported work and allows deliberate removal", async () => {
    const { change, factory, wire, editor, session } = await editing([one, image]);
    const initial = factory.mock.calls[0][0];
    expect(initial).toEqual([one, image]);
    expect(session.hasImages).toBe(true);
    for (const edit of [{ version: 4 }, { versionNonce: 20 }, { fileId: "other" }]) {
      change([one, { ...image, ...edit }, text]);
      expect(editor.updateScene).toHaveBeenLastCalledWith([one, image]);
      change(initial);
      expect(session.hasLocalEdits).toBe(false);
    }
    change([...initial, text]);
    expect(JSON.parse(session.exportScene())).toMatchObject({ elements: [one, text], files: {} });
    await vi.advanceTimersByTimeAsync(151);
    expect(wire.update.mock.calls).toEqual([[{ ...batch, elements: [text] }]]);
    session.acknowledged({ ...batch, revision: 1, action: "update", result: "applied", elements: [text] });
    const removed = { id: image.id, version: 4, isDeleted: true };
    change([one, removed, text]);
    expect(session.hasImages).toBe(false);
    await vi.advanceTimersByTimeAsync(151);
    expect(wire.update).toHaveBeenLastCalledWith({ ...batch, operationId: 2, revision: 1, elements: [removed] });
    session.acknowledged({ ...batch, revision: 2, operationId: 2, action: "update", result: "applied", elements: [removed] });
    change([one, { ...image, version: 5 }, text]);
    // The removed middle image retains its historical slot in the layer sequence.
    expect(editor.updateScene).toHaveBeenLastCalledWith([{ ...one, index: "a0" }, { ...text, index: "a2" }]);
    expect(session.hasLocalEdits).toBe(false);
  });

  it("updates missing-image messaging with peer changes and ignores the retired editor", async () => {
    const { session, change, factory, sharing, editor, wire } = await editing([one, image]);
    const refuse = factory.mock.calls[0][2];
    refuse("image");
    session.update({ ...position, revision: 1, elements: [{ id: image.id, version: 4, isDeleted: true }] });
    expect(session.hasImages).toBe(false);
    expect(sharing.mock.calls).toEqual([["image"], []]);
    session.cleared({ ...afterClear, revision: 2 });
    await vi.advanceTimersByTimeAsync(1);
    refuse("import");
    change([image]);
    expect(sharing).toHaveBeenCalledTimes(2);
    expect(editor.updateScene.mock.calls).toEqual([[[{ ...one, index: "a0" }]]]);
    expect(session.close()).toBe(true);
    factory.mock.calls[1][2]("image");
    expect(sharing).toHaveBeenCalledTimes(2);
    expect(wire.update).not.toHaveBeenCalled();
  });

  it("does not send local repairs of a historical placeholder alongside a supported edit", async () => {
    const { change, editor, wire } = await editing([{ ...image, version: 0 }]);
    change([{ ...image, version: 1, width: 96, height: 64 }, text]);
    await vi.advanceTimersByTimeAsync(151);
    expect(editor.updateScene).not.toHaveBeenCalled();
    expect(wire.update.mock.calls).toEqual([[{ ...batch, elements: [text] }]]);
  });
});

describe("whiteboard confirmations and receipts", () => {
  it("waits for the editor and server and ignores an older attempt on the same board", async () => {
    const { session, factory, editor, wire, ready, show } = fixture();
    let render!: () => void;
    editor.ready = new Promise<void>(resolve => { render = resolve; });
    ready();
    session.snapshot({ ...chunk, attemptId: 2, elements: [] });
    session.ready(position);
    session.snapshot(chunk);
    await vi.advanceTimersByTimeAsync(1);
    expect(factory.mock.calls[0][0]).toEqual([one]);
    expect(wire.confirm).not.toHaveBeenCalled();
    render();
    await vi.advanceTimersByTimeAsync(1);
    expect(wire.confirm).toHaveBeenCalledWith({ ...position, renew: false });
    session.ready({ ...position, attemptId: 2 });
    session.rejected({ ...address, attemptId: 2, action: "open", reason: "closed" });
    factory.mock.calls[0][1]([{ ...one, version: 4 }]);
    session.requestClear();
    await vi.advanceTimersByTimeAsync(250);
    expect(show).toHaveBeenLastCalledWith("loading");
    expect(wire.clear).not.toHaveBeenCalled();
    expect(wire.update).not.toHaveBeenCalled();
    session.ready(position);
    expect(show).toHaveBeenLastCalledWith("editing");
    session.close();
  });

  it("applies changes that land while Excalidraw is still loading before confirming", async () => {
    const { session, editor, wire, ready } = fixture();
    let render!: () => void;
    editor.ready = new Promise<void>(resolve => { render = resolve; });
    ready();
    session.snapshot(chunk);
    await vi.advanceTimersByTimeAsync(1);
    const late = { ...one, version: 3 };
    session.update({ ...position, revision: 1, elements: [late] });
    expect(editor.updateScene).not.toHaveBeenCalled();
    expect(wire.confirm).not.toHaveBeenCalled();
    render();
    await vi.advanceTimersByTimeAsync(1);
    expect(editor.updateScene).toHaveBeenCalledOnce();
    expect(editor.updateScene).toHaveBeenCalledWith([late]);
    expect(wire.confirm).toHaveBeenCalledWith({ ...position, revision: 1, renew: false });
    session.close();
  });

  it("drains multiple frames once in order, then closes without a second submission", async () => {
    const { session, change, wire, show } = await editing();
    const first = { ...one, version: 3, text: "a".repeat(130_000) };
    const last = { ...first, id: "b" };
    change([first, last]);
    expect(session.close()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wire.update).toHaveBeenCalledTimes(1);
    session.acknowledged({ ...batch, action: "update", result: "applied", elements: [first], revision: 1 });
    await vi.advanceTimersByTimeAsync(42);
    expect(wire.update).toHaveBeenLastCalledWith({ ...batch, operationId: 2, elements: [last], revision: 1 });
    expect(wire.close).not.toHaveBeenCalled();
    session.acknowledged({ ...batch, operationId: 2, action: "update", result: "applied", elements: [last], revision: 2 });
    expect(wire.update).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenLastCalledWith("closed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cannot partly overwrite the local copy with an invalid acknowledgement", async () => {
    const { session, change, show } = await editing();
    const first = { ...one, version: 3 };
    const last = { ...first, id: "b" };
    change([first, last]);
    await vi.advanceTimersByTimeAsync(151);
    session.acknowledged({ ...batch, action: "update", result: "applied", revision: 1,
      elements: [{ ...first, version: 4, x: 12 }, first] });
    expect(show).toHaveBeenLastCalledWith("failed", "invalid");
    expect(JSON.parse(session.exportScene()).elements).toEqual([first, last]);
  });

  it("renews a confirmed editor across a concurrent Clear and uses the fresh epoch", async () => {
    const { session, factory, wire, show } = await editing();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(wire.confirm).toHaveBeenLastCalledWith({ ...position, renew: true });
    session.cleared(afterClear);
    session.ready(afterClear);
    await vi.advanceTimersByTimeAsync(1);
    expect(show).toHaveBeenLastCalledWith("editing");
    const fresh = { id: "y", version: 1 };
    factory.mock.calls[1][1]([fresh]);
    await vi.advanceTimersByTimeAsync(151);
    expect(wire.update).toHaveBeenCalledWith({ ...afterClear, operationId: 1, elements: [fresh] });
    session.close(true);
  });

  it.each(["server", "renewal", "closing"])("fails closed on a lost %s reply", async scenario => {
    const f = fixture();
    f.ready();
    f.session.snapshot(chunk);
    await vi.advanceTimersByTimeAsync(1);
    if (scenario !== "server") f.session.ready(position);
    if (scenario === "renewal") {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(f.wire.confirm).toHaveBeenLastCalledWith({ ...position, renew: true });
    }
    if (scenario === "closing") {
      f.factory.mock.calls[0][1]([{ ...one, version: 3 }]);
      expect(f.session.close()).toBe(false);
      expect(f.session.close()).toBe(false);
      expect(f.show).toHaveBeenLastCalledWith("closing");
    }
    await vi.advanceTimersByTimeAsync(15_001);
    expect(f.show).toHaveBeenLastCalledWith("failed", "timeout");
    expect(f.wire.update).toHaveBeenCalledTimes(scenario === "closing" ? 1 : 0);
    expect(f.editor.destroy).toHaveBeenCalledOnce();
    expect(f.session.hasLocalEdits).toBe(scenario === "closing");
    expect(f.wire.close).toHaveBeenCalledTimes(1);
    if (scenario === "closing") expect(JSON.parse(f.session.exportScene()).elements[0].version).toBe(3);
    f.session.ready(position);
    expect(f.session.failed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a mixed snapshot, old server and missing live revision before editing", async () => {
    const a = fixture(), b = fixture(), c = fixture();
    a.session.snapshot({ ...chunk, totalChunks: 2 });
    a.session.snapshot({ ...chunk, totalChunks: 2, chunkIndex: 1, revision: 1 });
    b.session.snapshot({ board, elements: [], totalChunks: 1, chunkIndex: 0 });
    c.session.snapshot(chunk);
    c.session.update({ ...position, revision: 2, elements: [one] });
    for (const f of [a, b, c]) {
      f.ready();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.factory).not.toHaveBeenCalled();
      expect(f.wire.close).toHaveBeenCalledOnce();
    }
    expect(a.show).toHaveBeenLastCalledWith("failed", "invalid");
    expect(b.show).toHaveBeenLastCalledWith("failed", "upgrade");
    expect(c.show).toHaveBeenLastCalledWith("failed", "resync");
  });

  it("adopts the canonical same-version nonce winner and ignores the same receipt after a newer edit", async () => {
    const { session, change, editor, wire } = await editing();
    const local = { ...one, versionNonce: 81 }, peer = { ...one, versionNonce: 82 };
    change([local]);
    await vi.advanceTimersByTimeAsync(150);
    session.update({ ...position, elements: [peer], revision: 1 });
    const ack = { ...batch, action: "update", revision: 1, result: "noop", elements: [peer] } as const;
    session.acknowledged({ ...ack, elements: [peer] });
    expect(session.hasLocalEdits).toBe(false);
    expect(editor.updateScene).toHaveBeenLastCalledWith([peer]);
    const latest = { ...one, version: 4 };
    change([latest]);
    await vi.advanceTimersByTimeAsync(150);
    session.acknowledged({ ...ack, duplicate: true, elements: [peer] });
    expect(JSON.parse(session.exportScene()).elements).toEqual([latest]);
    expect(wire.update).toHaveBeenLastCalledWith({ ...batch, operationId: 2, revision: 1, elements: [latest] });
    expect(session.hasLocalEdits).toBe(true);
    session.close(true);
  });

  it("replaces equal-stamp conflicts without stripping a newer unsent change", async () => {
    const { session, change, editor, wire } = await editing();
    const local = { ...one, version: 3, x: 50 }, canonical = { ...local, x: 17 };
    change([local]);
    await vi.advanceTimersByTimeAsync(150);
    const accepted = { ...batch, action: "update" as const, result: "noop" as const, elements: [canonical] };
    session.acknowledged(accepted);
    expect(editor.updateScene).toHaveBeenCalledWith([canonical]);
    change([{ ...local, version: 4 }]);
    await vi.advanceTimersByTimeAsync(150);
    const newer = { ...local, version: 5 };
    change([newer]);
    session.acknowledged({ ...accepted, operationId: 2, elements: [{ ...canonical, version: 4 }] });
    await vi.advanceTimersByTimeAsync(41);
    expect(wire.update).toHaveBeenLastCalledWith({ ...batch, operationId: 3, elements: [newer] });
    expect(JSON.parse(session.exportScene()).elements).toEqual([newer]);
    session.close(true);
  });

  it("waits for the last edit before sending Clear and keeps Close pending through Clear", async () => {
    const { session, change, wire, show } = await editing();
    const newer = { ...one, version: 3 };
    change([newer]);
    session.requestClear();
    expect(wire.clear).not.toHaveBeenCalled();
    expect(session.close()).toBe(false);
    session.acknowledged({ ...batch, action: "update", result: "applied", revision: 1, elements: [newer] });
    expect(wire.clear).toHaveBeenCalledWith({ ...batch, operationId: 2, revision: 1 });
    expect(wire.close).not.toHaveBeenCalled();
    session.acknowledged({ ...batch, operationId: 2, action: "clear",
      result: "applied", epoch: 2, revision: 2, elements: [] });
    expect(show).toHaveBeenLastCalledWith("closed");
    expect(wire.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps unconfirmed edits when a peer clears and ignores the late ACK, even with multiple queued frames", async () => {
    const { session, change, wire, show } = await editing();
    const big = { ...one, text: "a".repeat(130_000), version: 3 };
    const more = { ...big, id: "y" };
    change([big, more]);
    await vi.advanceTimersByTimeAsync(500);
    expect(wire.update).toHaveBeenCalledTimes(1);
    session.cleared(afterClear);
    session.acknowledged({ ...batch, action: "update", result: "applied", revision: 1, elements: [big] });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(wire.update).toHaveBeenCalledTimes(1);
    expect(wire.confirm).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenLastCalledWith("failed", "cleared");
    expect(JSON.parse(session.exportScene()).elements).toEqual([big, more]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
