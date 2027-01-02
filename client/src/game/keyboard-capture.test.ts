import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { OfficeInputLocks } from "../input-locks";
import { InteractionPrompts } from "../interactions";
import { WALK_KEY_CODES } from "./constants";
import { OfficeScene } from "./scene";

// Load just Phaser's real keyboard subsystem, without booting WebGL in Node.
const load = createRequire(import.meta.url);
const SceneEvents = load("phaser/src/events/EventEmitter");
const justDown = load("phaser/src/input/keyboard/keys/JustDown");
const KeyboardManager = load("phaser/src/input/keyboard/KeyboardManager");
const KeyboardPlugin = load("phaser/src/input/keyboard/KeyboardPlugin");
vi.mock("phaser", () => ({ default: {
  Scene: class {},
  Core: { Events: { BLUR: "blur", HIDDEN: "hidden", VISIBLE: "visible" } },
  Scenes: { Events: { PRE_RENDER: "render", SHUTDOWN: "shutdown", DESTROY: "destroy" } },
  Cameras: { Scene2D: { Events: { PRE_RENDER: "camera" } } },
  Input: { Keyboard: { KeyCodes: { E: 69 } } },
} }));

function setup(priorCapture?: number) {
  const target = new EventTarget();
  const manager = new KeyboardManager({ events: new EventEmitter() });
  manager.target = target;
  if (priorCapture !== undefined) manager.addCapture(priorCapture);
  const keyboard = new KeyboardPlugin({
    systems: { game: {} }, scene: { sys: {} }, manager: { keyboard: manager }, pluginEvents: new EventEmitter(),
  });
  const scene = new OfficeScene();
  const camera = Object.assign(new EventEmitter(), { setZoom: vi.fn(), setBackgroundColor: vi.fn() });
  Object.assign(scene, {
    cameras: { main: camera }, input: { keyboard }, events: new SceneEvents(), game: { events: new SceneEvents() },
    add: { graphics: vi.fn(), container: () => ({ setDepth: vi.fn().mockReturnThis(), setVisible: vi.fn(), destroy: vi.fn() }) },
  });
  scene.setFloorPending(true);
  scene.create();
  return { scene, keyboard, manager, target };
}

const officeKeys = [...WALK_KEY_CODES, 69];

it("only registers the four arrows, WASD and E", () => {
  const { keyboard } = setup();
  expect(keyboard.keys.filter(Boolean).map((key: { keyCode: number }) => key.keyCode))
    .toEqual([37, 38, 39, 40, 65, 68, 69, 83, 87]);
});

it("keeps native keydown and keyup defaults without clearing unrelated captures", () => {
  const escape = 27;
  const { scene, manager, target } = setup(escape);
  manager.startListeners();
  try {
    scene.setFloorPending(false);
    for (const locked of [false, true, false]) {
      scene.setInputLocked(locked);
      for (const type of ["keydown", "keyup"]) {
        const allowed = (keyCode: number) =>
          target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { keyCode }));
        for (const code of [...officeKeys, 16, 32]) expect(allowed(code)).toBe(true);
        expect(allowed(escape)).toBe(false);
      }
    }
  } finally {
    manager.stopListeners();
  }
});

it.each([
  [38, 87, "up"], [40, 83, "down"], [37, 65, "left"], [39, 68, "right"],
] as const)("still reads the arrow %i and letter %i as %s", (arrow, letter, direction) => {
  const { scene, keyboard } = setup();
  scene.setFloorPending(false);
  for (const code of [arrow, letter]) {
    const key = keyboard.keys[code];
    key.onDown({ repeat: false });
    expect(scene["pollDirection"]()).toBe(direction);
    key.onUp({});
    expect(scene["pollDirection"]()).toBeNull();
  }
});

it("keeps a held arrow and requires a fresh letter on either side of the preference", () => {
  const { scene, keyboard } = setup();
  scene.setFloorPending(false);
  const right = keyboard.keys[39], up = keyboard.keys[87];
  right.onDown({ repeat: false });
  up.onDown({ repeat: false });
  expect(scene["pollDirection"]()).toBe("up");
  scene.apiSetOfficeShortcuts(false);
  expect(scene["pollDirection"]()).toBe("right");
  expect(up.isDown).toBe(false);
  right.onUp({});
  for (const code of [87, 65, 83, 68]) {
    keyboard.keys[code].onDown({ repeat: false });
    expect(scene["pollDirection"]()).toBeNull();
  }
  scene.apiSetOfficeShortcuts(true);
  up.onDown({ repeat: true });
  expect(scene["pollDirection"]()).toBeNull();
  up.onUp({});
  up.onDown({ repeat: false });
  expect(scene["pollDirection"]()).toBe("up");
});

