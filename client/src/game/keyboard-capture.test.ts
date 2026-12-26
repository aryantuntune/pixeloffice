import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { WALK_KEY_CODES } from "./constants";
import { OfficeScene } from "./scene";

// Load just Phaser's real keyboard subsystem, without booting WebGL in Node.
const load = createRequire(import.meta.url);
const KeyboardManager = load("phaser/src/input/keyboard/KeyboardManager");
const KeyboardPlugin = load("phaser/src/input/keyboard/KeyboardPlugin");
vi.mock("phaser", () => ({ default: {
  Scene: class {},
  Scenes: { Events: { PRE_RENDER: "render", SHUTDOWN: "shutdown", DESTROY: "destroy" } },
  Cameras: { Scene2D: { Events: { PRE_RENDER: "camera" } } },
  Input: { Keyboard: { KeyCodes: { SPACE: 32, E: 69 } } },
} }));

it("leaves both Space edges to native controls while retaining walking and interaction captures", () => {
  const target = new EventTarget();
  const manager = new KeyboardManager({ events: new EventEmitter() });
  manager.target = target;
  const keyboard = new KeyboardPlugin({
    systems: { game: {} }, scene: { sys: {} }, manager: { keyboard: manager }, pluginEvents: new EventEmitter(),
  });
  const scene = new OfficeScene();
  const camera = Object.assign(new EventEmitter(), { setZoom: vi.fn(), setBackgroundColor: vi.fn() });
  Object.assign(scene, {
    cameras: { main: camera }, input: { keyboard }, events: new EventEmitter(), game: { events: new EventEmitter() },
    add: { graphics: vi.fn(), container: () => ({ setDepth: vi.fn().mockReturnThis(), setVisible: vi.fn() }) },
  });
  scene.setFloorPending(true);
  scene.create();
  manager.startListeners();
  try {
    for (const locked of [false, true]) {
      scene.setInputLocked(locked);
      for (const type of ["keydown", "keyup"]) {
        const allowed = (keyCode: number) =>
          target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { keyCode }));
        expect(allowed(32)).toBe(true);
        for (const code of [...WALK_KEY_CODES, 69]) expect(allowed(code)).toBe(false);
      }
    }
  } finally {
    manager.stopListeners();
  }
});
