import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDefaultBuilding, PresenceState, type Building, type PlayerSnapshot } from "@pixeloffice/shared";
import { FloorView, fetchBuilding } from "./floor-view";
import { localStep, receivePublication, receiveTeleport, type ActivePlan } from "./live-floor";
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
  let resolve!: (b: Building, revision?: number, storeId?: string) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<ActivePlan>((ok, fail) => {
    resolve = (building, revision, storeId) => ok({ building, revision, storeId });
    reject = fail;
  });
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
    fadeIn: vi.fn(), fadeOut: vi.fn(), fadeEffect: { reset: vi.fn(), isRunning: false },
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
  const onPhase = vi.fn();
  const handles = { conn: {}, game: scene, store };
  const active = { ...handles };
  const view = new FloorView({
    store, load, onPhase,
    isActive: () => active.conn === handles.conn && active.game === scene && active.store === store,
  });
  view.attach({
    setFloorPending: (pending) => scene.setFloorPending(pending),
    setActiveFloor: (read, done) => scene.apiLoadFloor(read, done),
  });
  return { active, store, scene, camera, rebuild, loads, signals, onSwap, onPhase, view };
}

describe("active building and scene handoff", () => {
  it("shows only the latest room destination while the engine starts, then waits for the actual swap", async () => {
    const store = new Store("self");
    const office = buildDefaultBuilding();
    const summary = { ...office, revision: 3 };
    const [first, next] = office.floors;
    store.welcome({
      self: { ...player("self"), floorId: first.id }, building: summary, players: [], events: [], meeting: null,
    });
    const onPhase = vi.fn();
    const load = vi.fn(async () => ({ building: office, revision: 3 }));
    const view = new FloorView({ store, load, isActive: () => true, onPhase });
    await view.show("welcome");
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "pending", floorName: first.name });
    arrive(store, next.id);
    await view.show("floor");
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "pending", floorName: next.name });
    expect(load).not.toHaveBeenCalled();

    const swap = vi.fn();
    const pending = vi.fn();
    view.attach({ setActiveFloor: swap, setFloorPending: pending });
    await view.show("welcome");
    expect(load).toHaveBeenCalledOnce();
    expect(store.get().floor).toBeNull();
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "pending", floorName: next.name });
    const [read, done] = swap.mock.calls[0];
    expect(read().floor.id).toBe(next.id);
    done(true);
    expect(pending.mock.calls).toEqual([[true], [false]]);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "accepted" });
    expect(store.get().floor?.id).toBe(next.id);
    done(false);
    expect(onPhase.mock.calls.filter(([s]) => s.phase === "accepted")).toHaveLength(1);
  });

  it("opens a legacy map only on game readiness and ignores a retired boot", async () => {
    const store = new Store("self");
    store.welcome({ self: { ...player("self"), floorId: undefined }, players: [], events: [], meeting: null });
    const onPhase = vi.fn();
    const load = vi.fn();
    const game = { setActiveFloor: vi.fn(), setFloorPending: vi.fn() };
    const view = new FloorView({ store, load, isActive: () => true, onPhase });
    await view.show("welcome");
    expect(onPhase.mock.calls).toEqual([[{ phase: "pending" }]]);
    view.attach(game);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "accepted" });
    expect(load).not.toHaveBeenCalled();
    expect(game.setActiveFloor).not.toHaveBeenCalled();

    const late = new FloorView({ store, load, isActive: () => true, onPhase });
    await late.show("welcome");
    late.dispose();
    late.attach(game);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "pending" });
    expect(load).not.toHaveBeenCalled();
  });

  it("uses a generic pending message when the room cannot uniquely name the floor", async () => {
    const { store, onPhase, view, loads } = fixture(true);
    const office = buildDefaultBuilding();
    const floor = { id: "floor-2", name: "South", index: 2 };
    store.welcome({
      self: player("self"), players: [], events: [], meeting: null,
      building: { id: office.id, name: "New", floors: [floor, { ...floor, name: "North" }] },
    });
    const request = view.show("welcome");
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "pending" });
    loads[0].reject(new Error("offline"));
    await request;
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
  });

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

  it("finishes an in-flight zoom and locate without touching an idle fade", () => {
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
      [{ x: 32, y: 31 }],
    );
    expect(onSwap).toHaveBeenCalledWith(rebuild.mock.calls[0][0]);
    expect(camera.fadeIn).toHaveBeenCalledTimes(1);
  });

  it.each(["stale first", "newest first", "stale failure"])("orders overlapping publications, %s", async (order) => {
    const { view, loads, signals, onSwap, rebuild, onPhase } = fixture(true);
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
    expect(onPhase).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "unavailable" }));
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
    expect(rebuild.mock.calls[0][3]).toEqual([{ x: 19, y: 27 }, { x: 25, y: 27 }]);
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
    const { active, view, loads, onPhase } = fixture();
    const update = view.show("publication");
    active.conn = {};
    loads[0].reject(new Error("late"));
    await update;
    expect(onPhase).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "unavailable" }));
  });

  it("finishes the current fade immediately with the latest frame before a later switch", async () => {
    const { view, camera, scene, loads, store, rebuild, onSwap } = fixture();
    const welcome = view.show("welcome");
    loads[0].resolve(building("HQ"));
    await welcome;
    const stale = camera.listeners("black")[0];
    store.teleportPlayer("self", 7, 9);
    store.upsertPlayer(player("joined"));
    camera.fadeEffect.reset.mockImplementationOnce(() => {
      expect(scene["reducedMotion"]).toBe(true);
      expect(camera.listenerCount("black")).toBe(0);
      stale();
    });
    scene.apiSetReducedMotion(true);
    expect(onSwap).toHaveBeenCalledOnce();
    expect(store.get().floor?.id).toBe("floor-2");
    expect(scene["floorPending"]).toBe(false);
    expect(rebuild).toHaveBeenCalledWith(
      expect.objectContaining({ name: "HQ" }), expect.objectContaining({ x: 7, y: 9 }),
      [player("joined")], [{ x: 32, y: 31 }],
    );
    stale();
    scene.apiSetReducedMotion(false);
    scene.apiSetReducedMotion(true);
    arrive(store, "ground");
    await view.show("floor");
    expect(camera.fadeEffect.reset).toHaveBeenCalledTimes(1);
    expect(camera.listenerCount("black")).toBe(0);
    camera.emit("black");
    expect(rebuild).toHaveBeenCalledTimes(2);
    expect(rebuild.mock.calls[1][0].id).toBe("ground");
    expect(onSwap).toHaveBeenCalledTimes(2);
    expect(camera.fadeIn).not.toHaveBeenCalled();
    expect(scene["floorPending"]).toBe(false);
  });

  it("stops only the reveal when the renderer already accepted the frame", async () => {
    const { view, camera, scene, loads, rebuild, onSwap } = fixture();
    const welcome = view.show("welcome");
    loads[0].resolve(building("HQ"));
    await welcome;
    const stale = camera.listeners("black")[0];
    camera.emit("black");
    camera.fadeEffect.isRunning = true;
    scene.apiSetReducedMotion(true);
    expect(camera.fadeEffect.reset).toHaveBeenCalledOnce();
    stale();
    expect(camera.fadeIn).toHaveBeenCalledOnce();
    expect(rebuild).toHaveBeenCalledOnce();
    expect(onSwap).toHaveBeenCalledOnce();
    expect(scene["floorPending"]).toBe(false);
  });

  it("keeps a real load pending and uses the current setting only when its geometry arrives", async () => {
    const { view, camera, scene, loads, store, onSwap } = fixture();
    const welcome = view.show("welcome");
    for (const value of [true, false, true]) scene.apiSetReducedMotion(value);
    expect(store.get().floor).toBeNull();
    expect(scene["floorPending"]).toBe(true);
    expect(onSwap).not.toHaveBeenCalled();
    loads[0].resolve(building("HQ"));
    await welcome;
    expect(onSwap).toHaveBeenCalledOnce();
    expect(camera.fadeOut).not.toHaveBeenCalled();
    expect(camera.fadeIn).not.toHaveBeenCalled();
  });

  it.each(["replacement", "disposal"] as const)("fences a retained fade callback after %s", async reason => {
    const { view, camera, scene, loads, rebuild, store, onSwap, onPhase } = fixture();
    const welcome = view.show("welcome");
    loads[0].resolve(building("Old"));
    await welcome;
    const stale = camera.listeners("black")[0];
    if (reason === "replacement") {
      arrive(store, "ground");
      await view.show("floor");
    } else view.dispose();
    stale();
    expect(rebuild).not.toHaveBeenCalled();
    expect(camera.listenerCount("black")).toBe(reason === "replacement" ? 1 : 0);
    scene.apiSetReducedMotion(true);
    stale();
    expect(onSwap).toHaveBeenCalledTimes(reason === "replacement" ? 1 : 0);
    expect(onPhase.mock.calls.filter(([state]) => state.phase === "accepted")).toHaveLength(reason === "replacement" ? 1 : 0);
    expect(store.get().floor?.id).toBe(reason === "replacement" ? "ground" : undefined);
    expect(camera.fadeIn).not.toHaveBeenCalled();
  });

  it("discards the interrupted swap if resetting the camera starts a newer load", async () => {
    const { view, scene, camera, loads, store, rebuild } = fixture();
    const welcome = view.show("welcome");
    loads[0].resolve(building("Retired"));
    await welcome;
    let replacement: Promise<void> | undefined;
    camera.fadeEffect.reset.mockImplementationOnce(() => {
      replacement = view.show("publication");
    });
    scene.apiSetReducedMotion(true);
    expect(rebuild).not.toHaveBeenCalled();
    expect(store.get().floor).toBeNull();
    expect(scene["floorPending"]).toBe(true);
    loads[1].resolve(building("Current"));
    await replacement;
    expect(rebuild).toHaveBeenCalledOnce();
    expect(store.get().floor?.name).toBe("Current");
    expect(camera.fadeIn).not.toHaveBeenCalled();
  });

  it("drops the callback when fade-out fails to start", async () => {
    const { view, scene, camera, loads, onPhase, rebuild } = fixture();
    camera.fadeOut.mockImplementationOnce(() => { throw new Error("camera unavailable"); });
    const welcome = view.show("welcome");
    loads[0].resolve(building("HQ"));
    await welcome;
    expect(camera.listenerCount("black")).toBe(0);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
    scene.apiSetReducedMotion(true);
    expect(rebuild).not.toHaveBeenCalled();
    expect(scene["floorPending"]).toBe(true);
  });

  it("keeps failed instant completion locked until a successful retry", async () => {
    const { view, camera, scene, loads, rebuild, store, onSwap, onPhase } = fixture();
    rebuild.mockImplementationOnce(() => { throw new Error("missing texture"); });
    const welcome = view.show("welcome");
    loads[0].resolve(building("Broken"));
    await welcome;
    const stale = camera.listeners("black")[0];
    scene.apiSetReducedMotion(true);
    expect(store.get().floor).toBeNull();
    expect(scene["floorPending"]).toBe(true);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
    const retry = view.show("retry");
    stale();
    expect(onSwap).not.toHaveBeenCalled();
    loads[1].resolve(building("Recovered"));
    await retry;
    expect(onSwap).toHaveBeenCalledOnce();
    expect(store.get().floor?.name).toBe("Recovered");
    expect(camera.fadeIn).not.toHaveBeenCalled();
  });

  it("does not start an old reveal when acceptance synchronously begins a new handoff", async () => {
    const { view, camera, scene, loads, store, onSwap } = fixture();
    let replacement: Promise<void> | undefined;
    const stop = store.subscribe(state => {
      if (state.floor?.name === "Old") replacement = view.show("publication");
    });
    const welcome = view.show("welcome");
    loads[0].resolve(building("Old"));
    await welcome;
    camera.emit("black");
    expect(camera.fadeIn).not.toHaveBeenCalled();
    expect(scene["floorPending"]).toBe(true);
    expect(store.get().floor).toBeNull();
    loads[1].resolve(building("New"));
    await replacement;
    camera.emit("black");
    stop();
    expect(camera.fadeIn).toHaveBeenCalledOnce();
    expect(store.get().floor?.name).toBe("New");
    expect(onSwap).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("never retries a throwing completion as a second failure (interrupted %s)", interrupted => {
    const { scene, camera } = fixture();
    const done = vi.fn(() => { throw new Error("owner retired"); });
    scene.apiLoadFloor(() => null, done);
    expect(() => interrupted ? scene.apiSetReducedMotion(true) : camera.emit("black")).toThrow("owner retired");
    camera.emit("black");
    expect(done.mock.calls).toEqual([[false]]);
    expect(camera.fadeEffect.reset).toHaveBeenCalledOnce();
    expect(camera.fadeIn).not.toHaveBeenCalled();
  });

  it("never substitutes another floor and allows retry after a failure", async () => {
    const { view, loads, rebuild, scene, onPhase, camera } = fixture(true);
    const missing = view.show("welcome");
    loads[0].resolve({ ...building("other"), floors: [building("other").floors[0]] });
    await missing;
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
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
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "accepted" });
  });

  it.each([true, false])("publishes geometry only after a successful rebuild, then invalidates on disconnect (reduced %s)", async reduced => {
    const { store, view, scene, rebuild, camera, loads, onPhase } = fixture(reduced);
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
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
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
    const { view, store, loads, scene, rebuild, onPhase } = fixture(true);
    store.upsertPlayer({ ...player("self"), floorId: undefined });
    await view.show("welcome");
    expect(loads).toHaveLength(0);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
    store.upsertPlayer({ ...player("self"), x: -1 });
    const next = view.show("retry");
    loads[0].resolve(building("HQ"));
    await next;
    expect(scene["floorPending"]).toBe(true);
    expect(rebuild).not.toHaveBeenCalled();
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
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

describe("versioned floor handoff", () => {
  const office = building("Office");
  const overview = (revision: number) => ({
    id: office.id, revision, name: office.name, floors: office.floors.map(({ id, name, index }) => ({ id, name, index })),
  });
  const event = { id: "new", title: "Coffee", areaName: "Coffee Area", type: "COFFEE_BREAK" as const,
    participantIds: [], startTime: 0, endTime: 5_000 };
  const publish = (revision: number) => ({
    activeBuildingId: office.id, building: overview(revision),
    floor: {
      selfFloorId: "floor-2", x: 13, y: 14, dir: "right" as const,
      players: [player("new")], events: [event],
    },
  });
  const move = { x: 14, y: 14, dir: "right" as const, moving: true };
  function welcome(store: Store, revision = 1) {
    store.welcome({
      building: overview(revision), self: player("self"), players: [player("old")],
      events: [{ ...event, id: "old" }], meeting: null,
    });
  }

  const storeA = "ff880754-4527-4897-9fba-d227c5704f61";
  const storeB = "b11b7e38-5d0c-44f6-a42a-c4252409f692";
  const admitted = (store: Store, storeId: string) => store.welcome({
    building: { ...overview(1), storeId }, self: player("self"), players: [], events: [], meeting: null,
  });

  it("rejects another boot's geometry even when plan, revision and floor match, then accepts a matched retry", async () => {
    const { store, view, loads, rebuild, onPhase, camera } = fixture();
    admitted(store, storeA);
    const different = structuredClone(office);
    const row = different.floors[2].solid[14];
    row[13] = !row[13];
    for (const id of [storeB, undefined, "not-a-store"]) {
      const pending = view.show("welcome");
      loads.at(-1)!.resolve(different, 1, id);
      await pending;
      expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
      expect(localStep(store, move)).toBeNull();
      expect(rebuild).not.toHaveBeenCalled();
    }
    const next = view.show("retry");
    loads.at(-1)!.resolve(office, 1, storeA);
    await next;
    camera.emit("black");
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(store.get().floor?.solid[14][13]).toBe(office.floors[2].solid[14][13]);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "accepted" });
  });

  it("rejects a malformed binding and refuses to upgrade a draft-only session via HTTP", async () => {
    for (const id of [undefined, "bad"]) {
      const { store, view, loads, onPhase, rebuild } = fixture();
      if (id) admitted(store, id); else welcome(store);
      const pending = view.show("welcome");
      loads[0].resolve(office, 1, id ?? storeB);
      await pending;
      expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
      expect(rebuild).not.toHaveBeenCalled();
    }
  });

  it("requires the admitted floor even if the HTTP document contains a matching ID", async () => {
    const { store, view, loads, onPhase, rebuild } = fixture();
    store.welcome({
      building: { ...overview(1), storeId: storeA, floors: [] },
      self: player("self"), players: [], events: [], meeting: null,
    });
    const pending = view.show("welcome");
    loads[0].resolve(office, 1, storeA);
    await pending;
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("locks an accepted map on an incompatible update until an authoritative baseline", async () => {
    const { store, view, loads, scene, rebuild, onPhase } = fixture(true);
    admitted(store, storeA);
    const enter = view.show("welcome");
    loads[0].resolve(office, 1, storeA);
    await enter;
    expect(localStep(store, move)?.layoutRevision).toBe(1);
    store.setInteractPrompt("Play", "station");
    const same = { ...publish(1), building: { ...overview(1), storeId: storeA } };
    expect(receivePublication(store, same)).toBe(false);
    expect(localStep(store, move)).toBeTruthy();

    const wrong = { ...publish(2), building: { ...overview(2), storeId: storeB } };
    expect(receivePublication(store, wrong)).toBe(false);
    expect(store.requiresBaseline).toBe(true);
    expect(store.get()).toMatchObject({ floor: null, interactGameId: null, interactPrompt: null });
    expect(store.get().building).toMatchObject({ revision: 1, storeId: storeA });
    expect(localStep(store, move)).toBeNull();
    await view.show("publication");
    arrive(store, "floor-2");
    for (const reason of ["floor", "retry", "welcome"] as const) await view.show(reason);
    expect(scene["floorPending"]).toBe(true);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: false });
    expect(loads).toHaveLength(1);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(receivePublication(store, same)).toBe(false);
    expect(store.requiresBaseline).toBe(true);
    store.acceptFloor(office.floors[2]);
    expect(localStep(store, move)).toBeNull();

    expect(receivePublication(store, { ...wrong, building: { ...overview(2), storeId: storeA } })).toBe(true);
    expect(store.requiresBaseline).toBe(false);
    const next = view.show("publication");
    loads[1].resolve(office, 2, storeA);
    await next;
    expect(rebuild).toHaveBeenCalledTimes(2);
    expect(localStep(store, move)?.layoutRevision).toBe(2);
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "accepted" });
  });

  it.each(["fetch", "fade"])("retires the old %s even if it finishes after a foreign room baseline", async stage => {
    const { store, view, loads, signals, camera, rebuild, onPhase } = fixture();
    admitted(store, storeA);
    const original = view.show("welcome");
    if (stage === "fade") { loads[0].resolve(office, 1, storeA); await original; }
    const wrong = { ...publish(2), building: { ...overview(2), storeId: storeB } };
    expect(receivePublication(store, wrong)).toBe(false);
    expect(store.requiresBaseline).toBe(true);
    await view.show("publication");
    expect(signals[0].aborted).toBe(true);
    loads[0].resolve(office, 1, storeA);
    await original;
    camera.emit("black");
    expect(rebuild).not.toHaveBeenCalled();
    expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: false });
    expect(localStep(store, move)).toBeNull();
    admitted(store, storeB);
    expect(store.requiresBaseline).toBe(false);
    const next = view.show("welcome");
    loads[1].resolve(office, 1, storeB);
    await next;
    camera.emit("black");
    expect(localStep(store, move)).toBeTruthy();
    expect(rebuild).toHaveBeenCalledOnce();
  });

  it("does not treat old same-office messages as a recovery or as new work", () => {
    const { store } = fixture();
    welcome(store, 2);
    store.acceptFloor(office.floors[2]);
    for (const n of [1, 2]) expect(receivePublication(store, publish(n))).toBe(false);
    expect(localStep(store, move)?.layoutRevision).toBe(2);
    expect(receivePublication(store, { ...publish(5), floor: undefined })).toBe(false);
    expect(store.requiresBaseline).toBe(true);
    expect(localStep(store, move)).toBeNull();
    expect(receivePublication(store, publish(4))).toBe(false);
    expect(store.requiresBaseline).toBe(true);
    expect(receivePublication(store, publish(5))).toBe(true);
    expect(store.get().building?.revision).toBe(5);
    expect(store.requiresBaseline).toBe(false);
  });

  it("cannot switch the admitted office via a newer room message", () => {
    const { store } = fixture();
    admitted(store, storeA);
    const next = publish(2);
    for (const storeId of [undefined, storeB, "bad"]) {
      expect(receivePublication(store, { ...next, building: { ...next.building, storeId } })).toBe(false);
      expect(store.get().building).toMatchObject({ revision: 1, storeId: storeA });
      expect(store.otherPlayers()).toEqual([]);
    }
    expect(receivePublication(store, { ...next, building: { ...next.building, storeId: storeA } })).toBe(true);
    expect(store.get().building?.revision).toBe(2);
    expect(store.otherPlayers().map(p => p.sessionId)).toEqual(["new"]);
  });

  it("applies a publication once during boot, replacing a prediction, peers and events in one notification", async () => {
    const { store, view, loads, camera, rebuild, signals } = fixture();
    welcome(store);
    store.acceptFloor(office.floors[2]);
    store.setInteractPrompt("Play", "old");
    store.movePlayer("self", 12, 13, "up", true);
    store.setPresence("self", PresenceState.FOCUS, "MANUAL");
    const frames: unknown[] = [];
    store.subscribe(s => frames.push({
      revision: s.building?.revision, self: { ...store.self() }, peers: store.otherPlayers().map(p => p.sessionId),
      events: [...s.events.keys()], floor: s.floor, area: s.selfArea, prompt: s.interactPrompt, game: s.interactGameId,
    }));
    expect(receivePublication(store, publish(3))).toBe(true);
    expect(frames).toEqual([{
      revision: 3,
      self: { ...player("self"), x: 13, dir: "right", presence: "FOCUS", source: "MANUAL" },
      peers: ["new"], events: ["new"], floor: null, area: null, prompt: null, game: null,
    }]);
    expect(localStep(store, move)).toBeNull();
    const current = view.show("welcome");
    store.removePlayer("new");
    store.upsertPlayer(player("late"));
    store.removeEvent("new");
    store.teleportPlayer("self", 11, 14);
    for (const duplicate of [publish(3), publish(1), { activeBuildingId: office.id }]) {
      expect(receivePublication(store, duplicate)).toBe(false);
    }
    expect(signals[0].aborted).toBe(false);
    loads[0].resolve(office, 3);
    await current;
    camera.emit("black");
    expect(rebuild).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ x: 11, y: 14 }),
      [player("late")], [{ x: 32, y: 31 }]);
    expect(store.get().events.size).toBe(0);
    expect(localStep(store, move)).toEqual({ ...move, layoutRevision: 3, floorId: "floor-2" });
  });

  it.each([["other", 3], [office.id, 2], [office.id, 4], [office.id, undefined], [office.id, "3"]] as const)(
    "pauses through a mismatched active read (%s, %s) and accepts only the exact retry", async (id, revision) => {
      const { store, view, loads, rebuild, scene, onPhase } = fixture(true);
      welcome(store, 3);
      const first = view.show("welcome");
      loads[0].resolve({ ...office, id }, revision as number);
      await first;
      expect(store.get().floor).toBeNull();
      expect(scene["floorPending"]).toBe(true);
      expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
      expect(rebuild).not.toHaveBeenCalled();
      const retry = view.show("retry");
      loads[1].resolve(office, 3);
      await retry;
      expect(onPhase).toHaveBeenLastCalledWith({ phase: "accepted" });
      expect(scene["floorPending"]).toBe(false);
      expect(rebuild).toHaveBeenCalledOnce();
      expect(rebuild.mock.calls[0][0]).toBe(store.get().floor);
      expect(store.get().floor?.portals?.[0].label).toBe("Elevator ↓ 1 · Office");
      expect(office.floors[2].portals[0]).not.toHaveProperty("label");
    },
  );

  it("never rewinds a newer prediction for an old step, but applies real teleports and current corrections", async () => {
    const { store, view, loads } = fixture(true);
    welcome(store, 1);
    expect(receivePublication(store, publish(2))).toBe(true);
    const current = view.show("publication");
    const correction = { sessionId: "self", x: 13, y: 14, supersededBy: { floorId: "floor-2", revision: 2 } };
    expect(receiveTeleport(store, { sessionId: "self", x: 10, y: 14 })).toBe(true);
    expect(receiveTeleport(store, correction)).toBe(false);
    loads[0].resolve(office, 2);
    await current;
    expect(store.self()?.x).toBe(10);
    store.movePlayer("self", 11, 14, "right", true);
    expect(receiveTeleport(store, correction)).toBe(false);
    expect(store.self()?.x).toBe(11);
    expect(receiveTeleport(store, { sessionId: "self", x: 10, y: 14 })).toBe(true);
    expect(store.self()?.x).toBe(10);
    expect(receiveTeleport(store, { sessionId: "new", x: 9, y: 14 })).toBe(true);
    expect(store.otherPlayers()[0].x).toBe(9);
  });

  it("waits for a leading HTTP revision's baseline and coalesces a subsequent lift ride", async () => {
    const { store, view, loads, signals, rebuild, scene } = fixture(true);
    welcome(store);
    const ahead = view.show("welcome");
    loads[0].resolve(office, 2);
    await ahead;
    expect(scene["floorPending"]).toBe(true);
    expect(receivePublication(store, publish(2))).toBe(true);
    const loading = view.show("publication");
    arrive(store, "ground");
    const elevator = view.show("floor");
    expect(loads).toHaveLength(2);
    expect(signals[1].aborted).toBe(false);
    loads[1].resolve(office, 2);
    await Promise.all([loading, elevator]);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(store.get().floor?.id).toBe("ground");
    expect(localStep(store, move)).toMatchObject({ floorId: "ground", layoutRevision: 2 });
  });

  it("cannot overwrite a new plan with a slow response or resurrect it after a reconnect", async () => {
    const old = fixture(true);
    welcome(old.store, 9);
    const request = old.view.show("welcome");
    const update = publish(10);
    update.building.id = update.activeBuildingId = "second-plan";
    expect(receivePublication(old.store, update)).toBe(true);
    const next = old.view.show("publication");
    expect(old.signals[0].aborted).toBe(true);
    old.loads[0].resolve(office, 9);
    await request;
    expect(old.rebuild).not.toHaveBeenCalled();
    old.view.dispose();
    const fresh = fixture(true);
    welcome(fresh.store);
    const reset = fresh.view.show("welcome");
    fresh.loads[0].resolve(office, 1);
    await reset;
    old.loads[1].resolve({ ...office, id: "second-plan" }, 10);
    await next;
    expect(old.rebuild).not.toHaveBeenCalled();
    expect(localStep(fresh.store, move)).toMatchObject({ layoutRevision: 1 });
  });

  it("never installs a malformed, wrong-floor or inconsistent baseline or moves its recipient", () => {
    const { store } = fixture();
    welcome(store);
    const change = vi.fn();
    store.subscribe(change);
    const newer = publish(2);
    for (const update of [
      publish(NaN), publish(1.5), publish(Number.MAX_SAFE_INTEGER + 1),
      { ...newer, activeBuildingId: "different" }, { ...newer, floor: undefined },
      { ...newer, floor: { ...newer.floor, selfFloorId: "ground" } },
    ]) expect(receivePublication(store, update)).toBe(false);
    expect(change).not.toHaveBeenCalled();
    expect(store.self()?.floorId).toBe("floor-2");
  });

  it("keeps the map unavailable when only HTTP knows the revision, including on retry", async () => {
    const { store, view, loads, rebuild, scene, onPhase } = fixture(true);
    // The intermediate release included the right plan ID and floors in
    // WELCOME, but only /active carried a revision. A newer HTTP server
    // paired with a lagging room looks exactly the same.
    const { id, name, floors } = overview(3);
    store.welcome({
      building: { id, name, floors }, self: player("self"), players: [], events: [], meeting: null,
    });
    for (const reason of ["welcome", "retry"] as const) {
      const request = view.show(reason);
      loads.at(-1)!.resolve(office, 3);
      await request;
      expect(store.get().building?.revision).toBeUndefined();
      expect(onPhase).toHaveBeenLastCalledWith({ phase: "unavailable", retry: true });
      expect(store.get().floor).toBeNull();
      expect(localStep(store, move)).toBeNull();
      expect(scene["floorPending"]).toBe(true);
      expect(rebuild).not.toHaveBeenCalled();
    }
    expect(loads).toHaveLength(2);
    // Only a new room baseline can establish which revision is safe.
    expect(receivePublication(store, publish(3))).toBe(true);
    const next = view.show("publication");
    loads[2].resolve(office, 3);
    await next;
    expect(rebuild).toHaveBeenCalledOnce();
    expect(localStep(store, move)).toMatchObject({ layoutRevision: 3 });
  });

  it("still accepts an unversioned map change on a legacy connection", async () => {
    const { view, store, loads } = fixture(true);
    expect(receivePublication(store, { activeBuildingId: "other" })).toBe(true);
    const change = view.show("publication");
    loads[0].resolve({ ...office, id: "other" });
    await change;
    expect(localStep(store, move)).toEqual(move);
    expect(store.otherPlayers()).toEqual([]);
    expect(store.self()?.floorId).toBe("floor-2");
  });
});

describe("active map request", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("carries the room binding through HTTP decoding without adopting it as a new baseline", async () => {
    const storeId = "ff880754-4527-4897-9fba-d227c5704f61";
    const response = Response.json({ building: building("Team"), revision: 3, storeId });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const result = await fetchBuilding("https://office.test", null, new AbortController().signal);
    expect(result).toMatchObject({ storeId, revision: 3 });
  });

  it("forwards the session token and abort signal only to the configured map endpoint", async () => {
    const response = new Response(JSON.stringify({ building: building("Team"), revision: 24 }));
    const network = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", network);
    const { signal } = new AbortController();
    const result = await fetchBuilding("http://localhost:2567", "example", signal);
    expect(result.building.floors[0].name).toBe("Team");
    expect(result.revision).toBe(24);
    expect(network).toHaveBeenCalledWith("http://localhost:2567/api/maps/active?windowWeave=1", {
      signal, cache: "no-store", headers: { Authorization: "Bearer example" },
    });
  });
});
