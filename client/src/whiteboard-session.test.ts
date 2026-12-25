import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BOARD_CHUNKS, type WhiteboardElement } from "@pixeloffice/shared";
import { WhiteboardSession, type BoardView } from "./whiteboard-session";

const board = "Engineering";
const one = { id: "x", version: 2, versionNonce: 80 };
const chunk = { board, elements: [one], chunkIndex: 0, totalChunks: 1 };

function fixture() {
  const wire = { open: vi.fn(), close: vi.fn(), clear: vi.fn(), update: vi.fn() };
  const editor = { updateScene: vi.fn(), destroy: vi.fn() };
  const show = vi.fn();
  const factory = vi.fn((_initial: WhiteboardElement[], _change: (elements: WhiteboardElement[]) => void) => editor);
  let ready!: () => void;
  let fail!: () => void;
  const loading = new Promise<typeof factory>((resolve, reject) => {
    ready = () => resolve(factory);
    fail = () => reject(Error("import"));
  });
  const view: BoardView = { show, load: () => loading };
  const session = new WhiteboardSession(board, wire, view);
  session.start();
  return { wire, editor, factory, session, show, ready, fail };
}

async function editing() {
  const f = fixture();
  f.ready();
  f.session.snapshot(chunk);
  await vi.advanceTimersByTimeAsync(1);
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
    session.update([{ ...one, versionNonce: 81 }]);
    session.snapshot(chunk);
    session.requestClear();
    expect(wire.clear).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(factory.mock.calls[0][0]).toEqual([{ ...one, versionNonce: 81 }, second]);
    expect(show).toHaveBeenLastCalledWith("editing");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never enables editing on a partial snapshot, even after loading", async () => {
    const { session, wire, factory, ready, show } = fixture();
    ready();
    session.snapshot({ ...chunk, totalChunks: 2 });
    await vi.advanceTimersByTimeAsync(15_001);
    expect(wire.close).toHaveBeenCalledWith(board);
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
    expect(wire.close).toHaveBeenCalledWith(board);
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
    expect(wire.update).toHaveBeenCalledWith(board, [elem]);
    elem.version++;
    change([elem]);
    const incoming = { ...one, version: 4, isDeleted: true };
    session.update([incoming]);
    expect(editor.updateScene).toHaveBeenLastCalledWith([]);
    change([elem, incoming]);
    await vi.advanceTimersByTimeAsync(301);
    expect(wire.update).toHaveBeenCalledTimes(1);
  });

  it("flushes the last change before close and ignores callbacks after disposal", async () => {
    const { session, change, wire, editor } = await editing();
    change([{ ...one, version: 3 }]);
    session.close();
    change([{ ...one, version: 4 }]);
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
    expect(wire.clear).toHaveBeenCalledWith(board);
    expect(editor.destroy).not.toHaveBeenCalled();
    expect(JSON.parse(session.exportScene()).elements).toEqual([one]);
    session.cleared();
    expect(editor.destroy).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[1][0]).toEqual([]);
    change([{ ...one, version: 999 }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(wire.update).not.toHaveBeenCalled();
  });

  it("keeps work locally when a peer clears during the throttle window", async () => {
    const { wire, session, change, show } = await editing();
    change([{ ...one, version: 4 }]);
    session.cleared();
    await vi.advanceTimersByTimeAsync(500);
    expect(show).toHaveBeenLastCalledWith("failed", "cleared");
    expect(JSON.parse(session.exportScene()).elements[0].version).toBe(4);
    expect(wire.update).not.toHaveBeenCalled();
  });
});
