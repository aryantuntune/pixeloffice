import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, PresenceState, type Building, type PlayerSnapshot } from "@pixeloffice/shared";
import { FloorView, fetchBuilding } from "./floor-view";
import { OfficeScene } from "./game/scene";
import { Store } from "./ui/state";

// Real scene transition with a controllable camera. No WebGL or real timers.
vi.mock("phaser", () => ({
  default: { Scene: class {}, Cameras: { Scene2D: { Events: { FADE_OUT_COMPLETE: "black" } } } },
}));

function player(id: string): PlayerSnapshot {
  return {
    sessionId: id, userId: id, name: id, department: "Product", avatarId: "ruby",
    x: 12, y: 14, dir: "up", floorId: "floor-2",
    presence: PresenceState.AVAILABLE, source: "SYSTEM",
  };
}

function building(name: string): Building {
  const seed = buildDefaultBuilding();
  return { ...seed, floors: seed.floors.map((floor) => ({ ...floor, name })) };
}

function deferred() {
  let resolve!: (b: Building) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<Building>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function arrive(store: Store, selfFloorId: string) {
  store.changeFloor({ selfFloorId, x: 12, y: 14, dir: "up", players: [], events: [] });
}

function fixture(reducedMotion = false) {
  const store = new Store("self");
  store.upsertPlayer(player("self"));
  arrive(store, "floor-2");
  const camera = Object.assign(new EventEmitter(), {
    fadeIn: vi.fn(), fadeOut: vi.fn(), fadeEffect: { reset: vi.fn() },
    panEffect: { isRunning: false, reset: vi.fn(), destination: { x: 48, y: 96 } },
    zoomEffect: { isRunning: false, reset: vi.fn(), destination: 1.75 },
    setZoom: vi.fn(), centerOn: vi.fn(), setBounds: vi.fn(),
    width: 1440, height: 900, displayWidth: 960, displayHeight: 600,
  });
  const scene = new OfficeScene();
  Object.assign(scene, { cameras: { main: camera }, map: buildDefaultBuilding().floors[2] });
  scene.apiSetReducedMotion(reducedMotion);
  const rebuild = vi.fn();
  scene["rebuildForFloor"] = rebuild;
  const loads: ReturnType<typeof deferred>[] = [];
  const signals: AbortSignal[] = [];
  const load = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    const call = deferred();
    loads.push(call);
    return call.promise;
  });
  const onSwap = vi.spyOn(store, "acceptFloor");
  const onUnavailable = vi.fn();
  const handles = { conn: {}, game: scene, store };
  const active = { ...handles };
  const view = new FloorView({
    store, load, onUnavailable,
    isActive: () => active.conn === handles.conn && active.game === scene && active.store === store,
    game: {
      setFloorPending: (pending) => scene.setFloorPending(pending),
      setActiveFloor: (read, done) => scene.apiLoadFloor(read, done),
    },
  });
  return { active, store, scene, camera, rebuild, loads, signals, onSwap, onUnavailable, view };
}

