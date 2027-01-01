// Phaser uses eventemitter3 to invoke listeners with the supplied scene context.
import { EventEmitter } from "eventemitter3";
import { expect, it, vi } from "vitest";
import { EMOTES, PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { AvatarLabels } from "./avatar-labels";
import { BUBBLE_MS, EMOTE_MS } from "./constants";
import { OfficeScene } from "./scene";
import { SYMBOL_SHEET, SYMBOL_SIZE } from "./office-symbols";

// Real scene and effect owners. Stand in for Phaser's clock and draw calls.
vi.mock("phaser", () => ({ default: {
  Scene: class {},
  Core: { Events: { BLUR: "blur", HIDDEN: "hidden", VISIBLE: "visible" } },
  Cameras: { Scene2D: { Events: { PRE_RENDER: "camera", FADE_OUT_COMPLETE: "black" } } },
  Scenes: { Events: { SHUTDOWN: "shutdown", DESTROY: "destroy", PRE_RENDER: "scene" } },
  Input: { Keyboard: { KeyCodes: {} } },
} }));

class Surface {
  visible = true;
  x = 0;
  y = 0;
  scale = 1;
  text = "";
  height = 16;
  frame?: string;
  get width() { return this.frame ? SYMBOL_SIZE : this.text.length * 7; }
  context = { measureText: vi.fn((text: string) => ({ width: text.length * 7 })) };
  anims = { stop: vi.fn() };
  setPosition(x: number, y: number) { this.x = x; this.y = y; return this; }
  setVisible(show: boolean) { this.visible = show; return this; }
  setScale(k: number) { this.scale = k; return this; }
  setText(text: string) { this.text = text; return this; }
  setOrigin() { return this; }
  setDepth() { return this; }
  fillStyle() { return this; }
  fillRect(_x: number, _y: number, _w: number, _h: number) { return this; }
  setTexture() { return this; }
  setFrame(frame: string) { this.frame = frame; return this; }
  play() {}
  add() {}
  destroy = vi.fn();
  clear = vi.fn();
}

function peer(isNpc = false): PlayerSnapshot {
  return { sessionId: "guest", userId: "guest", x: 7, y: 8, name: "Sam", department: "Design", dir: "left",
    presence: PresenceState.AVAILABLE, source: "SYSTEM", avatarId: "ruby", isNpc };
}

function fixture(reducedMotion = false) {
  const camera = Object.assign(new EventEmitter(), {
    width: 720, height: 640, x: 0, y: 0, zoomX: 1, zoomY: 1, left: -100, top: -40,
    setZoom: vi.fn(), setBackgroundColor: vi.fn(), panEffect: { reset: vi.fn(), isRunning: false },
    zoomEffect: { isRunning: false },
    getWorldPoint: (_x: number, _y: number, point = { x: 0, y: 0 }): { x: number; y: number } =>
      Object.assign(point, { x: camera.left, y: camera.top }),
  });
  const scene = new OfficeScene();
  const events = new EventEmitter();
  const ink = new Surface();
  const image = (x = 0, y = 0) => new Surface().setPosition(x, y);
  const texts: Surface[] = [], symbols: Surface[] = [];
  const timer = vi.fn((delay: number, fire: () => void) => ({ delay, fire, remove: vi.fn() }));
  const tween = vi.fn(() => ({ stop: vi.fn() }));
  const key = () => Object.assign(new EventEmitter(), { isDown: false, reset: vi.fn() });
  Object.assign(scene, {
    cameras: { main: camera }, events, game: { events: new EventEmitter() },
    input: { keyboard: {
      addKey: key, resetKeys: vi.fn(),
    } },
    add: { graphics: () => ink, container: image, sprite: image,
      image(x: number, y: number, key: string, frame: string) {
        const el = image(x, y);
        if (key === SYMBOL_SHEET) symbols.push(el.setFrame(frame));
        return el;
      },
      text(x: number, y: number, text: string) {
        const el = image(x, y).setText(text);
        texts.push(el);
        return el;
      } },
    time: { delayedCall: timer }, tweens: { add: tween },
  });
  scene.init({
    self: { ...peer(), sessionId: "self" }, cb: { onLocalMove: vi.fn(), onAreaChange: vi.fn() },
    waitForFloor: true, reducedMotion,
  });
  scene.create();
  scene.setFloorPending(false);
  const render = () => camera.emit("camera");
  return { scene, camera, events, render, texts, symbols, timer, tween, ink };
}

it("applies reduced motion to labels before the first frame", () => {
  const reduced = vi.spyOn(AvatarLabels.prototype, "setReduced");
  try {
    fixture(true);
    expect(reduced.mock.calls).toEqual([[true]]);
  } finally {
    reduced.mockRestore();
  }
});

it.each(["shutdown", "destroy"])("retires a pending fade on scene %s", event => {
  const { scene, events, camera } = fixture();
  const reset = vi.fn();
  Object.assign(camera, { fadeOut: vi.fn(), fadeEffect: { reset } });
  const read = vi.fn(() => null), done = vi.fn();
  scene.apiLoadFloor(read, done);
  const [held] = camera.listeners("black");
  events.emit(event);
  expect(camera.listenerCount("black")).toBe(0);
  expect(reset).toHaveBeenCalledOnce();
  held();
  expect(read).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
});

it("distinguishes a solid Self tick from a split Locate tick within three pixels", () => {
  const { scene, ink } = fixture();
  const labels = new AvatarLabels(scene);
  const self = labels.add("self", true, "Self");
  const target = labels.add("target", false, "Target");
  target.located = true;
  const mark = { name: { x: 50, y: 30, w: 3, h: 12 }, short: true, marker: true,
    anchor: { below: false, side: 0, rise: 0 } };
  const rect = vi.spyOn(ink, "fillRect");
  self.paint(mark);
  expect(rect.mock.calls).toEqual([[50, 30, 3, 12], [51, 31, 1, 10]]);
  rect.mockClear();
  target.paint(mark);
  expect(rect.mock.calls).toEqual([[50, 30, 3, 5], [51, 31, 1, 3], [50, 37, 3, 5], [51, 38, 1, 3]]);
  labels.destroy();
});

it("projects at the current camera origin and zoom, skips idle frames and invalidates on profile changes", () => {
  const { scene, camera, render, texts, symbols, ink } = fixture();
  scene.apiAddPlayer(peer());
  render();
  const [name] = texts;
  expect(name.x).toBeCloseTo(340, 0);
  expect(symbols).toHaveLength(0);
  for (let i = 0; i < 120; i++) render();
  expect(ink.clear).toHaveBeenCalledTimes(1);
  expect(name.context.measureText).not.toHaveBeenCalled();
  camera.left += 100;
  camera.zoomX = camera.zoomY = 2;
  render();
  expect(name.x).toBeCloseTo(480, 0);
  scene.apiSetPresence("guest", PresenceState.FOCUS);
  scene.apiUpdatePlayer("guest", { ...peer(), name: "新しい名前", avatarId: "emerald" });
  render();
  expect(ink.clear).toHaveBeenCalledTimes(3);
  expect(name.text).toBe("新しい名前");
  const [badge] = symbols;
  expect(badge.frame).toBe("HEADPHONES");
  expect(badge.visible).toBe(true);
  expect(badge.x).toBeGreaterThan(name.x);
  camera.width = 210;
  render();
  expect(name.visible || badge.visible).toBe(false);
});

it("caches a measured short label across changes of camera position, then retires it on rename", () => {
  const { scene, camera, render, texts } = fixture();
  scene.apiAddPlayer({ ...peer(), name: "Michaela" });
  camera.left = 206;
  camera.width = 68;
  render();
  const [full, short] = texts;
  expect(full.visible).toBe(false);
  expect(short.text).toBe("Micha…");
  expect(short.visible).toBe(true);
  full.context.measureText.mockClear();
  camera.left++;
  render();
  expect(full.context.measureText).not.toHaveBeenCalled();
  scene.apiUpdatePlayer("guest", peer());
  render();
  expect(short.destroy).toHaveBeenCalledOnce();
  expect(full.visible).toBe(true);
});

it("keeps a fresh bubble and reaction when old callbacks arrive, then expires them on the original clock", () => {
  const { scene, texts, symbols, timer, render, tween } = fixture();
  scene.apiAddPlayer(peer());
  for (const content of ["first", "second"]) {
    scene.apiShowBubble("guest", content);
    scene.apiShowEmote("guest", "COFFEE");
  }
  const [first, prior, current, reaction] = timer.mock.results.map(r => r.value);
  expect(first.remove).toHaveBeenCalledOnce();
  expect(prior.remove).toHaveBeenCalledOnce();
  expect(tween.mock.results[0].value.stop).toHaveBeenCalledOnce();
  first.fire();
  prior.fire();
  render();
  const [, oldSpeech, speech] = texts;
  const [oldCup, cup] = symbols;
  expect(oldSpeech.destroy).toHaveBeenCalledOnce();
  expect(oldCup.destroy).toHaveBeenCalledOnce();
  expect(cup.frame).toBe("COFFEE");
  expect(speech.visible && cup.visible).toBe(true);
  expect(Math.abs(speech.x - cup.x) >= (speech.width + cup.width) / 2 ||
    Math.abs(speech.y - cup.y) >= (speech.height + cup.height) / 2).toBe(true);
  expect(current.delay).toBe(BUBBLE_MS);
  expect(reaction.delay).toBe(EMOTE_MS);
  reaction.fire();
  expect(cup.destroy).toHaveBeenCalledOnce();
  expect(speech.destroy).not.toHaveBeenCalled();
  current.fire();
  expect(speech.destroy).toHaveBeenCalledOnce();
});

it("prevents hidden NPC replay, cancels a live pop and uses a static sticker under reduced motion", () => {
  const { scene, render, texts, symbols, timer, tween } = fixture();
  scene.apiAddPlayer(peer(true));
  scene.apiShowEmote("guest", "WAVE");
  scene.apiShowBubble("guest", "Hello");
  scene.apiSetNpcVisibility(false);
  scene.apiSetPresence("guest", PresenceState.FOCUS);
  scene.apiShowEmote("guest", "HEART");
  scene.apiShowBubble("guest", "Hidden");
  render();
  expect(timer).toHaveBeenCalledTimes(2);
  expect(tween.mock.results[0].value.stop).toHaveBeenCalledOnce();
  const [wave, badge] = symbols;
  expect(texts[0].visible || badge.visible).toBe(false);
  scene.apiSetNpcVisibility(true);
  render();
  expect(texts[0].visible && badge.visible).toBe(true);
  expect(wave.destroy).toHaveBeenCalledOnce();
  expect(texts[1].destroy).toHaveBeenCalledOnce();
  scene.apiShowEmote("guest", "WAVE");
  scene.apiSetReducedMotion(true);
  expect(tween.mock.results[1].value.stop).toHaveBeenCalledOnce();
  scene.apiShowEmote("guest", "HEART");
  render();
  expect(tween).toHaveBeenCalledTimes(2);
  expect(symbols.at(-1)?.frame).toBe("HEART");
  expect(symbols.at(-1)?.visible).toBe(true);
});

it.each(["shutdown", "destroy"])("retires same-ID instances on rejoin, pending publication and %s", event => {
  const { scene, camera, events, render, texts, symbols, timer } = fixture();
  scene.apiAddPlayer({ ...peer(), presence: PresenceState.FOCUS });
  scene.apiShowBubble("guest", "Previous");
  scene.apiShowEmote("guest", "WAVE");
  scene.apiAddPlayer({ ...peer(), name: "New arrival" });
  expect(symbols.map(s => s.frame)).toEqual(["HEADPHONES", "WAVE"]);
  for (const part of [...texts.slice(0, 2), ...symbols]) expect(part.destroy).toHaveBeenCalledOnce();
  scene.apiShowBubble("guest", "Current");
  timer.mock.results[0].value.fire();
  timer.mock.results[1].value.fire();
  render();
  expect(texts[3].destroy).not.toHaveBeenCalled();
  scene.setFloorPending(true);
  expect(texts[3].destroy).toHaveBeenCalledOnce();
  scene.apiShowBubble("guest", "While pending");
  scene.apiShowEmote("guest", "COFFEE");
  expect(texts).toHaveLength(4);
  expect(symbols).toHaveLength(2);
  scene.apiRemovePlayer("guest");
  scene.setFloorPending(false);
  scene.apiAddPlayer(peer());
  scene.apiShowEmote("guest", "HEART");
  events.emit(event);
  events.emit("destroy");
  expect(camera.listenerCount("camera")).toBe(0);
  for (const part of [...texts, ...symbols]) expect(part.destroy).toHaveBeenCalledOnce();
  for (const r of timer.mock.results) expect(r.value.remove).toHaveBeenCalledOnce();
});

it("changes the existing badge frame and frees its space for every unbadged state", () => {
  const { scene, render, symbols, texts } = fixture();
  scene.apiAddPlayer(peer());
  render();
  const name = texts[0];
  const centered = name.x;
  for (const [state, symbol] of [
    [PresenceState.IN_MEETING, "CALENDAR"], [PresenceState.FOCUS, "HEADPHONES"],
    [PresenceState.BREAK, "COFFEE"], [PresenceState.AWAY, "AWAY"],
  ] as const) {
    scene.apiSetPresence("guest", state);
    render();
    expect(symbols).toHaveLength(1);
    expect(symbols[0].frame).toBe(symbol);
    expect(symbols[0].visible).toBe(true);
    expect(name.x).toBe(centered - (SYMBOL_SIZE + 8) / 2);
    expect(symbols[0].x - SYMBOL_SIZE / 2).toBeGreaterThan(name.x + name.width / 2);
  }
  for (const state of [PresenceState.UNKNOWN, PresenceState.OFFLINE, PresenceState.AVAILABLE]) {
    scene.apiSetPresence("guest", state);
    render();
    expect(name.x).toBe(centered);
    expect(symbols).toHaveLength(1);
    expect(symbols[0].destroy).toHaveBeenCalledOnce();
  }
});

it("measures and invalidates full and compact plates when a badge appears and disappears", () => {
  const { scene, texts, symbols } = fixture();
  const board = new AvatarLabels(scene);
  const tag = board.add("local", false, "Michaela");
  const plain = tag.name.w;
  const short = tag.short()!;
  expect(short.w).toBeLessThanOrEqual(60);
  const initial = texts.at(-1)!;
  tag.update("Michaela", "CALENDAR");
  expect(initial.destroy).toHaveBeenCalledOnce();
  expect(tag.name.w).toBe(plain + SYMBOL_SIZE + 8);
  expect(tag.name.h).toBeGreaterThanOrEqual(SYMBOL_SIZE + 6);
  const compact = tag.short()!;
  expect(compact.w).toBeLessThanOrEqual(60);
  const revised = texts.at(-1)!;
  expect(revised.text.length).toBeLessThan(initial.text.length);
  const marker = { name: { x: 20, y: 40, w: 3, h: 12 }, short: true, marker: true,
    anchor: { below: false, side: 0, rise: 0 } };
  tag.paint({ ...marker, marker: false, name: { x: 20, y: 40, ...compact } });
  expect(symbols[0].visible && revised.visible).toBe(true);
  tag.paint(marker);
  expect(symbols[0].visible || revised.visible).toBe(false);
  tag.update("Michaela");
  expect(revised.destroy).toHaveBeenCalledOnce();
  expect(symbols[0].destroy).toHaveBeenCalledOnce();
  expect(tag.name.w).toBe(plain);
  expect(tag.short()).toEqual(short);
  board.destroy();
});

it("only paints recognized reactions, preserving a live one on an unknown message", () => {
  const { scene, symbols, texts, timer, render } = fixture();
  scene.apiAddPlayer({ ...peer(), name: "HEART" });
  scene.apiShowBubble("guest", "WAVE ☕");
  for (const emote of EMOTES) {
    scene.apiShowEmote("guest", emote);
    render();
    expect(symbols.at(-1)?.frame).toBe(emote);
    expect(symbols.at(-1)?.visible).toBe(true);
  }
  for (const unsupported of ["CALENDAR", "AWAY", "wave", "👋", ""]) scene.apiShowEmote("guest", unsupported);
  render();
  expect(symbols.map(i => i.frame)).toEqual(EMOTES);
  expect(symbols.at(-1)?.destroy).not.toHaveBeenCalled();
  expect(timer).toHaveBeenCalledTimes(EMOTES.length + 1);
  expect(texts.map(t => t.text)).toEqual(["HEART", "WAVE ☕"]);
});

it("reserves room for reaction overshoot and retains the same measured box after stopping motion", () => {
  const { scene, symbols, tween } = fixture();
  const board = new AvatarLabels(scene);
  const tag = board.add("local", false, "Sam");
  tag.show("reaction", "THUMBS_UP");
  const { w, h } = tag.reaction!;
  expect({ w, h }).toEqual({ w: SYMBOL_SIZE + 10, h: SYMBOL_SIZE + 10 });
  symbols[0].setScale(1.1);
  board.setReduced(true);
  expect(tween.mock.results[0].value.stop).toHaveBeenCalledOnce();
  expect(symbols[0].scale).toBe(1);
  expect(tag.reaction).toMatchObject({ w, h });
  board.destroy();
  expect(symbols[0].destroy).toHaveBeenCalledOnce();
});
