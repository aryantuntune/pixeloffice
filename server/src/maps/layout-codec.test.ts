import { describe, expect, it } from "vitest";
import {
  BuildingParseError, LAYOUT_LIMITS, buildDefaultBuilding, entryFloor, parseBuilding,
  parseBuildingDraft, serializeBuilding, validateLayout, type Building, type Floor,
} from "@pixeloffice/shared";

function seed(): Building {
  return serializeBuilding(buildDefaultBuilding());
}

function failure(value: unknown) {
  try {
    parseBuildingDraft(value);
  } catch (error) {
    if (error instanceof BuildingParseError) return error.errors[0];
    throw error;
  }
  throw new Error("Expected a structural error");
}

describe("layout drafts", () => {
  it("retains optional fields, layer order, labels and explicit seats without sharing nested references", () => {
    const original = seed();
    original.arrivalPolicy = "reception-first";
    original.entryFloorId = "ground";
    original.schemaVersion = 1;
    original.floors[0].collisionOnly = [{ x: 1, y: 2 }];
    original.floors[2].desks[0].seatX++;
    original.floors.reverse();
    const copy = parseBuildingDraft(original);
    const exported = serializeBuilding(copy);
    expect(exported).toEqual(original);
    const top = copy.floors[0];
    top.areas[0].name = "Edited";
    top.desks[0].seatX++;
    top.furniture[0].w++;
    top.portals[0].label = "Moved";
    top.walls.pop();
    top.anchors.Lounge[0].x++;
    top.solid[0][0] = !top.solid[0][0];
    copy.floors[2].collisionOnly![0].x++;
    expect(exported).toEqual(original);
  });

  it("allows unfinished routes and preserves a broken old seed until a repair is explicitly applied", () => {
    const old = seed();
    old.floors[2].anchors.Lounge[10] = { x: 39, y: 21 };
    old.floors[2].anchors.Reception[6] = { x: 34, y: 31 };
    old.floors[0].portals[0].toFloorId = "under-construction";
    expect(serializeBuilding(parseBuildingDraft(old))).toEqual(old);
    const issues = validateLayout(parseBuildingDraft(old));
    expect(issues).toContainEqual(expect.objectContaining({
      code: "PORTAL_TARGET_MISSING", floorId: "ground", path: "floors[0].portals[0]",
    }));
    expect(issues.filter((issue) => issue.code === "BAD_ANCHOR").map((issue) => issue.tile))
      .toEqual([{ x: 39, y: 21 }, { x: 34, y: 31 }]);
    expect(() => parseBuilding(old)).toThrow(/unknown floor/);
  });

  it("retains opaque Unicode IDs, surrounding spaces and both directions of a legacy lift", () => {
    const b = seed();
    b.id = "Main Office";
    const ids = new Map([["ground", "First Floor"], ["floor-1", "階 2"], ["floor-2", " Étage 3 "]]);
    for (const floor of b.floors) {
      floor.id = ids.get(floor.id)!;
      for (const portal of floor.portals) portal.toFloorId = ids.get(portal.toFloorId)!;
    }
    expect(serializeBuilding(parseBuildingDraft(b))).toEqual(b);
    expect(serializeBuilding(parseBuilding(b))).toEqual(b);
    b.entryFloorId = " Étage 3 ";
    expect(entryFloor(parseBuilding(b))?.id).toBe(" Étage 3 ");
    b.schemaVersion = 1;
    expect(serializeBuilding(parseBuilding(b))).toEqual(b);
  });

  it("allows a versioned draft without an entrance but blocks its use until the entrance is explicit", () => {
    const b = seed();
    b.schemaVersion = 1;
    expect(entryFloor(parseBuildingDraft(b))).toBeNull();
    expect(validateLayout(b).map((e) => e.code)).toEqual(["BAD_ENTRY"]);
    expect(() => parseBuilding(b)).toThrow(/entrance/);
    b.entryFloorId = "ground";
    expect(entryFloor(parseBuilding(b))?.id).toBe("ground");
  });

  it("resolves legacy entry by stable rich office ID, then index, and never guesses an explicit ID", () => {
    const b = seed();
    expect(entryFloor(b)?.id).toBe("floor-2");
    b.floors.pop();
    b.floors.reverse();
    expect(entryFloor(b)?.id).toBe("ground");
    b.entryFloorId = "floor-1";
    expect(entryFloor(b)?.id).toBe("floor-1");
    b.entryFloorId = "removed";
    expect(entryFloor(b)).toBeNull();
    expect(() => parseBuilding(b)).toThrow(/entrance/);
  });

  it.each([null, [], 4, "office", { id: "x", floors: [null] }, { id: "x", floors: [[]] }])(
    "rejects malformed envelopes as typed errors (%#)", (value) => {
      expect(failure(value)).toMatchObject({ severity: "error", path: expect.any(String) });
    },
  );

  it.each([
    ["spawn", null], ["spawn", { x: NaN, y: 1 }], ["spawn", { x: 0.25, y: 3 }],
    ["width", 129], ["name", "   "], ["height", 0], ["walls", [null]],
    ["walls", [{ x: -1, y: 0 }]], ["walls", [{ x: 1, y: Infinity }]],
    ["desks", [{ x: 2, y: 3, seatX: 3, seatY: 4, department: "unknown" }]],
    ["desks", [{ x: 47, y: 3, seatX: 3, seatY: 4, department: "HR" }]],
    ["areas", [{ x: 0, y: 0, w: 1, h: 0, name: "Office", type: "LOUNGE" }]],
    ["areas", [false]], ["portals", [{ x: 1, y: 2, kind: "unrecognized" }]],
    ["furniture", [{ kind: "rug", x: 1, y: 1, w: 48, h: 1, solid: false }]],
    ["furniture", [{ kind: "plant", x: 1, y: 1, w: 1, h: 1, solid: 0 }]],
    ["furniture", [{ kind: "unknown", x: 1, y: 1, w: 1, h: 1, solid: true }]],
    ["anchors", { Lounge: [undefined] }], ["anchors", []], ["collisionOnly", [1]],
  ] as const)("identifies malformed %s on its own floor (%#)", (field, value) => {
    const b = seed();
    Object.assign(b.floors[0], { [field]: value });
    const error = failure(b);
    expect(error.floorId).toBe("ground");
    expect(error.path).toContain("floors[0]." + field);
  });

  it("checks grid booleans, including missing cells", () => {
    const b = seed();
    delete b.floors[0].solid[4][2];
    expect(failure(b)).toMatchObject({ code: "BAD_GRID", path: "floors[0].solid[4][2]" });
  });

  it("rejects ambiguous names, invalid IDs, unknown schema and arrival policies", () => {
    const b = seed();
    expect(failure({ ...b, schemaVersion: 2 }).code).toBe("BAD_VERSION");
    expect(failure({ ...b, id: "x".repeat(121) }).code).toBe("BAD_ID");
    expect(failure({ ...b, id: "space\u0000reserved" }).code).toBe("BAD_ID");
    expect(failure({ ...b, arrivalPolicy: "teleport" }).path).toBe("arrivalPolicy");
    b.floors[0].areas[1].name = " reception ";
    expect(failure(b).code).toBe("DUP_AREA_NAME");
  });

  it("bounds tile, object, floor and total footprint work before publication", () => {
    const b = seed();
    const f = b.floors[0];
    expect(failure({ ...b, floors: Array(LAYOUT_LIMITS.floors + 1).fill(f) }).code).toBe("FLOOR_LIMIT");
    const large: Floor = {
      ...f, width: 128, height: 128, solid: Array(128).fill(Array(128).fill(false)),
    };
    const floors = Array.from({ length: 10 }, (_, i) => ({ ...large, id: "id-" + i, index: i }));
    expect(failure({ ...b, floors }).code).toBe("TILE_LIMIT");
    f.walls = Array(4000).fill({ x: 0, y: 0 });
    expect(failure(b).code).toBe("OBJECT_LIMIT");
    f.walls = [];
    f.furniture = Array(9).fill({ kind: "rug", x: 0, y: 0, w: f.width, h: f.height, solid: false });
    expect(failure(b).code).toBe("FOOTPRINT_LIMIT");
  });
});
