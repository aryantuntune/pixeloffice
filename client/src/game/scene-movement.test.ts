import { describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, deriveCollision, PresenceState, type Direction, type PlayerSnapshot } from "@pixeloffice/shared";
import type { DisplayFloor } from "../floor-display";
import { TILE } from "./constants";
import { SEATED_FRAME, animKey, frameIndex } from "./textures";
import { chairTiles } from "./chair-poses";
import { furniturePlan } from "./furniture-plan";

// Exercise the actual OfficeScene input/collision/remote update methods with
// only the rendering clock, keyboard state and drawing surfaces substituted.
// A real Chromium/Colyseus fixture separately checks the transport and pixels.
vi.mock("phaser", () => ({ default: { Scene: class {} } }));
import { OfficeScene } from "./scene";

class Visual {
  x: number;
  y: number;
  displayWidth = 20;
  setVisible = vi.fn();
  anims = { stop: vi.fn() };
  play = vi.fn();
  setFrame = vi.fn();
  setTexture = vi.fn();
  update = vi.fn();
  setDepth = vi.fn();
  destroy = vi.fn();
  setPosition = vi.fn((x: number, y: number) => { this.x = x; this.y = y; });
  constructor(x = 0, y = 0) { this.x = x; this.y = y; }
}

interface TweenInput {
  targets: Visual;
  x: number;
  y: number;
  onUpdate(): void;
  onComplete(): void;
}
class Tween {
  cancelled = false;
  stop = vi.fn(() => { this.cancelled = true; });
  constructor(readonly input: TweenInput) {}
  halfway() {
    if (this.cancelled) return;
    this.input.targets.setPosition((this.input.targets.x + this.input.x) / 2,
      (this.input.targets.y + this.input.y) / 2);
    this.input.onUpdate();
  }
  finish() {
    if (this.cancelled) return;
    this.input.targets.setPosition(this.input.x, this.input.y);
    this.input.onUpdate();
    this.input.onComplete();
  }
  lateComplete() { this.input.onComplete(); }
}

const snapshot: PlayerSnapshot = {
  sessionId: "self", userId: "synthetic", name: "Fixture", department: "Engineering",
  avatarId: "ruby", x: 2, y: 2, dir: "down", presence: PresenceState.AVAILABLE,
  source: "SYSTEM", floorId: "fixture",
};
const atPixel = (v: number) => v * TILE + TILE / 2;
function avatar(player: PlayerSnapshot) {
  return { snap: { ...player }, sprite: new Visual(atPixel(player.x), atPixel(player.y)),
    shadow: new Visual(), nameTag: new Visual(), badge: new Visual(), badgeBg: new Visual(),
    badgeIcon: new Visual(), presence: player.presence, walking: false, pose: "standing" as const,
    stepTween: undefined as Tween | undefined };
}
type Wire = [number, number, Direction, boolean];
function fixture(start = snapshot, layout?: DisplayFloor, placedGames = false) {
  const floor: DisplayFloor = layout ?? {
    id: "fixture", name: "Fixture", width: 8, height: 8, areas: [], desks: [], furniture: [],
    walls: [], solid: Array.from({ length: 8 }, () => Array<boolean>(8).fill(false)),
    anchors: {}, spawn: { x: 2, y: 2 }, portals: [],
  };
  const local = avatar(start);
  const roster = new Map([[start.sessionId, local]]);
  const moves: Wire[] = [], tweens: Tween[] = [];
  const scene = new OfficeScene();
  const events = { emit: vi.fn() };
  const callbacks = {
    onLocalMove: vi.fn((...args: Wire) => { moves.push(args); }),
    onAreaChange: vi.fn(), onInteractPrompt: vi.fn(), onPathOccupied: vi.fn(),
  };
  scene.init({ self: start, floor, cb: callbacks, placedGames });
  const key = () => ({
    isDown: false, repeats: 0, originalEvent: { target: null }, off: vi.fn(),
    reset() { this.isDown = false; this.repeats = 0; },
  });
  const keys = () => ({ up: key(), down: key(), left: key(), right: key() });
  const cursors = keys(), wasd = keys(), keyE = key();
  const resetKeys = vi.fn(() => {
    for (const k of [...Object.values(cursors), ...Object.values(wasd), keyE]) k.reset();
  });
  const add = vi.fn((value: TweenInput) => {
    const tween = new Tween(value);
    tweens.push(tween);
    return tween;
  });
  Object.assign(scene, { avatars: roster, cursors, wasd, keyE, reducedMotion: true,
    tweens: { add }, input: { keyboard: { resetKeys } }, game: { events } });
  // Key events from both keyboard layouts call the same production listener.
  // The old scene has no event hook; retaining the real polling path lets
  // this identical regression demonstrate the old display-rate flood too.
  const observe = () => (scene as unknown as { observeMovementKeys?: () => void }).observeMovementKeys?.();
  const press = (dir: Direction, alternate = false) => {
    (alternate ? wasd : cursors)[dir].isDown = true;
    observe();
  };
  const release = (dir: Direction, alternate = false) => {
    (alternate ? wasd : cursors)[dir].isDown = false;
    observe();
  };
  const tapE = () => {
    keyE.isDown = true;
    keyE.repeats = 1;
    scene["pressInteraction"]();
    keyE.isDown = false;
  };
  const remote = (x: number, y: number) => {
    const other = avatar({ ...start, sessionId: "other", userId: "fixture-other", x, y });
    roster.set("other", other);
    return other;
  };
  return { scene, floor, roster, local, moves, callbacks, tweens, cursors, wasd,
    press, release, events, tapE, remote, resetKeys };
}

