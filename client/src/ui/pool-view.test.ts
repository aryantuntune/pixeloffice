// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { POOL_BALL_R, POOL_POCKET_R, type ActiveGame, type PoolState } from "@pixeloffice/shared";
import { mountGameOverlay, type GameOverlayHandle } from "./games";
import type { HudCallbacks } from "./hud";
import { Store } from "./state";

let overlay: GameOverlayHandle;
afterEach(() => {
  overlay.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function rack(x = 50, extra: Partial<PoolState> = {}): PoolState {
  return {
    balls: [{ id: 0, kind: "cue", x, y: 50, vx: 0, vy: 0, pocketed: false },
      { id: 1, kind: "solid", x: 140, y: 50, vx: 0, vy: 0, pocketed: false }],
    currentTurn: "a", assignedGroups: {}, lastEvent: null, animating: false, ballInHand: false, ...extra,
  };
}

function rolling(rest: number): PoolState {
  return rack(rest, { trajectory: [20, 30, 40, 50, 60].map(x => [{ id: 0, x, y: 50, pocketed: false }]) });
}

function table() {
  // Keep cancelled requests callable, even when a browser reuses its numeric ID.
  const frames = new Map<number, FrameRequestCallback>();
  const request = vi.fn((run: FrameRequestCallback) => {
    expect(frames.size).toBe(0);
    frames.set(0, run);
    return 0;
  });
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  Object.defineProperties(window.HTMLDialogElement.prototype, {
    showModal: { configurable: true, value() { this.open = true; } },
    close: { configurable: true, value() { this.open = false; } },
  });
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const input = vi.fn(), leave = vi.fn();
  const seen = { paints: 0, pockets: 0, cueX: -1, aim: false, cap: "", candidate: false };
  const context = {
    fillStyle: "", strokeStyle: "", lineCap: "butt",
    clearRect() { seen.paints++; seen.cueX = -1; seen.aim = seen.candidate = false; },
    arc(x: number, _y: number, r: number) {
      if (r === POOL_POCKET_R * 3) seen.pockets++;
      if (r === POOL_BALL_R * 3 && this.fillStyle === "#f4f1e8") seen.cueX = (x - 22) / 3;
    },
    setLineDash(pattern: number[]) {
      if (pattern[0] === 6) seen.aim = true;
      if (pattern[0] === 4) seen.candidate = true;
    },
    stroke() { if (this.strokeStyle === "rgba(255,255,255,0.85)") seen.cap = this.lineCap; },
    beginPath() {}, arcTo() {}, moveTo() {}, closePath() {}, lineTo() {}, fill() {},
    save() {}, restore() {}, fillText() {}, fillRect() {}, clip() {},
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const mount = () => mountGameOverlay(document.body, new Store("a"),
    { onGameInput: input, onLeaveGame: leave } as unknown as HudCallbacks);
  overlay = mount();
  const seat = (sessionId: string) => ({ sessionId, name: sessionId, avatarId: "ruby" });
  function show(state: PoolState | null = rack(), extra: Partial<ActiveGame> = {}) {
    const game: ActiveGame = { id: "pool", type: "pool", turnId: 7, status: "playing",
      player1: seat("a"), player2: seat("b"), score1: 0, score2: 0, winnerSessionId: null, state, ...extra };
    overlay.render(game);
    return game;
  }
  function visibility(value: boolean) {
    hidden.mockReturnValue(value);
    document.dispatchEvent(new Event("visibilitychange"));
  }
  function frame(ms = 0) {
    expect(frames.size).toBe(1);
    const [run] = frames.values();
    frames.clear();
    run(ms);
  }
  function quiet() {
    const start = { ...seen };
    for (let i = 0; i < 120; i++) if (frames.size) frame(1000 + i * 16);
    expect(seen).toEqual(start);
    expect(frames.size).toBe(0);
  }
  return { frames, seen, input, request, show, frame, quiet, visibility, mount,
    next: () => [...frames.values()][0], status: () => document.querySelector(".pool-banner")!.textContent };
}

it("stops immediately for the chooser and result, then draws the rematch once", () => {
  const f = table();
  f.show(null, { status: "waiting", player2: null });
  expect(document.querySelector(".pool-chooser")?.textContent).toContain("Play vs Bot");
  f.quiet();
  expect(f.request).not.toHaveBeenCalled();
  const game = f.show();
  f.frame();
  expect(f.seen).toMatchObject({ paints: 1, pockets: 6, cueX: 50 });
  for (let i = 0; i < 120; i++) overlay.render(game);
  f.show(rack(), { score1: 1 }); // HUD-only change, same table pixels.
  expect(f.request).toHaveBeenCalledTimes(1);
  f.quiet();
  f.show(rolling(86));
  const pending = f.next();
  f.show(rolling(99), { status: "gameover", winnerSessionId: "a" });
  expect(document.querySelector(".pool-over")?.textContent).toContain("VICTORY!");
  f.quiet();
  document.querySelector<HTMLButtonElement>(".pool-over-actions button")!.click();
  expect(f.input.mock.calls).toEqual([["pool", { rematch: true }, 7]]);
  f.show(rack(65), { turnId: 8 });
  pending(2000);
  expect(f.seen.paints).toBe(1);
  f.frame();
  expect(f.seen).toMatchObject({ paints: 2, pockets: 12, cueX: 65 });
  f.quiet();
});

it("retires a hidden replay and paints the authoritative rest exactly once on return", () => {
  const f = table();
  f.show(rolling(90));
  f.frame(0);
  expect(f.seen.cueX).toBe(20);
  f.frame(12.5);
  expect(f.seen.cueX).toBeCloseTo(35);
  expect(f.status()).toContain("rolling");
  const obsolete = f.next();
  f.visibility(true);
  window.dispatchEvent(new Event("resize"));
  f.quiet();
  f.visibility(false);
  obsolete(10000);
  expect(f.seen.paints).toBe(2);
  f.frame(10000);
  expect(f.status()).toContain("Your shot");
  expect(f.seen.cueX).toBe(90);
  f.quiet();
  f.visibility(true);
  f.show(rolling(110), { turnId: 8 });
  f.show(rolling(122), { turnId: 9 });
  f.quiet();
  f.visibility(false);
  f.frame(11000);
  expect(f.seen.cueX).toBe(122);
  expect(f.status()).toContain("Your shot");
  f.quiet();
  expect(f.input).not.toHaveBeenCalled();
});

function path(from: number, to: number, extra: Partial<PoolState> = {}): PoolState {
  const state = rack(to, extra);
  const frame = (x: number) => state.balls.map(({ id, x: old, y, pocketed }) =>
    ({ id, x: id === 0 ? x : old, y, pocketed: id === 0 ? false : pocketed }));
  return { ...state, trajectory: [frame(from), frame((from + to) / 2), frame(to)] };
}

it("finishes the first shot on its own resting rack before drawing the second", () => {
  const f = table();
  f.show(path(20, 40, { currentTurn: "b" }), { turnId: 8 });
  f.frame(0);
  f.frame(5);
  expect(f.seen.cueX).toBeCloseTo(26);
  const next = f.show(path(40, 90), { turnId: 13 });
  expect(f.status()).toContain("rolling");
  f.frame(10);
  expect(f.seen.cueX).toBeCloseTo(32);
  overlay.render(structuredClone(next));
  f.show(path(10, 12), { turnId: 9 });
  f.frame(20);
  expect(f.seen.cueX).toBeCloseTo(40);
  expect(f.status()).toContain("rolling");
  f.frame(25);
  expect(f.seen.cueX).toBeCloseTo(55);
  f.frame(50);
  expect(f.seen.cueX).toBe(90);
  expect(f.status()).toContain("Your shot");
  overlay.render(structuredClone(next));
  f.quiet();
  expect(f.input).not.toHaveBeenCalled();
});

it("retires a queued replay on hide, reduction, an owner change or a fresh rack", async () => {
  const f = table();
  f.show(path(20, 40), { turnId: 9 });
  f.frame(0);
  f.show(path(40, 90), { turnId: 10 });
  f.visibility(true);
  f.quiet();
  f.visibility(false);
  f.frame(15);
  expect(f.seen.cueX).toBe(90);
  f.quiet();

  f.show(path(90, 110), { turnId: 11 });
  f.frame(20);
  document.body.classList.add("reduced-motion");
  try {
    await Promise.resolve();
    f.frame(30);
    expect(f.seen.cueX).toBe(110);
    f.show(path(110, 120), { turnId: 12 });
    f.frame(40);
    expect(f.seen.cueX).toBe(120);
    f.quiet();
  } finally {
    document.body.classList.remove("reduced-motion");
  }

  f.show(path(120, 132), { turnId: 13 });
  f.frame(50);
  f.show(path(132, 140), { turnId: 14, player2: { sessionId: "c", name: "C", avatarId: "slate" } });
  f.frame(55);
  expect(f.seen.cueX).toBe(140);
  f.quiet();
  f.show(rack(45), { turnId: 17 });
  f.frame(60);
  expect(f.seen.cueX).toBe(45);
  f.quiet();
});

it("snaps to the latest rack for discontinuous, old-format, over-budget and overdue sequences", () => {
  const f = table();
  const first = path(20, 40);
  f.show(first, { turnId: 1 });
  f.frame();
  const invalid = path(40, 60);
  invalid.trajectory![0][1].x++;
  f.show(invalid, { turnId: 3 });
  f.frame(5);
  expect(f.seen.cueX).toBe(60);
  f.quiet();
  f.show(path(60, 75), { turnId: undefined });
  f.frame(10);
  expect(f.seen.cueX).toBe(75);
  f.quiet();
  f.show(rack(20), { turnId: 5 });
  f.frame(15);
  for (let i = 0; i < 4; i++) f.show(path(20 + i, 21 + i), { turnId: 6 + i });
  f.frame(25);
  expect(f.seen.cueX).toBe(24);
  f.quiet();

  const long = path(24, 75);
  long.trajectory = Array.from({ length: 901 }, () => long.trajectory![0]);
  f.show(long, { turnId: 10 });
  f.frame(30);
  f.show(path(75, 80), { turnId: 11 });
  f.frame(9030);
  expect(f.seen.cueX).toBe(80);
  f.quiet();
});

it("allows the new cue position after a foul but never drops the first shot", () => {
  const f = table();
  const first = path(45, 60, { ballInHand: true, currentTurn: "b" });
  first.balls[0].pocketed = true;
  f.show(first, { turnId: 1 });
  f.frame(0);
  f.show(path(35, 90), { turnId: 3 });
  f.frame(5);
  expect(f.seen.cueX).toBeCloseTo(49.5);
  f.frame(20);
  expect(f.seen.cueX).toBe(-1);
  f.frame(25);
  expect(f.seen.cueX).toBeCloseTo(51.5);
  f.frame(50);
  expect(f.seen.cueX).toBe(90);
  f.quiet();
});

it("coalesces resize, replaces an obsolete trajectory, and rejects callbacks after teardown", () => {
  const f = table();
  f.show(rolling(51));
  f.frame(100);
  const rollingFrame = f.next();
  f.show(rack(75), { id: "other", turnId: 9 });
  rollingFrame(125);
  expect(f.seen.paints).toBe(1);
  f.frame(150);
  expect(f.seen.cueX).toBe(75);
  for (let i = 0; i < 20; i++) window.dispatchEvent(new Event("resize"));
  f.frame();
  expect(f.seen.paints).toBe(3);
  f.quiet();
  f.show(rolling(92), { turnId: 10 });
  const stale = f.next();
  overlay.destroy();
  f.visibility(false);
  window.dispatchEvent(new Event("resize"));
  stale(400);
  expect(f.seen.paints).toBe(3);
  f.quiet();
  overlay = f.mount();
  f.show(rack(60));
  f.frame();
  expect(f.seen.cueX).toBe(60);
  f.quiet();
});

it("refreshes changing rack pixels, lost artwork and a reset local cue without a new turn", () => {
  const f = table();
  f.visibility(true);
  f.show(rack(45));
  f.quiet();
  f.visibility(false);
  f.frame();
  expect(f.seen.cueX).toBe(45);
  const canvas = document.querySelector("canvas")!;
  canvas.dispatchEvent(new Event("contextrestored"));
  f.frame();
  f.quiet();
  f.show(rack(60));
  f.frame();
  expect(f.seen.cueX).toBe(60);
  const withoutCue = rack(60);
  withoutCue.balls[0].pocketed = true;
  f.show(withoutCue);
  f.frame();
  expect(f.seen.cueX).toBe(-1);
  f.show(rack(60, { ballInHand: true }));
  f.frame();
  document.querySelector<HTMLButtonElement>(".pool-reposition")!.click();
  f.frame();
  expect(f.seen.cueX).toBe(-1);
  f.show(rack(60, { ballInHand: true }));
  f.frame();
  expect(f.seen.cueX).toBe(60);
  f.quiet();
});

it("retires a queued paint and an interrupted pull before a new seat owns the table", () => {
  const f = table();
  f.show();
  f.frame();
  const canvas = document.querySelector("canvas")!;
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, canvas.width, canvas.height);
  canvas.setPointerCapture = vi.fn();
  canvas.releasePointerCapture = vi.fn();
  const pointer = (name: string, clientX: number) => canvas.dispatchEvent(Object.assign(
    new MouseEvent("pointer" + name, { clientX, clientY: 172 }), { pointerId: 7 }));
  pointer("down", 172);
  pointer("move", 112);
  const late = f.next();
  f.show(rack(), { player2: { sessionId: "new", name: "Other", avatarId: "ruby" } });
  late(10);
  expect(f.seen.paints).toBe(1);
  f.frame();
  expect(f.seen.aim).toBe(false);
  pointer("up", 112);
  f.quiet();
  expect(f.input).not.toHaveBeenCalled();
});

it("updates every hover, aim, placement and cancellation without keeping an idle loop", () => {
  const f = table();
  f.show(rack(50, { ballInHand: true }));
  f.frame();
  const canvas = document.querySelector("canvas")!;
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, canvas.width, canvas.height);
  canvas.setPointerCapture = vi.fn();
  canvas.releasePointerCapture = vi.fn();
  const pointer = (type: string, x = 50) => canvas.dispatchEvent(Object.assign(new MouseEvent("pointer" + type, {
    clientX: 22 + x * 3, clientY: 172, bubbles: true,
  }), { pointerId: 1 }));
  pointer("move", 35);
  pointer("move", 40);
  f.frame();
  expect(f.seen.aim).toBe(true);
  pointer("move", 40);
  f.quiet();
  pointer("leave");
  f.frame();
  expect(f.seen.aim).toBe(false);
  pointer("down");
  pointer("move", 30);
  f.frame();
  // The first held paint must already match the old steady aim guide.
  expect(f.seen).toMatchObject({ aim: true, cap: "round" });
  f.quiet();
  pointer("cancel");
  f.frame();
  expect(f.seen.aim).toBe(false);
  const position = document.querySelector<HTMLButtonElement>(".pool-reposition")!;
  position.click();
  f.frame();
  expect(f.seen.cueX).toBe(-1);
  position.click();
  f.frame();
  expect(f.seen.cueX).toBe(50);
  position.click();
  pointer("down");
  pointer("move", 75);
  f.frame();
  expect(f.seen.candidate).toBe(true);
  pointer("up", 75);
  f.frame();
  expect(f.seen).toMatchObject({ candidate: false, cueX: 75 });
  f.quiet();
  pointer("down", 75);
  pointer("move", 55);
  pointer("up", 55);
  f.frame();
  expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .2, cueX: 75, cueY: 50 }, 7]]);
  expect(f.seen.aim).toBe(false);
  f.quiet();
});
