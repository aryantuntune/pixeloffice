import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { OfficeInputLocks } from "../input-locks";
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