it.each([
  { name: "a game", target: { gameId: "lounge:pool" } },
  { name: "a whiteboard", target: { department: "Engineering" } },
])("retires queued and held E for $name until a new press", ({ target }) => {
  const f = atStation(target);
  f.tap();
  f.scene.apiSetOfficeShortcuts(false);
  f.scene.update();
  f.down();
  f.scene.update();
  f.scene.apiSetOfficeShortcuts(true);
  f.down(true);
  f.scene.update();
  expect(f.sent).not.toHaveBeenCalled();
  f.up();
  f.tap();
  f.scene.update();
  expect(f.sent).toHaveBeenCalledOnce();
});

it.each(officeKeys)("rejects a physical repeat across a floor change or stacked locks for key %i", code => {
  const { scene, keyboard } = setup();
  const key = keyboard.keys[code];
  const locks = new OfficeInputLocks();
  locks.attach(scene);
  const repeat = () => key.onDown({ repeat: true });
  const fresh = () => key.onDown({ repeat: false });
  const expectReleased = () => {
    expect(key.isDown).toBe(false);
    expect(justDown(key)).toBe(false);
  };

  fresh(); // pressed while the first floor is unavailable
  scene.setFloorPending(false);
  repeat();
  repeat();
  expectReleased();

  key.onUp({});
  fresh();
  repeat();
  expect(key.isDown).toBe(true);
  expect(justDown(key)).toBe(true);
  expect(justDown(key)).toBe(false);
  locks.set("chat", true);
  locks.set("profile", true);
  locks.set("chat", false);
  expect(locks.locked).toBe(true);
  repeat();
  locks.set("profile", false);
  repeat();
  expectReleased();

  key.onUp({});
  fresh();
  expect(key.isDown).toBe(true);
  scene.setFloorPending(true);
  repeat();
  scene.setFloorPending(false);
  repeat();
  expectReleased();
});

it("keeps a second fresh direction independent and ignores peer corrections", () => {
  const { scene, keyboard } = setup();
  scene.setFloorPending(false);
  const right = keyboard.keys[39], up = keyboard.keys[87];
  right.onDown({ repeat: false });
  scene.setInputLocked(true);
  scene.setInputLocked(false);
  up.onDown({ repeat: false });
  right.onDown({ repeat: true });
  expect(scene["pollDirection"]()).toBe("up");
  up.onUp({});
  expect(scene["pollDirection"]()).toBeNull();
  right.onUp({});
  right.onDown({ repeat: false });
  Object.assign(scene, { selfId: "self", dustPuff: vi.fn(), placeInstant: vi.fn(), reportArea: vi.fn() });
  for (const id of ["peer", "self"]) {
    scene["avatars"].set(id, { snap: { sessionId: id, x: 0, y: 0 } } as never);
    scene.apiTeleportPlayer(id, 2, 3);
    expect(right.isDown).toBe(id === "peer");
    right.onDown({ repeat: true });
    expect(right.isDown).toBe(id === "peer");
  }
  right.onUp({});
  right.onDown({ repeat: false });
  expect(scene["pollDirection"]()).toBe("right");
});

it.each(["blur", "hidden", "visible", "floor", "lock"])(
  "starts a fresh same-direction hold between frames after %s",
  edge => {
    const { scene, keyboard } = setup();
    scene.setFloorPending(false);
    const right = keyboard.keys[39], output = scene["moveOutput"];
    right.onDown({ repeat: false });
    expect(output.turnBlocked(2, 3, "right")).toBe(true);
    expect(output.turnBlocked(2, 3, "right")).toBe(false);
    if (edge === "floor") {
      scene.setFloorPending(true);
      scene.setFloorPending(false);
    } else if (edge === "lock") {
      scene.setInputLocked(true);
      scene.setInputLocked(false);
    } else scene.game.events.emit(edge);
    // The previous physical release can happen off-page. There is no
    // intervening update, keyup or repeated event to clear the old hold.
    right.onDown({ repeat: false });
    expect(scene["pollDirection"]()).toBe("right");
    expect(output.turnBlocked(2, 3, "right")).toBe(true);
    expect(output.turnBlocked(2, 3, "right")).toBe(false);
  },
);

it("settles a completed step once on blur even if the next press precedes a render", () => {
  const { scene, keyboard } = setup();
  scene.setFloorPending(false);
  const right = keyboard.keys[39], onLocalMove = vi.fn();
  Object.assign(scene, { selfId: "self", cb: { onLocalMove }, applyFacing: vi.fn() });
  scene["avatars"].set("self", { snap: { x: 2, y: 3, dir: "right" }, walking: false } as never);
  right.onDown({ repeat: false });
  scene["moveOutput"].commitStep("right");
  scene.game.events.emit("blur");
  expect(onLocalMove.mock.calls).toEqual([[2, 3, "right", false]]);
  scene.game.events.emit("hidden");
  scene.game.events.emit("visible");
  right.onDown({ repeat: true });
  expect(scene["pollDirection"]()).toBeNull();
  right.onDown({ repeat: false });
  expect(scene["pollDirection"]()).toBe("right");
  expect(onLocalMove).toHaveBeenCalledOnce();
});

