import { describe, expect, it } from "vitest";
import {
  DefaultSsidFloorResolver,
  createSsidFloorResolver,
  parseSsidFloorMap,
} from "./ssid-floor";

const EXAMPLE = "KALVIUMGF=ground,KALVIUM1F=floor-1,KALVIUM2F=floor-2";

describe("parseSsidFloorMap", () => {
  it("has no default organization or mapping", () => {
    for (const raw of [undefined, "", "  ", "invalid"]) {
      const resolver = createSsidFloorResolver({ SSID_FLOOR_MAP: raw });
      expect(resolver.enabled()).toBe(false);
      expect(resolver.ssidToFloorId("KALVIUMGF")).toBeNull();
    }
  });

  it("lowercases the needle and preserves declaration order", () => {
    const rules = parseSsidFloorMap("AAA=floor-1,bbb=floor-2");
    expect(rules.map((r) => r.needle)).toEqual(["aaa", "bbb"]);
    expect(rules.map((r) => r.floorId)).toEqual(["floor-1", "floor-2"]);
  });

  it("drops garbage rules (no '=', empty needle, empty floor)", () => {
    const rules = parseSsidFloorMap("nofloor,=floor-1,abc=,xyz=floor-9");
    expect(rules).toEqual([{ needle: "xyz", floorId: "floor-9" }]);
  });
});

describe("DefaultSsidFloorResolver — explicit legacy example", () => {
  const r = new DefaultSsidFloorResolver(EXAMPLE);

  it("maps the GF/1F/2F substrings to the right floors", () => {
    expect(r.ssidToFloorId("KALVIUMGF")).toBe("ground");
    expect(r.ssidToFloorId("KALVIUM1F")).toBe("floor-1");
    expect(r.ssidToFloorId("KALVIUM2F")).toBe("floor-2");
  });

  it("is case-insensitive", () => {
    expect(r.ssidToFloorId("kalviumgf")).toBe("ground");
    expect(r.ssidToFloorId("Kalvium1f")).toBe("floor-1");
    expect(r.ssidToFloorId("kAlViUm2F")).toBe("floor-2");
  });

  it("tolerates band suffixes and prefixes (substring match)", () => {
    expect(r.ssidToFloorId("Hustle@KALVIUM2F5G")).toBe("floor-2");
    expect(r.ssidToFloorId("Hustle@KALVIUM2F2.4G")).toBe("floor-2");
    expect(r.ssidToFloorId("KALVIUM1F-5GHz")).toBe("floor-1");
    expect(r.ssidToFloorId("  KALVIUMGF_guest  ")).toBe("ground");
  });

  it("returns null for unknown / empty / non-string SSIDs", () => {
    expect(r.ssidToFloorId("SomeOtherWiFi")).toBeNull();
    expect(r.ssidToFloorId("")).toBeNull();
    expect(r.ssidToFloorId("   ")).toBeNull();
    expect(r.ssidToFloorId(undefined)).toBeNull();
    expect(r.ssidToFloorId(123 as unknown as string)).toBeNull();
  });

  it("is enabled with three rules", () => {
    expect(r.enabled()).toBe(true);
    expect(r.ruleCount()).toBe(3);
  });
});

describe("DefaultSsidFloorResolver — custom map + first-match-wins", () => {
  it("honors a custom SSID_FLOOR_MAP", () => {
    const r = new DefaultSsidFloorResolver("ACME-LOBBY=ground,ACME-LAB=floor-1");
    expect(r.ssidToFloorId("ACME-LAB-5G")).toBe("floor-1");
    expect(r.ssidToFloorId("ACME-LOBBY")).toBe("ground");
    expect(r.ssidToFloorId("KALVIUM2F")).toBeNull(); // default no longer applies
  });

  it("returns the FIRST matching rule when several substrings match", () => {
    // "office" appears in both SSIDs; first declared rule wins.
    const r = new DefaultSsidFloorResolver("office=ground,office-2f=floor-2");
    expect(r.ssidToFloorId("office-2f")).toBe("ground");
  });
});

it("does not permanently filter rules based on the building that happened to be active at startup", () => {
  const resolver = createSsidFloorResolver({ SSID_FLOOR_MAP: "level-9=upper" });
  expect(resolver.ssidToFloorId("level-9")).toBe("upper");
});