describe("active building and scene handoff", () => {
  it("discards interactions pressed before or during a floor handoff", () => {
    const { scene } = fixture();
    const resetKeys = vi.fn(), clear = vi.fn();
    Object.assign(scene, { input: { keyboard: { resetKeys } }, prompts: { clear } });
    scene.setFloorPending(true);
    expect(clear).toHaveBeenCalledOnce();
    expect(resetKeys).toHaveBeenCalledOnce();
    scene.setFloorPending(false);
    expect(resetKeys).toHaveBeenCalledTimes(2);
  });

  it("keeps Locate on its target through a resize and cancels its return timer on a switch", () => {
    const { scene, camera } = fixture();
    const remove = vi.fn();
    scene["refreshCameraBounds"]();
    scene["locating"] = { x: 512, y: 364, resume: { remove } as never };
    camera.width = 390;
    camera.displayWidth = 260;
    scene["refreshCameraBounds"]();
    scene["refreshCameraBounds"]();
    expect(camera.centerOn).toHaveBeenCalledOnce();
    expect(camera.centerOn).toHaveBeenCalledWith(512, 364);
    expect(remove).not.toHaveBeenCalled();
    scene["cancelLocate"]();
    expect(remove).toHaveBeenCalledOnce();
    expect(scene["locating"]).toBeUndefined();
    expect(camera.panEffect.reset).toHaveBeenCalledTimes(2);
  });

  it.each([
    [true, 16, 16], [true, 1008, 592], [false, 16, 592], [false, 1008, 16],
  ] as const)("holds Locate at (%s reduced motion, %i, %i) when zoom makes both axes scrollable", (reduced, x, y) => {
    const { camera, scene } = fixture(reduced);
    scene["map"] = { ...scene["map"], width: 32, height: 19 };
    camera.displayWidth = 1440 / 1.25;
    camera.displayHeight = 900 / 1.25;
    scene["refreshCameraBounds"]();
    const resume = { remove: vi.fn() };
    scene["locating"] = { x, y, resume: resume as never };
    const steps = reduced ? 1 : 30;
    for (let i = 1; i <= steps; i++) {
      const zoom = 1.25 + 0.75 * i / steps;
      camera.displayWidth = camera.width / zoom;
      camera.displayHeight = camera.height / zoom;
      scene["refreshCameraBounds"]();
      expect(camera.centerOn).toHaveBeenLastCalledWith(x, y);
    }
    scene["refreshCameraBounds"]();
    expect(camera.centerOn).toHaveBeenCalledTimes(steps);
    expect(camera.panEffect.reset).not.toHaveBeenCalled();
    expect(scene["locating"]?.resume).toBe(resume);
    expect(resume.remove).not.toHaveBeenCalled();
  });

  it.each([true, false])("allows the pan to finish and uses the final zoom once (simultaneous finish %s)", together => {
    const { camera, scene } = fixture();
    scene["refreshCameraBounds"]();
    scene["locating"] = { x: 16, y: 16, resume: { remove: vi.fn() } as never };
    camera.panEffect.isRunning = true;
    camera.displayWidth = 800;
    scene["refreshCameraBounds"]();
    scene["refreshCameraBounds"]();
    expect(camera.centerOn).not.toHaveBeenCalled();
    expect(camera.panEffect.reset).not.toHaveBeenCalled();
    camera.panEffect.isRunning = false;
    if (together) camera.displayWidth = 720;
    scene["refreshCameraBounds"]();
    scene["refreshCameraBounds"]();
    expect(camera.centerOn).toHaveBeenCalledOnce();
    expect(camera.centerOn).toHaveBeenCalledWith(16, 16);
  });

  it("finishes an in-flight zoom and locate when motion is reduced without cancelling the floor fade", () => {
    const { camera, scene } = fixture();
    camera.panEffect.isRunning = camera.zoomEffect.isRunning = true;
    scene.apiSetReducedMotion(true);
    expect(camera.zoomEffect.reset).toHaveBeenCalledOnce();
    expect(camera.panEffect.reset).toHaveBeenCalledOnce();
    expect(camera.setZoom).toHaveBeenCalledWith(1.75);
    expect(camera.centerOn).toHaveBeenCalledWith(48, 96);
    expect(camera.fadeEffect.reset).not.toHaveBeenCalled();
  });

  it("takes self and the current roster at fade completion after a publication", async () => {
    const { store, camera, rebuild, loads, onSwap, view } = fixture();
    store.upsertPlayer(player("left"));
    const update = view.show("publication");
    loads[0].resolve(building("Revised"));
    await update;
    expect(camera.fadeOut).toHaveBeenCalledTimes(1);
    expect(onSwap).not.toHaveBeenCalled();
    store.removePlayer("left");
    store.upsertPlayer(player("joined"));
    store.teleportPlayer("self", 5, 7);
    camera.emit("black");
    expect(rebuild).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Revised" }),
      expect.objectContaining({ sessionId: "self", x: 5, y: 7 }),
      [player("joined")],
    );
    expect(onSwap).toHaveBeenCalledWith(rebuild.mock.calls[0][0]);
    expect(camera.fadeIn).toHaveBeenCalledTimes(1);
  });

  it.each(["stale first", "newest first", "stale failure"])("orders overlapping publications, %s", async (order) => {
    const { view, loads, signals, onSwap, rebuild, onUnavailable } = fixture(true);
    const a = view.show("publication");
    const b = view.show("publication");
    expect(signals[0].aborted).toBe(true);
    if (order === "newest first") {
      loads[1].resolve(building("new"));
      await b;
    }
    if (order === "stale failure") loads[0].reject(new Error("late"));
    else loads[0].resolve(building("old"));
    await a;
    expect(onUnavailable).not.toHaveBeenCalledWith(true);
    // Even after A finishes, another request for this floor must reuse B.
    const same = view.show("floor");
    expect(loads).toHaveLength(2);
    loads[1].resolve(building("new"));
    await Promise.all([b, same]);
    expect(onSwap).toHaveBeenCalled();
    expect(onSwap.mock.calls.every(([f]) => f.name === "new")).toBe(true);
    expect(rebuild.mock.calls.every(([f]) => f.name === "new")).toBe(true);
  });

  it("reuses a pending welcome fetch and renders only the latest elevator destination", async () => {
    const { view, store, camera, loads, rebuild } = fixture();
    const welcome = view.show("welcome");
    arrive(store, "ground");
    const change = view.show("floor");
    expect(loads).toHaveLength(1);
    loads[0].resolve(building("HQ"));
    await Promise.all([welcome, change]);
    arrive(store, "floor-1");
    await view.show("floor");
    expect(camera.listenerCount("black")).toBe(1);
    camera.emit("black");
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(rebuild.mock.calls[0][0].id).toBe("floor-1");
  });

  it("cannot finish a stale transition during a replacement fetch or after disposal", async () => {
    const { view, camera, loads, signals, rebuild, onSwap } = fixture();
    const old = view.show("welcome");
    loads[0].resolve(building("old"));
    await old;
    const update = view.show("publication");
    camera.emit("black");
    expect(rebuild).not.toHaveBeenCalled();
    view.dispose();
    expect(signals[1].aborted).toBe(true);
    loads[1].resolve(building("late"));
    await update;
    camera.emit("black");
    expect(onSwap).not.toHaveBeenCalled();
    expect(rebuild).not.toHaveBeenCalled();
  });

  it.each(["conn", "game", "store"] as const)("discards a pending fade after replacing only the %s", async (key) => {
    const { active, view, camera, rebuild, loads, onSwap } = fixture();
    const update = view.show("publication");
    loads[0].resolve(building("former"));
    await update;
    if (key === "game") active.game = new OfficeScene();
    if (key === "store") active.store = new Store("replacement");
    if (key === "conn") active.conn = {};
    camera.emit("black");
    expect(onSwap).not.toHaveBeenCalled();
    expect(rebuild).not.toHaveBeenCalled();
    await view.show("retry");
    expect(loads).toHaveLength(1);
  });

  it("drops a failed load from an inactive session before showing its retry control", async () => {
    const { active, view, loads, onUnavailable } = fixture();
    const update = view.show("publication");
    active.conn = {};
    loads[0].reject(new Error("late"));
    await update;
    expect(onUnavailable).not.toHaveBeenCalledWith(true);
  });

  it("switches to reduced motion during a fade and renders the replacement exactly once", async () => {
    const { view, camera, scene, loads, store, rebuild, onSwap } = fixture();
    const welcome = view.show("welcome");
    loads[0].resolve(building("HQ"));
    await welcome;
    expect(camera.listenerCount("black")).toBe(1);
    scene.apiSetReducedMotion(true);
    arrive(store, "ground");
    await view.show("floor");
    expect(camera.fadeEffect.reset).toHaveBeenCalledTimes(1);
    expect(camera.listenerCount("black")).toBe(0);
    camera.emit("black");
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(rebuild.mock.calls[0][0].id).toBe("ground");
    expect(onSwap).toHaveBeenCalledTimes(1);
    expect(camera.fadeIn).not.toHaveBeenCalled();
    expect(scene["floorPending"]).toBe(false);
  });

  it("never substitutes another floor and allows retry after a failure", async () => {
    const { view, loads, rebuild, scene, onUnavailable, camera } = fixture(true);
    const missing = view.show("welcome");
    loads[0].resolve({ ...building("other"), floors: [building("other").floors[0]] });
    await missing;
    expect(onUnavailable).toHaveBeenLastCalledWith(true);
    const failed = view.show("retry");
    loads[1].reject(new Error("offline"));
    await failed;
    expect(scene["floorPending"]).toBe(true);
    expect(rebuild).not.toHaveBeenCalled();
    const retry = view.show("retry");
    loads[2].resolve(building("back"));
    await retry;
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(camera.fadeOut).not.toHaveBeenCalled();
    expect(scene["floorPending"]).toBe(false);
    expect(onUnavailable).toHaveBeenLastCalledWith(false);
  });

  it.each([true, false])("publishes geometry only after a successful rebuild, then invalidates on disconnect (reduced %s)", async reduced => {
    const { store, view, scene, rebuild, camera, loads, onUnavailable } = fixture(reduced);
    const load = async (reason: "welcome" | "retry", name: string) => {
      const pending = view.show(reason);
      loads.at(-1)!.resolve(building(name));
      await pending;
      if (!reduced) camera.emit("black");
    };
    const during: unknown[] = [];
    rebuild.mockImplementationOnce(() => {
      during.push(store.get().floor, store.get().selfArea, scene["floorPending"]);
      store.setInteractPrompt("stale");
      throw new Error("missing texture");
    });
    await load("welcome", "broken");
    expect(during).toEqual([null, null, true]);
    expect(store.get()).toMatchObject({ floor: null, selfArea: null, interactPrompt: null });
    expect(scene["floorPending"]).toBe(true);
    expect(onUnavailable).toHaveBeenLastCalledWith(true);
    await load("retry", "fixed");
    expect(store.get().floor?.name).toBe("fixed");
    expect(scene["floorPending"]).toBe(false);
    store.setInteractPrompt("New floor");
    view.dispose();
    expect(store.get()).toMatchObject({ floor: null, selfArea: null, interactPrompt: null });
    expect(scene["floorPending"]).toBe(true);
  });

  it("reads a frame without effects and ignores an old acknowledgement on the same floor", async () => {
    const { view, store, loads, scene } = fixture();
    const callbacks: Parameters<OfficeScene["apiLoadFloor"]>[] = [];
    scene.apiLoadFloor = (...args) => { callbacks.push(args); };
    for (const name of ["Before", "After"]) {
      const change = view.show("publication");
      loads.at(-1)!.resolve(building(name));
      await change;
      const [read] = callbacks.at(-1)!;
      expect(read()?.floor.name).toBe(name);
      expect(read()?.floor.name).toBe(name);
      expect(store.get().floor).toBeNull();
      expect(scene["floorPending"]).toBe(true);
    }
    callbacks[0][1](true);
    expect(callbacks[0][0]()).toBeNull();
    expect(store.get().floor).toBeNull();
    callbacks[1][1](true);
    expect(store.get().floor?.name).toBe("After");
    expect(scene["floorPending"]).toBe(false);
    const next = view.show("publication");
    expect(store.get().floor).toBeNull();
    expect(store.get().selfArea).toBeNull();
    loads[2].reject(new Error("outage"));
    await next;
    expect(store.get().floor).toBeNull();
    expect(store.self()?.name).toBe("self");
  });

  it("does not guess a modern floor or accept an invalid self tile", async () => {
    const { view, store, loads, scene, rebuild, onUnavailable } = fixture(true);
    store.upsertPlayer({ ...player("self"), floorId: undefined });
    await view.show("welcome");
    expect(loads).toHaveLength(0);
    expect(onUnavailable).toHaveBeenLastCalledWith(true);
    store.upsertPlayer({ ...player("self"), x: -1 });
    const next = view.show("retry");
    loads[0].resolve(building("HQ"));
    await next;
    expect(scene["floorPending"]).toBe(true);
    expect(rebuild).not.toHaveBeenCalled();
    expect(onUnavailable).toHaveBeenLastCalledWith(true);
  });

  it("cancels a departing player's Locate and rejects camera actions during a handoff", () => {
    const { scene, camera } = fixture();
    const onLocateEnd = vi.fn(), remove = vi.fn(), locate = vi.fn();
    Object.assign(scene, {
      cb: { onLocateEnd }, locating: { sessionId: "leaving", resume: { remove } },
      portals: [{ x: 2, y: 4 }], locate,
    });
    scene.apiRemovePlayer("leaving");
    expect(remove).toHaveBeenCalledOnce();
    expect(onLocateEnd).toHaveBeenCalledOnce();
    expect(camera.panEffect.reset).toHaveBeenCalledOnce();
    scene.setFloorPending(true);
    scene["avatars"].set("self", { sprite: { x: 12, y: 14 } } as never);
    scene.apiPanToPlayer("self");
    expect(scene.apiPanToNearestPortal()).toBe(false);
    expect(locate).not.toHaveBeenCalled();
  });
});

describe("active map request", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("forwards the session token and abort signal only to the configured map endpoint", async () => {
    const response = new Response(JSON.stringify({ building: building("Team") }));
    const network = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", network);
    const { signal } = new AbortController();
    const result = await fetchBuilding("http://localhost:2567", "example", signal);
    expect(result.floors[0].name).toBe("Team");
    expect(network).toHaveBeenCalledWith("http://localhost:2567/api/maps/active", {
      signal, cache: "no-store", headers: { Authorization: "Bearer example" },
    });
  });
});
