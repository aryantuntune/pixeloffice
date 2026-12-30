import { describe, expect, it, vi } from "vitest";
import { readBoardUpdate, type WhiteboardElement } from "@pixeloffice/shared";
import { WhiteboardService } from "../../server/src/whiteboard/whiteboard.service";
import { WhiteboardDrawing } from "./whiteboard-drawing";
import { WhiteboardSession } from "./whiteboard-session";

const board = "Engineering";
const shape = (id: string, index: unknown, version = 1) => ({
  id, type: "rectangle", index, version, versionNonce: 10 + version,
  x: 30, y: 20, width: 80, height: 80, groupIds: [] as string[],
});
const red = shape("red", "a0"), blue = shape("blue", "a1"), gold = shape("gold", "a2");
const ids = (scene: WhiteboardElement[]) => scene.map(e => e.id);

describe("a deliberate insertion between equal layer keys", () => {
  const a = shape("A", "a0"), b = { ...shape("B", "a0"), customData: { label: "kept" } }, c = shape("C", "a2");
  const side = shape("D", "a3");
  const moved = shape("C", "a0V", 2);
  const repaired = { ...shape("B", "a1", 2), x: 900, customData: { label: "SDK defaults" } };
  const move = {
    order: ["A", "C", "B", "D"], moved: new Set(["C"]),
    repairs: new Map([["B", { source: b, applied: repaired }]]),
  };
  function drawing(rows: WhiteboardElement[]) {
    const d = new WhiteboardDrawing();
    for (const row of rows) d.seed(row);
    return d;
  }

  it("persists only the required boundary metadata with the move and keeps an unrelated edit", () => {
    const service = new WhiteboardService();
    service.commit(board, [a, b, c, side], true);
    const author = open(service), peer = open(service);
    const stroke = { ...side, x: 9, version: 2 };
    author.local([a, moved, stroke], move);
    const batch = author.take()!;
    const boundary = { ...b, index: "a1", version: 2, versionNonce: 12 };
    expect(batch).toHaveLength(3);
    expect(batch).toEqual(expect.arrayContaining([moved, boundary, stroke]));
    const result = service.commit(board, batch, true);
    author.reconcile(batch, result.canonical);
    peer.remote(result.applied);
    for (const d of [author, peer, open(service)]) expect(d.visible()).toEqual([a, moved, boundary, stroke]);
    author.local([a, moved, stroke], move);
    expect(author.take()).toBeUndefined();
  });

  it("uses the moved ID alone where its position within a tie is representable", () => {
    const right = { ...b, id: "Z" };
    const d = drawing([a, right, c, side]);
    d.local([a, moved, side], { ...move, order: ["A", "C", "Z", "D"],
      repairs: new Map([["Z", { source: right, applied: { ...repaired, id: "Z" } }]]) });
    expect(d.take()).toEqual([{ ...moved, index: "a0" }]);
    expect(ids(d.visible())).toEqual(["A", "C", "Z", "D"]);
  });

  it("leaves an unrelated legitimate intermediate key alone", () => {
    const d = drawing([a, b, c, side]);
    d.local([a, moved, side], { ...move, order: ["A", "B", "C", "D"] });
    expect(d.take()).toEqual([moved]);
    expect(d.visible()).toEqual([a, b, moved, side]);
  });

  it.each([{ ...b, version: 3 }, { ...b, version: 4, isDeleted: true },
    { ...b, type: "image" }, { ...b, fileId: "old" }])("keeps a stale or unsupported boundary intact", prior => {
    const d = drawing([a, prior, c, side]);
    const stroke = { ...side, x: 10, version: 2 };
    expect(d.local([a, moved, stroke], move)).toBe("blocked");
    expect(d.take()).toEqual([stroke]);
    expect(d.visible()).toContainEqual(c);
  });

  it("keeps the move together across a pending edit, a receipt and a large following paste", () => {
    const d = drawing([a, b, c, side]);
    const stroke = { ...side, version: 2 };
    d.local([stroke]);
    const first = d.take()!;
    d.local([a, moved, stroke], move);
    d.local(Array.from({ length: 2000 }, (_, i) => shape("other" + i, "a6")));
    expect(d.reconcile(first, [stroke])).toBe(false);
    const batch = d.take()!;
    expect(ids(batch)).toEqual(expect.arrayContaining(["B", "C"]));
    expect(d.take()?.length).toBeGreaterThan(0);
  });

  it("does not start a partial update when the boundary would exceed a batch", () => {
    const large = { ...b, customData: { label: "x".repeat(125_500) } };
    const d = drawing([a, large, c, side]);
    const pair = [moved, { ...side, version: 2, index: "a0W" }].map(e => ({ ...e, data: "x".repeat(75_000) }));
    expect(d.local([a, ...pair], { ...move, order: ["A", "C", "D", "B"], moved: new Set(["C", "D"]) })).toBe("blocked");
    expect(d.visible()).toEqual([a, large, c, side]);
    expect(d.take()).toBeUndefined();
  });
});

function open(service: WhiteboardService) {
  const drawing = new WhiteboardDrawing();
  for (const chunk of service.snapshot(board)) {
    for (const record of readBoardUpdate(chunk)) drawing.seed(record.element);
  }
  return drawing;
}

