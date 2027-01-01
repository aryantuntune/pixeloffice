import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { measureEntries } from "../entry-budget";

function bundle() {
  const make = (fileName: string, module: string, imports: string[] = []) => ({
    fileName, isEntry: module === "index.html", facadeModuleId: module === "main.ts" ? null : "C:\\client\\src\\" + module,
    imports, modules: { ["C:\\client\\src\\" + module]: {} }, code: "× " + fileName,
  });
  const chunks = [
    make("a.js", "index.html", ["shared.js"]),
    make("b.js", "public-pages.ts", ["shared.js"]),
    make("c.js", "office-entry.ts", ["shared.js"]),
    make("d.js", "studio\\entry.ts", ["shared.js"]),
    make("e.js", "main.ts", ["shared.js", "room.js"]),
    make("shared.js", "common.ts", ["a.js"]),
    make("room.js", "net\\connection.ts"),
    make("board.js", "ui\\whiteboard-excalidraw.tsx"),
  ];
  return chunks;
}

describe("production JavaScript budgets", () => {
  it("follows the emitted graph, deduplicates cycles and leaves dynamic islands out", () => {
    const chunks = bundle();
    const result = measureEntries(chunks);
    expect(result.map(r => r.files)).toEqual([3, 3, 3, 5]);
    const code = [chunks[0], chunks[2], chunks[5]].map(c => c.code);
    expect(result[1]).toMatchObject({
      raw: Buffer.byteLength(code.join("")),
      gzip: code.reduce((sum, file) => sum + gzipSync(file).length, 0),
    });
  });

  it.each(["phaser", "colyseus.js", "livekit-client", "@excalidraw/excalidraw", "react-dom"])(
    "catches a transitive %s import even if merged into a shared file", name => {
      const chunks = bundle();
      chunks[5].modules["C:\\node_modules\\" + name + "\\dist\\entry.js"] = {};
      expect(() => measureEntries(chunks)).toThrow(/public loads/);
    },
  );

  it("allows sign-in portraits but keeps office floor and scene code out", () => {
    const chunks = bundle();
    chunks[2].modules["C:\\client\\src\\game\\avatar-art.ts"] = {};
    chunks[2].modules["C:\\client\\src\\game\\pixels.ts"] = {};
    expect(measureEntries(chunks)[1].files).toBe(3);
    chunks[2].modules["C:\\client\\src\\game\\floor-tiles.ts"] = {};
    expect(() => measureEntries(chunks)).toThrow(/sign-in loads/);
  });

  it("disallows a game dependency on sign-in and a board dependency on join", () => {
    const chunks = bundle();
    chunks[2].imports.push("room.js");
    expect(() => measureEntries(chunks)).toThrow(/sign-in loads/);
    chunks[2].imports.pop();
    chunks[6].imports.push("board.js");
    expect(() => measureEntries(chunks)).toThrow(/joined loads/);
  });

  it("fails on an incomplete graph or a missing stage rather than reporting zero cost", () => {
    expect(() => measureEntries([])).toThrow(/browser entry/);
    const chunks = bundle();
    chunks[1].imports.push("missing.js");
    expect(() => measureEntries(chunks)).toThrow(/missing\.js/);
    chunks.splice(1, 1);
    expect(() => measureEntries(chunks)).toThrow(/public-pages/);
  });

  it("checks both raw and compressed limits", () => {
    const chunks = bundle();
    chunks[1].code = "a".repeat(56_000);
    expect(() => measureEntries(chunks)).toThrow(/public over budget/);
    chunks[1].code = Array.from({ length: 10_000 }, (_, i) => (i * i).toString(36).padStart(5, "0")).join("");
    expect(Buffer.byteLength(chunks[1].code)).toBeLessThan(55_000);
    expect(gzipSync(chunks[1].code).length).toBeGreaterThan(22_000);
    expect(() => measureEntries(chunks)).toThrow(/public over budget/);
  });
});