it("filters a stale repeat before any movement observer reads the new press", () => {
  const { scene, keyboard } = setup();
  scene.setFloorPending(false);
  const observe = vi.spyOn(scene["moveOutput"], "observe");
  keyboard.keys[39].onDown({ repeat: true });
  expect(observe.mock.calls).toEqual([[null]]);
});

it.each(["shutdown", "destroy"])("releases holds on visibility change and detaches on %s", end => {
  const { scene, keyboard } = setup();
  const e = keyboard.keys[69];
  e.onDown({ repeat: false });
  scene.game.events.emit("hidden");
  expect(e.isDown).toBe(false);
  e.onDown({ repeat: false });
  scene.game.events.emit("visible");
  e.onDown({ repeat: true });
  expect(justDown(e)).toBe(false);
  scene.events.emit(end);
  expect(scene.game.events.listenerCount("blur")).toBe(0);
  expect(scene.game.events.listenerCount("hidden")).toBe(0);
  expect(scene.game.events.listenerCount("visible")).toBe(0);
  for (const code of officeKeys) expect(keyboard.keys[code].listenerCount("down")).toBe(0);
});

// Real Phaser Key events, dummy scene destinations. Input must not depend
// on which side of an animation frame the release happened to land.
function atStation(target: { gameId: string } | { department: string } = { gameId: "lounge:pool" }) {
  const { scene, keyboard } = setup();
  scene.setFloorPending(false);
  const sent = vi.fn();
  const self = { snap: { x: 3, y: 4, dir: "right" }, walking: false,
    sprite: { destroy() {} }, shadow: { destroy() {} }, nameTag: { destroy() {} } };
  const actionAt = vi.fn((): typeof target | undefined => target);
  const onLocalMove = vi.fn();
  // These dummy destinations accept every request immediately. The real
  // arrival and outstanding join are exercised in scene-movement.test.ts.
  const prompts = { actionAt, clear() {}, beginJoin: () => true };
  Object.assign(scene, { selfId: "self", prompts, cb: { onLocalMove },
    reportArea: vi.fn(), dustPuff: vi.fn(), placeInstant: vi.fn(), applyFacing: vi.fn() });
  scene["avatars"].set("self", self as never);
  scene.game.events.on("lounge-game-interact", (id: string) => sent("game", id));
  scene.game.events.on("whiteboard-interact", (id: string) => sent("board", id));
  const key = keyboard.keys[69];
  const down = (repeat = false, event = {}) => key.onDown({ ...event, repeat });
  const up = () => key.onUp({});
  const tap = () => { down(); up(); };
  return { scene, sent, self, onLocalMove, actionAt, down, up, tap };
}

it("keeps a complete E tap until the next frame for either prompt", () => {
  for (const destination of [{ gameId: "lounge:pool" }, { department: "Engineering" }]) {
    const f = atStation(destination);
    f.tap();
    expect(f.sent).not.toHaveBeenCalled();
    f.scene.update();
    f.scene.update();
    expect(f.sent.mock.calls).toEqual([destination.department ? ["board", "Engineering"] : ["game", "lounge:pool"]]);
    expect(f.onLocalMove).not.toHaveBeenCalled();
  }
});

it.each([{ x: 13, y: 12 }, { x: 43, y: 20 }])(
  "requires a fresh tap on returning to the very same prompt at $x,$y", point => {
    const f = atStation();
    const prompts = new InteractionPrompts(buildDefaultBuilding().floors[2]);
    Object.assign(f.self.snap, point);
    f.scene["prompts"] = prompts;
    prompts.arrive(point);
    f.tap();
    prompts.clear();
    prompts.arrive(point);
    f.scene.update();
    expect(f.sent).not.toHaveBeenCalled();
    f.tap();
    f.scene.update();
    f.scene.update();
    expect(f.sent).toHaveBeenCalledTimes(1);
  },
);

it("coalesces down/up edges per frame, ignores repeats and accepts another fresh tap", () => {
  const f = atStation();
  f.tap(); f.tap(); f.down();
  f.scene.update();
  for (let i = 0; i < 3; i++) {
    f.down(true);
    f.scene.update();
  }
  f.up();
  f.scene.update();
  expect(f.sent).toHaveBeenCalledTimes(1);
  f.tap();
  f.scene.update();
  expect(f.sent).toHaveBeenCalledTimes(2);
});