describe("whiteboard presentation order", () => {
  it("keeps an accepted layer move on the author, peer and reopen without rewriting other winners", () => {
    const service = new WhiteboardService();
    service.commit(board, [red, blue], true);
    const author = open(service), peer = open(service);
    function edit(next: WhiteboardElement, expected: WhiteboardElement[]) {
      author.local([...expected]);
      expect(author.visible()).toEqual(expected);
      const change = author.take()!;
      expect(change).toEqual([next]);
      const { applied, canonical } = service.commit(board, change, true);
      expect(author.reconcile(change, canonical)).toBe(false);
      peer.remote(applied);
      for (const drawing of [author, peer, open(service)]) {
        expect(drawing.visible()).toEqual(expected);
        drawing.local(drawing.visible());
        expect(drawing.take()).toBeUndefined();
      }
    }
    const front = shape("red", "a2", 2);
    edit(front, [blue, front]);
    const back = shape("red", "Zz", 3);
    edit(back, [back, blue]);
    expect(service.elements(board)).toEqual([back, blue]);
    expect(service.position(board).revision).toBe(3);
  });

  it("orders a moved group, retaining a newer optimistic move across a losing receipt", () => {
    const drawing = new WhiteboardDrawing();
    for (const item of [red, blue, gold]) drawing.seed(item);
    const moved = [shape("red", "a3", 2), shape("blue", "a4", 2)].map(e => ({ ...e, groupIds: ["pair"] }));
    drawing.local(moved);
    expect(drawing.visible()).toEqual([gold, ...moved]);
    const offered = drawing.take()!;
    const newer = shape("red", "Zy", 7);
    drawing.local([newer]);
    const accepted = shape("blue", "Zz", 4);
    expect(drawing.reconcile(offered, [shape("red", "a2", 4), accepted])).toBe(true);
    expect(drawing.visible()).toEqual([newer, accepted, gold]);
    expect(drawing.take()).toEqual([newer]);
    expect(offered).toEqual(moved);
    drawing.remote([{ id: "blue", version: 6, isDeleted: true }]);
    drawing.remote([blue]);
    expect(drawing.visible()).toEqual([newer, gold]);
  });

  it("uses ordinal comparisons for SDK indices and stable IDs rather than locale order", () => {
    const drawing = new WhiteboardDrawing();
    for (const item of [shape("x", "b00"), shape("z", "aA"), shape("a", "aA"), shape("Y", "aA"),
      shape("lower", "aa"), shape("zero", "a0"), shape("pre", "Zz"), shape("mid", "a0V")]) drawing.seed(item);
    expect(ids(drawing.visible())).toEqual(["pre", "zero", "mid", "Y", "a", "z", "lower", "x"]);
    expect(drawing.dirty).toBe(false);
  });

  it.each([undefined, null, "", "a", "?", "b0", "a_", "a00", "A" + "0".repeat(26), 5, {}, []])(
    "keeps a legacy index %j recoverable, stable across a move and independent of deletions", key => {
      const drawing = new WhiteboardDrawing();
      const legacy = shape("old", key);
      for (const item of [red, legacy, gold]) drawing.seed(item);
      expect(ids(drawing.visible())).toEqual(["red", "old", "gold"]);
      drawing.remote([shape("red", "a3", 2)]);
      expect(ids(drawing.visible())).toEqual(["old", "gold", "red"]);
      drawing.remote([{ id: "red", version: 3, isDeleted: true }]);
      expect(drawing.visible()).toEqual([{ ...legacy, index: "a1" }, gold]);
      expect(legacy.index).toBe(key);
      expect(drawing.take()).toBeUndefined();
    },
  );

  it("detaches local and restored nested objects, including an in-flight and a queued change", () => {
    const drawing = new WhiteboardDrawing();
    const candidate = { ...red, groupIds: ["original"] };
    drawing.local([candidate]);
    candidate.groupIds[0] = "outside";
    const input = drawing.visible();
    (input[0].groupIds as string[])[0] = "editor";
    const first = drawing.take()!;
    expect(first[0].groupIds).toEqual(["original"]);
    const next = { ...red, version: 2, index: "a4" };
    drawing.local([next]);
    next.index = "a5";
    expect(drawing.visible()[0].index).toBe("a4");
    expect(drawing.take()![0].index).toBe("a4");
    expect(first[0].index).toBe("a0");
  });

  it("presents the same ordered winners at mount, remote repaint and interrupted recovery", async () => {
    const address = { board, attemptId: 5, epoch: 1, revision: 3 };
    const editor = { ready: Promise.resolve(), updateScene: vi.fn(), destroy: vi.fn() };
    const factory = vi.fn((_initial: WhiteboardElement[], _change: (elements: WhiteboardElement[]) => void) => editor);
    const transport = { open: vi.fn(), confirm: vi.fn(), close: vi.fn(), clear: vi.fn(), update: vi.fn() };
    const session = new WhiteboardSession(board, transport, { load: async () => factory, show: vi.fn() }, address.attemptId);
    try {
      session.start();
      session.snapshot({ ...address, elements: [gold, blue, red], totalChunks: 1, chunkIndex: 0 });
      await Promise.resolve();
      await Promise.resolve();
      session.ready(address);
      expect(factory.mock.calls[0][0]).toEqual([red, blue, gold]);
      const front = shape("red", "a3", 4);
      session.update({ ...address, revision: 4, elements: [front] });
      session.update({ ...address, revision: 3, elements: [shape("red", "a0", 100)] });
      expect(editor.updateScene).toHaveBeenCalledTimes(1);
      expect(editor.updateScene).toHaveBeenCalledWith([blue, gold, front]);
      const optimistic = shape("blue", "a4", 5);
      factory.mock.calls[0][1]([gold, front, optimistic]);
      expect(session.hasLocalEdits).toBe(true);
      session.cleared({ ...address, epoch: 2, revision: 5 });
      expect(session.failed).toBe(true);
      expect(JSON.parse(session.exportScene()).elements).toEqual([gold, front, optimistic]);
      expect(transport.update).not.toHaveBeenCalled();
    } finally { session.close(true); }
  });
});
