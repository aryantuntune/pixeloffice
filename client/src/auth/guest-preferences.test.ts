import { describe, expect, it } from "vitest";
import { loadPreferences, persistLoginProfile } from "./guest-preferences";

function fixture(value: unknown) {
  let raw = JSON.stringify(value);
  return {
    storage: () => ({ getItem: () => raw, setItem: (_: string, text: string) => { raw = text; } }),
    raw: () => raw,
  };
}
const member = { name: "Prior member", department: "HR", avatarId: "amber", token: "private" } as const;
const guest = { name: "Guest", department: "Design", avatarId: "slate" } as const;

describe("guest profile provenance", () => {
  it.each([undefined, 1, "2", 3])("ignores names and departments from version %s", version => {
    const f = fixture({ version, ...member, guest: member });
    expect(loadPreferences(f.storage)).toEqual({ avatarId: "amber" });
    persistLoginProfile(member, true, f.storage);
    expect(JSON.parse(f.raw())).toEqual({ version: 2, avatarId: "amber" });
  });

  it("retains proven guest choices independently of member edits and picks only allowed fields", () => {
    const f = fixture(member);
    const draft = { ...guest, token: "other" };
    persistLoginProfile(draft, false, f.storage);
    expect(loadPreferences(f.storage)).toEqual({ avatarId: "slate", guest: { name: "Guest", department: "Design" } });
    persistLoginProfile(member, true, f.storage);
    expect(JSON.parse(f.raw())).toEqual({ version: 2, avatarId: "amber", guest: { name: "Guest", department: "Design" } });
  });

  it("falls back cleanly on malformed records or blocked storage", () => {
    const blocked = (): Storage => { throw new Error("blocked"); };
    const fallback = loadPreferences(blocked);
    expect(fallback.guest).toBeUndefined();
    expect(loadPreferences(fixture({ version: 2, avatarId: 3, guest: { name: "Test", department: "invalid" } }).storage)).toEqual(fallback);
    expect(() => persistLoginProfile(guest, false, blocked)).not.toThrow();
  });
});
