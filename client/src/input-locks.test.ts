import { describe, expect, it, vi } from "vitest";
import { OfficeInputLocks } from "./input-locks";

describe("office keyboard capture", () => {
  it.each(["chat", "whiteboard", "game", "puzzle", "profile", "profileCard", "admin", "compactHud", "hudMenu", "desk", "places"] as const)("restores %s when Studio closes first", reason => {
    const input = { setInputLocked: vi.fn() };
    const locks = new OfficeInputLocks();
    locks.attach(input);
    locks.set(reason, true);
    locks.set("studio", true);
    locks.set("studio", false);
    expect(input.setInputLocked.mock.calls).toEqual([[false], [true]]);
    locks.set(reason, false);
    expect(input.setInputLocked).toHaveBeenLastCalledWith(false);
  });

  it("admits the desk from the self menu and preserves a later game's lock", () => {
    const locks = new OfficeInputLocks();
    const setInputLocked = vi.fn();
    locks.attach({ setInputLocked });
    locks.set("hudMenu", true);
    locks.set("compactHud", true);
    expect(locks.canOpenDesk).toBe(true);
    locks.set("desk", true);
    locks.set("hudMenu", false);
    locks.set("compactHud", false);
    locks.set("game", true);
    locks.set("desk", false);
    expect(locks.canOpenDesk).toBe(false);
    expect(setInputLocked.mock.calls).toEqual([[false], [true]]);
    locks.set("game", false);
    expect(setInputLocked.mock.calls).toEqual([[false], [true], [false]]);
  });

  it.each(["profile", "profileCard"] as const)("keeps the other profile lock when %s closes first", first => {
    const locks = new OfficeInputLocks();
    locks.set("profile", true);
    locks.set("profileCard", true);
    locks.set(first, false);
    expect(locks.locked).toBe(true);
    locks.set(first === "profile" ? "profileCard" : "profile", false);
    expect(locks.locked).toBe(false);
  });

  it("allows concurrent chat, board and game capture without a spurious unlock", () => {
    const locks = new OfficeInputLocks();
    locks.set("chat", true);
    locks.set("game", true);
    locks.set("whiteboard", true);
    locks.set("chat", false);
    locks.set("whiteboard", false);
    locks.set("whiteboard", false);
    expect(locks.locked).toBe(true);
    locks.set("game", false);
    expect(locks.locked).toBe(false);
  });

  it("keeps a puzzle locked as Team search releases focus", () => {
    const input = { setInputLocked: vi.fn() };
    const locks = new OfficeInputLocks();
    locks.attach(input);
    locks.set("teamFind", true);
    locks.set("puzzle", true);
    locks.set("teamFind", false);
    expect(input.setInputLocked.mock.calls).toEqual([[false], [true]]);
    locks.set("puzzle", false);
    expect(input.setInputLocked).toHaveBeenLastCalledWith(false);
  });

  it("applies only persistent Studio state to a replacement scene", () => {
    const previous = { setInputLocked: vi.fn() }, next = { setInputLocked: vi.fn() };
    const locks = new OfficeInputLocks();
    locks.attach(previous);
    locks.set("whiteboard", true);
    locks.set("profile", true);
    locks.set("studio", true);
    locks.detach();
    locks.attach(next);
    expect(next.setInputLocked).toHaveBeenCalledWith(true);
    locks.set("studio", false);
    expect(next.setInputLocked).toHaveBeenLastCalledWith(false);
    expect(previous.setInputLocked.mock.calls).toEqual([[false], [true]]);
    locks.detach();
    locks.set("studio", true);
    locks.set("studio", false);
    locks.attach(previous);
    expect(previous.setInputLocked).toHaveBeenLastCalledWith(false);
  });
});