it.each(["blur", "hidden", "visible", "lock", "pending", "correction", "replacement", "retarget"])(
  "drops an E edge through %s even with the same coordinates on the next frame", change => {
    const f = atStation(), s = f.scene;
    f.tap();
    if (change === "lock") {
      s.setInputLocked(true);
      f.tap();
      s.setInputLocked(false);
    } else if (change === "pending") {
      s.setFloorPending(true);
      f.tap();
      s.setFloorPending(false);
    } else if (change === "correction") s.apiTeleportPlayer("self", 3, 4);
    else if (change === "replacement") {
      s.apiRemovePlayer("self");
      s["avatars"].set("self", { ...f.self } as never);
    } else if (change === "retarget") f.actionAt.mockReturnValue({ gameId: "lounge:pool" });
    else s.game.events.emit(change);
    f.down(true);
    s.update();
    expect(f.sent).not.toHaveBeenCalled();
    f.up(); f.tap(); s.update();
    expect(f.sent).toHaveBeenCalledTimes(1);
  },
);

it("does not transfer a walking or unprompted tap to the next station", () => {
  const f = atStation();
  f.self.walking = true;
  f.tap();
  f.self.walking = false;
  f.scene.update();
  f.actionAt.mockReturnValueOnce(undefined);
  f.tap();
  f.scene.update();
  expect(f.sent).not.toHaveBeenCalled();
  f.tap(); f.scene.update();
  expect(f.sent).toHaveBeenCalledTimes(1);
});

it.each(["correction", "lock", "blur"])("cancels an interaction on synchronous %s while settling", change => {
  const f = atStation(), s = f.scene;
  s["moveOutput"].commitStep("right");
  f.onLocalMove.mockImplementationOnce(() => {
    if (change === "correction") s.apiTeleportPlayer("self", 3, 4);
    else if (change === "lock") { s.setInputLocked(true); s.setInputLocked(false); }
    else s.game.events.emit("blur");
  });
  f.down();
  s.update();
  f.up();
  s.update();
  expect(f.onLocalMove).toHaveBeenCalledTimes(1);
  expect(f.sent).not.toHaveBeenCalled();
  f.tap(); s.update();
  expect(f.sent).toHaveBeenCalledTimes(1);
});

it.each(["destroy", "shutdown"])("retires the pending interaction and the listener on %s", end => {
  const f = atStation();
  f.tap();
  f.scene.events.emit(end);
  f.scene["avatars"].set("self", f.self as never);
  f.tap();
  f.scene.update();
  expect(f.sent).not.toHaveBeenCalled();
});

it("ignores a changed self without consuming a peer correction as a reset", () => {
  const f = atStation();
  f.tap();
  f.scene["avatars"].set("self", { ...f.self } as never);
  f.scene.update();
  expect(f.sent).not.toHaveBeenCalled();
  f.scene["avatars"].set("peer", { ...f.self, snap: { ...f.self.snap } } as never);
  f.tap();
  f.scene.apiTeleportPlayer("peer", 7, 1);
  f.scene.update();
  expect(f.sent).toHaveBeenCalledTimes(1);
});

it("never repeats the interaction when the handler re-enters the scene", () => {
  const f = atStation();
  f.sent.mockImplementationOnce(() => f.scene.update());
  f.tap();
  f.scene.update();
  expect(f.sent).toHaveBeenCalledTimes(1);
});

it.each([
  ["an active composition", { isComposing: true }],
  ["a text input", { target: { tagName: "INPUT" } }],
  ["a text area", { target: { tagName: "TEXTAREA" } }],
  ["editable content", { target: { isContentEditable: true } }],
] as const)("keeps E in %s even without a modal input lock", (_, event) => {
  const f = atStation();
  f.down(false, event);
  f.down(true);
  f.up();
  f.scene.update();
  expect(f.sent).not.toHaveBeenCalled();
  expect(f.onLocalMove).not.toHaveBeenCalled();
  f.tap();
  f.scene.update();
  expect(f.sent).toHaveBeenCalledTimes(1);
});

it("requires a fresh E after typing through overlapping controls", () => {
  const f = atStation(), locks = new OfficeInputLocks();
  locks.attach(f.scene);
  f.tap();
  locks.set("teamFind", true);
  locks.set("profile", true);
  locks.set("teamFind", false);
  f.down();
  locks.set("profile", false);
  f.down(true);
  f.scene.update();
  expect(f.sent).not.toHaveBeenCalled();
  f.up(); f.tap(); f.scene.update();
  expect(f.sent).toHaveBeenCalledTimes(1);
});
