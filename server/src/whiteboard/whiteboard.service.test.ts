import { describe, it, expect } from "vitest";
import { WhiteboardService, WB_MAX_ELEMENTS } from "./whiteboard.service";
import type { WhiteboardElement } from "@pixeloffice/shared";

const el = (id: string, version = 1, extra: Partial<WhiteboardElement> = {}): WhiteboardElement => ({
  id,
  version,
  type: "rectangle",
  ...extra,
});

describe("WhiteboardService", () => {
  it("starts every board empty", () => {
    const wb = new WhiteboardService();
    expect(wb.elements("Engineering")).toEqual([]);
  });

  it("stores and returns elements per board in insertion order", () => {
    const wb = new WhiteboardService();
    wb.applyElements("Engineering", [el("a"), el("b")]);
    expect(wb.elements("Engineering").map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("keeps boards isolated from each other", () => {
    const wb = new WhiteboardService();
    wb.applyElements("Engineering", [el("eng")]);
    wb.applyElements("Design", [el("des")]);
    expect(wb.elements("Engineering").map((e) => e.id)).toEqual(["eng"]);
    expect(wb.elements("Design").map((e) => e.id)).toEqual(["des"]);
  });

  it("keeps the newer version of an element and reports it as applied", () => {
    const wb = new WhiteboardService();
    wb.applyElements("Engineering", [el("a", 1)]);
    const applied = wb.applyElements("Engineering", [el("a", 2, { type: "ellipse" })]);
    expect(applied.map((e) => e.id)).toEqual(["a"]);
    expect(wb.elements("Engineering")).toHaveLength(1);
    expect(wb.elements("Engineering")[0].version).toBe(2);
    expect(wb.elements("Engineering")[0].type).toBe("ellipse");
  });

  it("drops a stale (older or equal) version and reports nothing applied", () => {
    const wb = new WhiteboardService();
    wb.applyElements("Engineering", [el("a", 5)]);
    const applied = wb.applyElements("Engineering", [el("a", 3)]);
    expect(applied).toEqual([]);
    expect(wb.elements("Engineering")[0].version).toBe(5);
  });

  it("breaks version ties by versionNonce (last-writer-wins)", () => {
    const wb = new WhiteboardService();
    wb.applyElements("Engineering", [el("a", 1, { versionNonce: 10 })]);
    const win = wb.applyElements("Engineering", [el("a", 1, { versionNonce: 20 })]);
    expect(win).toHaveLength(1);
    const lose = wb.applyElements("Engineering", [el("a", 1, { versionNonce: 5 })]);
    expect(lose).toEqual([]);
    expect(wb.elements("Engineering")[0].versionNonce).toBe(20);
  });

  it("clear() wipes only the named board", () => {
    const wb = new WhiteboardService();
    wb.applyElements("Engineering", [el("eng")]);
    wb.applyElements("Design", [el("des")]);
    wb.clear("Engineering");
    expect(wb.elements("Engineering")).toEqual([]);
    expect(wb.elements("Design").map((e) => e.id)).toEqual(["des"]);
  });

  it("returns defensive copies (mutating the result never affects the store)", () => {
    const wb = new WhiteboardService();
    wb.applyElements("Engineering", [el("a")]);
    const got = wb.elements("Engineering");
    got[0].version = 999;
    got.push(el("z"));
    expect(wb.elements("Engineering")).toHaveLength(1);
    expect(wb.elements("Engineering")[0].version).toBe(1);
  });

  it("deeply detaches input, results and snapshots, including nested points", () => {
    const wb = new WhiteboardService();
    const points = [[1, 2], [3, 4]];
    const [applied] = wb.applyElements("Design", [el("line", 1, { points })]);
    points[0][0] = 99;
    for (const result of [applied, wb.elements("Design")[0], wb.snapshot("Design")[0][0]]) {
      expect(result.points).toEqual([[1, 2], [3, 4]]);
      (result.points as number[][])[1][1] = 99;
    }
    expect(wb.elements("Design")[0].points).toEqual([[1, 2], [3, 4]]);
  });

  it("rejects a malformed loser without changing any winner", () => {
    const wb = new WhiteboardService();
    wb.applyElements("HR", [el("a", 3)]);
    expect(() => wb.applyElements("HR", [el("b"), el("a", 2, { y: NaN })])).toThrow("invalid");
    expect(wb.elements("HR")).toEqual([el("a", 3)]);
  });

  it("budgets the net delta of final winners, even with duplicate IDs and ties", () => {
    const wb = new WhiteboardService(533); // 402-byte winner + 131-byte reserved record
    const large = { text: "z".repeat(300) };
    wb.applyElements("Design", [el("a"), el("b", 1, large)]);
    const win = el("a", 2, { ...large, versionNonce: 91 });
    expect(wb.applyElements("Design", [
      el("a", 2, { versionNonce: 90 }), el("b", 3, large), win, el("b", 4), el("a", 1),
    ])).toEqual([win, el("b", 4)]);
    expect(() => wb.applyElements("Design", [el("a", 3, large), el("b", 5, large)])).toThrow("capacity");
    expect(wb.elements("Design")).toEqual([win, el("b", 4)]);
  });

  it("allows deletion on a byte-full board and keeps only the version floor", () => {
    const wb = new WhiteboardService(131);
    wb.applyElements("HR", [el("a")]);
    expect(() => wb.applyElements("HR", [el("b")])).toThrow("capacity");
    const deleted = el("a", 8, { isDeleted: true, versionNonce: 5, text: "private".repeat(100) });
    expect(wb.applyElements("HR", [deleted])).toEqual([{ id: "a", version: 8, versionNonce: 5, isDeleted: true }]);
    expect(wb.applyElements("HR", [el("a", 7), el("a", 8, { versionNonce: 4 })])).toEqual([]);
    expect(wb.applyElements("HR", [el("a", 9)])).toEqual([el("a", 9)]);
  });

  it("never evicts a live shape or a tombstone at the record cap", () => {
    const wb = new WhiteboardService();
    expect(wb.snapshot("Engineering")).toEqual([[]]);
    for (let i = 0; i < WB_MAX_ELEMENTS; i += 500) {
      wb.applyElements("Engineering", Array.from({ length: 500 }, (_, j) => el("live" + (i + j))));
    }
    expect(wb.snapshot("Engineering").map(chunk => chunk.length)).toEqual(Array(20).fill(400));
    expect(() => wb.applyElements("Engineering", [el("live3", 2), el("extra")])).toThrow("capacity");
    expect(wb.elements("Engineering")[3].version).toBe(1);
    wb.applyElements("Engineering", [el("live3", 4, { isDeleted: true })]);
    expect(() => wb.applyElements("Engineering", [el("extra")])).toThrow("capacity");
    expect(wb.applyElements("Engineering", [el("live3", 3)])).toEqual([]);
    wb.clear("Engineering");
    expect(wb.applyElements("Engineering", [el("extra")])).toEqual([el("extra")]);
  });
});
