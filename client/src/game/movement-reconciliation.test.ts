import { expect, it, vi } from "vitest";
import { PresenceState, buildDefaultBuilding, type PlayerSnapshot } from "@pixeloffice/shared";
import { TILE } from "./constants";
import { OfficeScene } from "./scene";

// Exercise the actual reconciliation methods with only the drawing surfaces
// and animation clock substituted; browser evidence is a separate gate.
vi.mock("phaser", () => ({ default: { Scene: class {} } }));

class Visual {
  displayWidth = 20;
  anims = { stop: vi.fn() };
  play = vi.fn();
  setFrame = vi.fn();
  setDepth = vi.fn();
  setPosition = vi.fn((x: number, y: number) => { this.x = x; this.y = y; });
  constructor(public x = 0, public y = 0) {}
}
const px = (tile: number) => tile * TILE + TILE / 2;
function snapshot(id: string, x: number, y: number): PlayerSnapshot {
  return {
    sessionId: id, userId: id, name: id, department: "Design", avatarId: "ruby",
    dir: "right", presence: PresenceState.AVAILABLE, source: "SYSTEM", floorId: "floor-2", x, y,
  };
}

it("a stationary authoritative stop settles an observer's interrupted interpolation on the confirmed tile", () => {
  const scene = new OfficeScene();
  const local = snapshot("observer", 43, 20), peer = snapshot("walker", 42, 20);
  scene.init({
    floor: buildDefaultBuilding().floors[2], self: local,
    cb: { onLocalMove: vi.fn(), onAreaChange: vi.fn() },
  });
  const tween = { stop: vi.fn() };
  const sprite = new Visual(px(42) - TILE / 2, px(20));
  const shadow = new Visual(), nameTag = new Visual(), badge = new Visual();
  const avatar = { snap: peer, walking: true, sprite, shadow, nameTag, badge,
    presence: peer.presence, stepTween: tween };
  scene["avatars"].set(peer.sessionId, avatar as never);

  // Its previous accepted walking target is already known, but the
  // observer's rendered sprite has not reached that tile yet.
  scene.apiMovePlayer(peer.sessionId, peer.x, peer.y, peer.dir, false);
  expect(avatar.snap).toMatchObject({ x: 42, y: 20, dir: "right" });
  expect(tween.stop).toHaveBeenCalledOnce();
  expect(avatar.stepTween).toBeUndefined();
  expect(avatar.walking).toBe(false);
  expect(sprite.setPosition).toHaveBeenCalledWith(px(42), px(20));
  expect(sprite.x).toBe(px(42));
  expect(shadow.setPosition).toHaveBeenCalledWith(px(42), px(20) + 5);
  expect(nameTag.x).toBe(px(42));
  expect(sprite.anims.stop).toHaveBeenCalledOnce();
});