describe("OfficeScene stock client output and pose lifecycle", () => {
  it("shows a hidden obstacle once per hold, then retires it when the aisle clears", () => {
    const f = fixture(), bot = f.remote(2, 3);
    bot.snap.isNpc = true;
    f.scene.apiSetNpcVisibility(false);
    expect(bot.sprite.setVisible).toHaveBeenCalledWith(false);
    f.press("down");
    for (let i = 0; i < 432; i++) f.scene.update();
    f.press("down", true); f.release("down"); f.scene.update();
    expect(f.callbacks.onPathOccupied.mock.calls).toEqual([[true]]);
    expect(f.moves).toEqual([[2, 2, "down", false]]);
    expect(f.local.snap).toMatchObject({ x: 2, y: 2 });
    f.scene.apiMovePlayer("other", 3, 3, "right", true);
    f.scene.update();
    expect(f.callbacks.onPathOccupied.mock.calls).toEqual([[true], [false]]);
    expect(f.moves).toEqual([[2, 2, "down", false], [2, 3, "down", true]]);
  });

  it.each(["release", "turn", "lock", "floor", "correction", "remove", "show", "interact"] as const)(
    "clears the hidden obstruction on %s without duplicating a stop", reason => {
      const f = fixture();
      f.remote(2, 3).snap.isNpc = true;
      f.scene.apiSetNpcVisibility(false);
      f.press("down"); f.scene.update();
      if (reason === "release") f.release("down");
      if (reason === "turn") f.press("up");
      if (reason === "lock") f.scene.setInputLocked(true);
      if (reason === "floor") f.scene.setFloorPending(true);
      if (reason === "correction") f.scene.apiTeleportPlayer("self", 2, 2);
      if (reason === "remove") { f.scene.apiRemovePlayer("other"); f.scene.update(); }
      if (reason === "show") {
        f.scene.apiSetNpcVisibility(true); f.scene.update();
        f.scene.apiSetNpcVisibility(false); f.scene.update();
      }
      if (reason === "interact") { f.tapE(); f.scene.update(); f.scene.update(); }
      expect(f.callbacks.onPathOccupied.mock.calls).toEqual([[true], [false]]);
      expect(f.moves.filter(m => !m[3])).toEqual([[2, 2, "down", false]]);
      expect(f.moves.filter(m => m[3])).toHaveLength(reason === "remove" ? 1 : 0);
    },
  );

  it("clears the cue if a coworker takes the tile without an empty frame", () => {
    const f = fixture();
    f.remote(2, 3).snap.isNpc = true;
    f.scene.apiSetNpcVisibility(false);
    f.press("down"); f.scene.update();
    f.scene.apiRemovePlayer("other");
    f.remote(2, 3);
    f.scene.update(); f.scene.update();
    expect(f.callbacks.onPathOccupied.mock.calls).toEqual([[true], [false]]);
    expect(f.moves).toEqual([[2, 2, "down", false]]);
  });

  it.each(["wall", "visible bot", "coworker"])("keeps the ordinary blocked turn quiet for a %s", kind => {
    const f = fixture();
    f.remote(2, 3).snap.isNpc = kind !== "coworker";
    if (kind === "wall") f.floor.solid[3][2] = true;
    f.scene.apiSetNpcVisibility(kind === "visible bot");
    f.press("down"); f.scene.update(); f.scene.update();
    expect(f.callbacks.onPathOccupied).not.toHaveBeenCalled();
    expect(f.moves).toEqual([[2, 2, "down", false]]);
  });

  for (const fps of [30, 60, 120, 144]) {
    for (const obstacle of ["solid", "occupied"] as const) {
      it("one stopped wire/pose for a " + fps + " Hz " + obstacle + " hold", () => {
        const f = fixture();
        if (obstacle === "solid") f.floor.solid[3][2] = true;
        else f.remote(2, 3);
        f.press("down");
        for (let i = 0; i < fps * 3; i++) f.scene.update();
        expect(f.moves).toEqual([[2, 2, "down", false]]);
        expect(f.local.sprite.anims.stop).toHaveBeenCalledOnce();
        expect(f.tweens).toHaveLength(0);
        expect(f.events.emit).not.toHaveBeenCalled();
        // A destination can become walkable while the same key is held.
        if (obstacle === "solid") f.floor.solid[3][2] = false;
        else f.scene.apiRemovePlayer("other");
        f.scene.update();
        expect(f.moves.at(-1)).toEqual([2, 3, "down", true]);
        expect(f.tweens).toHaveLength(1);
        f.floor.solid[4][2] = true;
        f.tweens[0].finish();
        for (let i = 0; i < fps; i++) f.scene.update();
        expect(f.moves).toEqual([[2, 2, "down", false], [2, 3, "down", true], [2, 3, "down", false]]);
        expect(f.local.sprite.x).toBe(atPixel(2));
        expect(f.local.sprite.y).toBe(atPixel(3));
        expect(f.local.sprite.anims.stop).toHaveBeenCalledTimes(2);
        expect(f.local.walking).toBe(false);
      });
    }
  }

  it("counts release/re-press between frames, not duplicate alternate keys", () => {
    const f = fixture();
    f.floor.solid[3][2] = true;
    f.floor.solid[2][1] = true;
    f.press("down"); f.scene.update();
    f.press("down", true); f.release("down"); f.scene.update();
    expect(f.moves).toEqual([[2, 2, "down", false]]);
    // Neither intervening key transition has a render frame.
    f.release("down", true); f.press("down"); f.scene.update();
    expect(f.moves).toEqual([[2, 2, "down", false], [2, 2, "down", false]]);
    f.release("down"); f.press("left"); f.scene.update();
    f.release("left"); f.press("down"); f.scene.update();
    expect(f.moves.slice(-2)).toEqual([[2, 2, "left", false], [2, 2, "down", false]]);
  });

  it("settles a release after completion, before the next update, and never duplicates it", () => {
    const f = fixture();
    f.press("right"); f.scene.update();
    f.tweens[0].finish(); // direction deliberately still held
    expect(f.moves).toEqual([[3, 2, "right", true]]);
    f.release("right"); // no render needed to settle the exact tile
    expect(f.moves).toEqual([[3, 2, "right", true], [3, 2, "right", false]]);
    f.scene.update(); f.scene.update();
    expect(f.moves).toHaveLength(2);
    f.press("right"); f.scene.update();
    f.release("right"); // release mid-tween: no premature stop
    expect(f.moves.at(-1)).toEqual([4, 2, "right", true]);
    f.tweens[1].finish();
    expect(f.moves.at(-1)).toEqual([4, 2, "right", false]);
  });

  it("settles a committed letter step once and leaves the walking buttons in control", () => {
    const f = fixture();
    f.press("right", true);
    f.scene.update();
    f.scene.apiSetOfficeShortcuts(false);
    expect(f.moves).toEqual([[3, 2, "right", true]]);
    f.tweens[0].finish();
    f.scene.update();
    expect(f.moves).toEqual([[3, 2, "right", true], [3, 2, "right", false]]);
    const release = vi.fn();
    expect(f.scene.walk.press(1, "down", release)).toBe(true);
    f.press("left", true);
    f.scene.update();
    expect(f.moves.at(-1)).toEqual([3, 3, "down", true]);
    f.scene.apiSetOfficeShortcuts(true);
    expect(release).not.toHaveBeenCalled();
    f.scene.walk.release(1);
    f.tweens[1].finish();
    f.scene.update();
    expect(release).toHaveBeenCalledOnce();
    expect(f.moves.at(-1)).toEqual([3, 3, "down", false]);
    expect(f.moves).toHaveLength(4);
  });

  it("polling also settles a release at the tween boundary without a key event", () => {
    const f = fixture();
    f.press("right"); f.scene.update(); f.tweens[0].finish();
    f.cursors.right.isDown = false; // focus/keyboard framework reset
    f.scene.update();
    expect(f.moves).toEqual([[3, 2, "right", true], [3, 2, "right", false]]);
  });

  it("commits each contiguous real step, then settles on UI lock without replay", () => {
    const f = fixture();
    f.press("right"); f.scene.update(); f.tweens[0].finish();
    f.scene.update(); f.tweens[1].finish();
    expect(f.moves).toEqual([[3, 2, "right", true], [4, 2, "right", true]]);
    f.scene.setInputLocked(true);
    expect(f.moves.at(-1)).toEqual([4, 2, "right", false]);
    f.scene.update(); f.scene.setInputLocked(false); f.scene.update();
    expect(f.moves).toHaveLength(3);
    f.press("right"); f.scene.update();
    f.scene.setInputLocked(true);
    expect(f.moves.at(-1)).toEqual([5, 2, "right", true]);
    f.tweens[2].finish();
    expect(f.moves.at(-1)).toEqual([5, 2, "right", false]);
    f.scene.setInputLocked(false); f.scene.update();
    expect(f.moves).toHaveLength(5);
  });

  it("explicit interaction settles a previously committed step before any further move", () => {
    const f = fixture();
    f.press("right"); f.scene.update(); f.tweens[0].finish();
    f.tapE();
    f.scene.update(); // no station in this fixture
    expect(f.moves).toEqual([[3, 2, "right", true], [3, 2, "right", false]]);
    expect(f.events.emit).not.toHaveBeenCalled();
  });

  it.each([
    ["Engineering", 13, 13, "up", 13, 12, "whiteboard-interact"],
    ["lounge:tic-tac-toe", 43, 15, "right", 44, 15, "lounge-game-interact"],
  ] as const)("settles the arriving step before dispatching one quick E tap to %s", (id, x, y, dir, tx, ty, event) => {
    const floor = buildDefaultBuilding().floors[2];
    const f = fixture({ ...snapshot, floorId: floor.id, x, y }, floor);
    f.press(dir);
    f.scene.update();
    f.tweens[0].finish();
    expect(f.moves).toEqual([[tx, ty, dir, true]]);

    // Release E before rendering while the direction is still down.
    f.tapE();
    expect(f.events.emit).not.toHaveBeenCalled();
    f.scene.update();
    f.release(dir);
    f.scene.update();
    expect(f.moves).toEqual([[tx, ty, dir, true], [tx, ty, dir, false]]);
    expect(f.events.emit.mock.calls).toEqual([[event, id]]);
    expect(f.callbacks.onLocalMove.mock.invocationCallOrder[1]).toBeLessThan(f.events.emit.mock.invocationCallOrder[0]);
  });

  it("drops old input and terminal wire state on pending floor, correction and replaced avatar", () => {
    const f = fixture();
    f.press("right"); f.scene.update();
    f.scene.setFloorPending(true);
    f.tweens[0].finish();
    expect(f.moves).toEqual([[3, 2, "right", true]]);
    f.scene.setFloorPending(false); f.scene.update();
    expect(f.moves).toHaveLength(1);
    f.press("right"); f.scene.update();
    const old = f.tweens[1];
    old.halfway();
    f.scene.apiTeleportPlayer("self", 3, 2);
    expect(old.stop).toHaveBeenCalledOnce();
    expect(f.local.sprite.x).toBe(atPixel(3));
    f.scene.update();
    expect(f.moves.at(-1)).toEqual([4, 2, "right", true]);
    f.press("right"); f.scene.update();
    const current = f.tweens[2];
    // Defensive callback fence for correction/replacement; no stale stop
    // or clearing the new tween even if a retired renderer completion fires.
    old.lateComplete();
    expect(f.local.stepTween).toBe(current);
    expect(f.local.walking).toBe(true);
    f.scene.apiRemovePlayer("self");
    current.lateComplete();
    expect(f.moves).toEqual([[3, 2, "right", true], [4, 2, "right", true], [4, 2, "right", true]]);
  });

  it("lets E open a chooser without joining and dispatches only the selected current table", () => {
    const floor = structuredClone(buildDefaultBuilding().floors[2]);
    const cabinet = { ...floor.furniture.find(f => f.kind === "arcade-cabinet")!, x: 36, y: 21 };
    floor.furniture.push(cabinet);
    floor.solid = deriveCollision(floor);
    const f = fixture({ ...snapshot, floorId: floor.id, x: 37, y: 21 }, floor, true);
    const select = vi.fn();
    f.scene["cb"].onTableChoices = select;
    f.scene["cb"].stationShortcut = offer => offer;
    f.scene.setFloorPending(false);
    const offer = f.callbacks.onInteractPrompt.mock.lastCall![2];
    f.tapE();
    f.scene.update();
    expect(select).toHaveBeenCalledWith(offer);
    expect(f.events.emit).not.toHaveBeenCalled();
    f.scene.queueInteraction({ ...offer.choices[1] });
    f.scene.update();
    expect(f.events.emit).not.toHaveBeenCalled();
    f.scene.queueInteraction(offer.choices[1]);
    f.scene.update();
    expect(f.events.emit.mock.calls).toEqual([["lounge-game-interact", offer.choices[1].gameId]]);
    f.scene.apiTeleportPlayer("self", 37, 21);
    f.scene.queueInteraction(offer.choices[1]);
    f.scene.update();
    expect(f.events.emit).toHaveBeenCalledOnce();
    f.scene["cb"].stationShortcut = current => current.choices[0];
    f.tapE();
    f.scene.update();
    expect(f.events.emit).toHaveBeenLastCalledWith("lounge-game-interact", "lounge:ping-pong");
  });

  it("checks presentation availability both when E is pressed and when the queued action settles", () => {
    const floor = buildDefaultBuilding().floors[2];
    const f = fixture({ ...snapshot, floorId: floor.id, x: 37, y: 20 }, floor);
    let available = false;
    f.scene["cb"].canActivateStation = () => available;
    f.scene.setFloorPending(false);
    f.tapE();
    available = true;
    f.scene.update();
    f.scene.queueInteraction(f.callbacks.onInteractPrompt.mock.lastCall![2]);
    available = false;
    f.scene.update();
    expect(f.events.emit).not.toHaveBeenCalled();
    available = true;
    f.tapE();
    f.scene.update();
    expect(f.events.emit.mock.calls).toEqual([["lounge-game-interact", "lounge:ping-pong"]]);
  });

  it.each([{ x: 13, y: 12 }, { x: 37, y: 20 }])(
    "keeps a native station activation across shortcut changes at $x,$y",
    point => {
      const floor = buildDefaultBuilding().floors[2];
      const f = fixture({ ...snapshot, floorId: floor.id, ...point }, floor);
      f.scene.setFloorPending(false);
      const action = f.callbacks.onInteractPrompt.mock.lastCall![2];
      f.scene.queueInteraction(action);
      f.scene.apiSetOfficeShortcuts(false);
      f.scene.update();
      expect(f.events.emit).toHaveBeenCalledOnce();
      f.scene.queueInteraction(action);
      f.scene.apiSetOfficeShortcuts(true);
      f.scene.update();
      // The board can reopen. The pending table request still owns its retry window.
      expect(f.events.emit).toHaveBeenCalledTimes("department" in action ? 2 : 1);
    },
  );

  it("coalesces E and native entry until this table answers or a deliberate retry is due", () => {
    const floor = buildDefaultBuilding().floors[2];
    const f = fixture({ ...snapshot, floorId: floor.id, x: 37, y: 20 }, floor);
    const now = vi.spyOn(performance, "now").mockReturnValue(100);
    try {
      f.scene.setFloorPending(false);
      const action = f.callbacks.onInteractPrompt.mock.lastCall![2];
      f.scene.queueInteraction({ ...action });
      f.scene.update();
      expect(f.events.emit).not.toHaveBeenCalled();
      f.scene.queueInteraction(action);
      f.tapE();
      f.scene.update();
      f.scene.confirmStationJoin("lounge:pool");
      f.tapE();
      f.scene.update();
      now.mockReturnValue(4099);
      f.scene.queueInteraction(action);
      f.scene.update();
      expect(f.events.emit.mock.calls).toEqual([["lounge-game-interact", "lounge:ping-pong"]]);
      now.mockReturnValue(4100);
      f.scene.update();
      expect(f.events.emit).toHaveBeenCalledOnce();
      f.tapE();
      f.scene.queueInteraction(action);
      f.scene.update();
      expect(f.events.emit).toHaveBeenCalledTimes(2);
      f.scene.confirmStationJoin("lounge:ping-pong");
      f.scene.queueInteraction(action);
      f.scene.update();
      expect(f.events.emit).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  it.each(["lock", "floor", "correction", "removal", "shutdown"] as const)(
    "drops a queued native board action on %s", reason => {
      const floor = buildDefaultBuilding().floors[2];
      const f = fixture({ ...snapshot, floorId: floor.id, x: 13, y: 12 }, floor);
      f.scene.setFloorPending(false);
      const action = f.callbacks.onInteractPrompt.mock.lastCall![2];
      f.scene.queueInteraction(action);
      if (reason === "lock") {
        f.scene.setInputLocked(true);
        f.scene.queueInteraction(action);
        f.scene.setInputLocked(false);
      }
      if (reason === "floor") {
        f.scene.setFloorPending(true);
        f.scene.setFloorPending(false);
      }
      if (reason === "correction") f.scene.apiTeleportPlayer("self", 13, 12);
      if (reason === "removal") f.scene.apiRemovePlayer("self");
      if (reason === "shutdown") f.scene["dropFloor"]();
      f.scene.update();
      expect(f.events.emit).not.toHaveBeenCalled();
      if (reason !== "lock") {
        f.scene.queueInteraction(action);
        f.scene.update();
        expect(f.events.emit).not.toHaveBeenCalled();
      }
      if (reason === "shutdown" || reason === "removal") return;
      f.scene.queueInteraction(f.callbacks.onInteractPrompt.mock.lastCall![2]);
      f.scene.update();
      expect(f.events.emit.mock.calls).toEqual([["whiteboard-interact", "Engineering"]]);
    },
  );

  it("retires a game action when a step starts and offers a fresh action at the next approach", () => {
    const floor = buildDefaultBuilding().floors[2];
    const f = fixture({ ...snapshot, floorId: floor.id, x: 37, y: 20 }, floor);
    f.scene.setFloorPending(false);
    const action = f.callbacks.onInteractPrompt.mock.lastCall![2];
    f.scene.queueInteraction(action);
    f.scene.update();
    f.press("down");
    f.scene.update();
    f.scene.queueInteraction(action);
    f.tweens[0].finish();
    f.release("down");
    f.scene.queueInteraction(action);
    f.scene.update();
    expect(f.events.emit).toHaveBeenCalledOnce();
    f.scene.queueInteraction(f.callbacks.onInteractPrompt.mock.lastCall![2]);
    f.scene.update();
    expect(f.events.emit).toHaveBeenCalledTimes(2);
  });

  it("installs an exact local tween before a synchronous output correction can retire it", () => {
    const f = fixture();
    f.callbacks.onLocalMove.mockImplementationOnce((...args: Wire) => {
      f.moves.push(args);
      f.scene.apiTeleportPlayer("self", 2, 2);
    });
    f.press("right"); f.scene.update();
    expect(f.moves).toEqual([[3, 2, "right", true]]);
    expect(f.tweens[0].stop).toHaveBeenCalledOnce();
    expect(f.local.stepTween).toBeUndefined();
    expect(f.local.sprite.x).toBe(atPixel(2));
    expect(f.local.walking).toBe(false);
    f.tweens[0].lateComplete();
    f.scene.update();
    expect(f.moves).toHaveLength(1);
    expect(f.local.sprite.x).toBe(atPixel(2));
  });

  it("snaps the observer to the authoritative target on an early stop, rejects stale tween completion", () => {
    const f = fixture(), other = f.remote(4, 4);
    f.scene.apiMovePlayer("other", 5, 4, "right", true);
    const first = f.tweens[0]; first.halfway();
    expect(other.sprite.x).not.toBe(atPixel(5));
    f.scene.apiMovePlayer("other", 5, 4, "right", true); // duplicate committed target
    expect(f.tweens).toHaveLength(1);
    expect(first.stop).not.toHaveBeenCalled();
    f.scene.apiMovePlayer("other", 5, 4, "right", false);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(other.sprite.x).toBe(atPixel(5));
    expect(other.sprite.y).toBe(atPixel(4));
    expect(other.walking).toBe(false);
    expect(other.sprite.anims.stop).toHaveBeenCalledOnce();
    f.scene.apiMovePlayer("other", 6, 4, "right", true);
    first.lateComplete();
    expect(other.stepTween).toBe(f.tweens[1]);
    expect(other.walking).toBe(true);
    f.tweens[1].finish();
    f.scene.apiMovePlayer("other", 6, 4, "up", false);
    expect(other.snap.dir).toBe("up");
    expect(other.sprite.x).toBe(atPixel(6));
    expect(other.walking).toBe(false);
  });
});

function seating() {
  const f = fixture();
  f.floor.furniture.push({ kind: "chair-hr", x: 2, y: 3, w: 1, h: 1, solid: false });
  f.scene["chairs"] = chairTiles(f.floor, [], furniturePlan(f.floor.furniture).pieces);
  return f;
}

describe("settled chair poses", () => {
  it("waits for a local stop, then resumes a walk without adding any output", () => {
    const f = seating();
    f.press("down");
    f.scene.update();
    f.tweens[0].finish();
    expect(f.local.walking).toBe(false);
    expect(f.local.sprite.setFrame).not.toHaveBeenCalledWith(SEATED_FRAME);
    f.scene.apiUpdatePlayer("self", { ...f.local.snap, avatarId: "slate" });
    expect(f.local.sprite.play).toHaveBeenLastCalledWith(animKey("slate", "down", "walk"), true);
    f.release("down");
    expect(f.local.sprite.setFrame).toHaveBeenLastCalledWith(SEATED_FRAME);
    expect(f.local.sprite.x).toBe(atPixel(2));
    expect(f.local.sprite.y).toBe(atPixel(3));
    expect(f.local.shadow.y).toBe(atPixel(3) + 5);
    expect(f.local.nameTag.y).toBe(atPixel(3));
    f.scene.apiSetPresence("self", PresenceState.FOCUS);
    f.scene.apiUpdatePlayer("self", { ...f.local.snap, avatarId: "emerald" });
    expect(f.local.sprite.setFrame).toHaveBeenLastCalledWith(SEATED_FRAME);
    f.press("right");
    f.scene.update();
    expect(f.local.sprite.play).toHaveBeenLastCalledWith(animKey("emerald", "right", "walk"), true);
    expect(f.moves).toEqual([[2, 3, "down", true], [2, 3, "down", false], [3, 3, "right", true]]);
  });

  it("keeps a remote walker in motion across a completed tween, profile update and duplicate target", () => {
    const f = seating(), remote = f.remote(2, 1);
    f.scene.apiMovePlayer("other", 2, 3, "down", true);
    f.tweens[0].finish();
    f.scene.apiSetPresence("other", PresenceState.IN_MEETING);
    f.scene.apiUpdatePlayer("other", { ...remote.snap, avatarId: "violet" });
    f.scene.apiMovePlayer("other", 2, 3, "down", true);
    expect(remote.sprite.play).toHaveBeenLastCalledWith(animKey("violet", "down", "walk"), true);
    expect(remote.sprite.setFrame).not.toHaveBeenCalledWith(SEATED_FRAME);
    expect(f.tweens).toHaveLength(1);
    f.scene.apiMovePlayer("other", 2, 3, "down", false);
    expect(remote.sprite.setFrame).toHaveBeenLastCalledWith(SEATED_FRAME);
    for (const dir of ["up", "right", "left"] as const) {
      f.scene.apiMovePlayer("other", 2, 3, dir, false);
      expect(remote.sprite.setFrame).toHaveBeenLastCalledWith(frameIndex(dir));
    }
    expect(f.moves).toEqual([]);
  });

  it("retires interrupted tweens, checks collisions and drops poses on a floor replacement", () => {
    const f = seating(), remote = f.remote(3, 3);
    Object.assign(f.scene, { dustPuff: vi.fn() });
    f.scene.apiTeleportPlayer("self", 2, 3);
    expect(f.local.sprite.setFrame).toHaveBeenLastCalledWith(SEATED_FRAME);
    f.scene.apiMovePlayer("other", 2, 3, "down", true);
    expect(f.local.sprite.setFrame).toHaveBeenLastCalledWith(frameIndex("down"));
    f.tweens[0].halfway();
    f.scene.apiMovePlayer("other", 2, 3, "down", false);
    expect(remote.sprite.setFrame).toHaveBeenLastCalledWith(frameIndex("down"));
    f.tweens[0].lateComplete();
    f.scene.apiRemovePlayer("other");
    expect(f.local.sprite.setFrame).toHaveBeenLastCalledWith(SEATED_FRAME);
    f.scene.setFloorPending(true);
    expect(f.local.sprite.setFrame).toHaveBeenLastCalledWith(frameIndex("down"));
    f.scene["dropFloor"]();
    f.scene.setFloorPending(false);
    expect(f.local.sprite.setFrame).toHaveBeenLastCalledWith(frameIndex("down"));
    expect(f.moves).toEqual([]);
  });
});

describe("Directional pad and keyboard share the step and stop path", () => {
  it("consumes a complete tap between frames once, even after capture is lost", () => {
    const f = fixture();
    const release = vi.fn();
    const pad = f.scene.walk;
    expect(pad.press(7, "right", release)).toBe(true);
    expect(pad.press(4, "up", vi.fn())).toBe(false);
    pad.release(4);
    pad.cancel(4);
    expect(release).not.toHaveBeenCalled();
    pad.release(7);
    expect(release).toHaveBeenCalledOnce();
    pad.cancel(7); // implicit lostpointercapture after a successful up
    expect(pad.activate("down")).toBe(false); // already one tap pending
    expect(f.moves).toEqual([]);
    f.scene.update();
    f.scene.update();
    expect(f.moves).toEqual([[3, 2, "right", true]]);
    f.tweens[0].finish();
    f.scene.update();
    expect(f.moves).toEqual([[3, 2, "right", true], [3, 2, "right", false]]);
    expect(f.events.emit).not.toHaveBeenCalled();
  });

  it("never queues a tap made during another step", () => {
    const f = fixture();
    const pad = f.scene.walk;
    expect(pad.activate("right")).toBe(true);
    f.scene.update();
    expect(pad.activate("down")).toBe(false);
    expect(pad.press(7, "down", vi.fn())).toBe(true);
    pad.release(7);
    f.tweens[0].finish();
    f.scene.update();
    expect(f.moves).toEqual([[3, 2, "right", true], [3, 2, "right", false]]);
    expect(pad.activate("down")).toBe(true);
    f.scene.update();
    expect(f.moves.at(-1)).toEqual([3, 3, "down", true]);
  });

  it("sends one blocked turn per hold, then follows an opening path until release", () => {
    const f = fixture();
    f.remote(2, 3);
    const pad = f.scene.walk;
    expect(pad.press(17, "down", vi.fn())).toBe(true);
    for (let frame = 0; frame < 432; frame++) f.scene.update();
    expect(f.moves).toEqual([[2, 2, "down", false]]);
    f.scene.apiRemovePlayer("other");
    f.scene.update();
    f.tweens[0].finish();
    f.scene.update();
    pad.release(17);
    f.tweens[1].finish();
    f.scene.update();
    expect(f.moves).toEqual([
      [2, 2, "down", false], [2, 3, "down", true], [2, 4, "down", true], [2, 4, "down", false],
    ]);
  });

  it("settles a release between the last tween and the next update", () => {
    const f = fixture();
    f.scene.walk.press(4, "left", vi.fn());
    f.scene.update();
    f.tweens[0].finish();
    f.scene.walk.cancel(4);
    expect(f.moves).toEqual([[1, 2, "left", true], [1, 2, "left", false]]);
    f.scene.update();
    expect(f.moves).toHaveLength(2);
  });

  it("keyboard takes priority and never revives a displaced contact", () => {
    const f = fixture();
    const release = vi.fn();
    f.scene.walk.press(9, "left", release);
    f.press("up");
    expect(release).toHaveBeenCalledOnce();
    expect(f.scene.walk.press(7, "down", vi.fn())).toBe(false);
    f.scene.update();
    f.release("up");
    f.tweens[0].finish();
    f.scene.update();
    f.scene.walk.release(9);
    expect(f.moves).toEqual([[2, 1, "up", true], [2, 1, "up", false]]);
    f.scene.walk.activate("down");
    f.press("right"); f.release("right");
    f.scene.update();
    expect(f.moves).toHaveLength(2);
  });

  it("retires a same-direction touch when keyboard takes over during the tween", () => {
    const f = fixture();
    const release = vi.fn();
    f.scene.walk.press(3, "right", release);
    f.scene.update();
    f.press("right");
    expect(release).toHaveBeenCalledOnce();
    f.scene.walk.release(3);
    f.release("right");
    f.tweens[0].finish();
    f.scene.update();
    expect(f.moves).toEqual([[3, 2, "right", true], [3, 2, "right", false]]);
    expect(f.scene.walk.activate("up")).toBe(true);
    f.scene.update();
    expect(f.moves.at(-1)).toEqual([3, 1, "up", true]);
  });

  it("discards the held direction during a floor handoff without settling the retired tile", () => {
    const f = fixture();
    const release = vi.fn();
    f.scene.walk.press(2, "down", release);
    f.scene.update();
    f.scene.setFloorPending(true);
    f.tweens[0].finish();
    f.scene.setFloorPending(false);
    f.scene.walk.release(2);
    f.scene.update();
    expect(release).toHaveBeenCalledOnce();
    expect(f.moves).toEqual([[2, 3, "down", true]]);
    expect(f.scene.walk.activate("right")).toBe(true);
    f.scene.update();
    expect(f.moves.at(-1)).toEqual([3, 3, "right", true]);
  });

  it.each(["cancel", "lock", "floor", "correction", "remove", "shutdown", "interact"] as const)(
    "both pending and held input retire on %s", reason => {
      for (const held of [false, true]) {
        const f = fixture();
        const release = vi.fn();
        const pad = f.scene.walk;
        expect(pad.press(9, "left", release)).toBe(true);
        if (!held) pad.release(9);
        if (reason === "cancel") pad.cancel();
        if (reason === "lock") {
          f.scene.setInputLocked(true);
          expect(pad.press(7, "up", vi.fn())).toBe(false);
          f.scene.setInputLocked(false);
        }
        if (reason === "floor") {
          f.scene.setFloorPending(true);
          expect(pad.activate("right")).toBe(false);
          f.scene.setFloorPending(false);
        }
        if (reason === "correction") f.scene.apiTeleportPlayer("self", 3, 3);
        if (reason === "remove") f.scene.apiRemovePlayer("self");
        if (reason === "shutdown") f.scene["retireOfficeKeys"]();
        if (reason === "interact") {
          f.tapE();
          f.scene.update();
        }
        pad.release(9);
        f.scene.update();
        expect(release).toHaveBeenCalledOnce();
        expect(f.moves).toHaveLength(0);
      }
    },
  );
});
