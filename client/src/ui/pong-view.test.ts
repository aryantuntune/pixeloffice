// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  PONG_COURT_H, PONG_COURT_W, PONG_PADDLE_1_FACE, PONG_PADDLE_2_FACE, PONG_PADDLE_W,
  type ActiveGame, type PongState,
} from "@pixeloffice/shared";
import { mountGameOverlay, type GameOverlayHandle } from "./games";
import type { HudCallbacks } from "./hud";
import { Store } from "./state";

let overlay: GameOverlayHandle;
afterEach(() => {
  overlay?.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function court() {
  let now = 0, next = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++next, fn);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  Object.defineProperties(window.HTMLDialogElement.prototype, {
    showModal: { configurable: true, value() { this.open = true; } },
    close: { configurable: true, value() { this.open = false; } },
  });
  const paddles = [NaN, NaN];
  const ball = vi.fn(), input = vi.fn();
  const ctx = {
    fillRect(x: number, y: number) {
      if (x === PONG_PADDLE_1_FACE - PONG_PADDLE_W) paddles[0] = y;
      if (x === PONG_PADDLE_2_FACE) paddles[1] = y;
    },
    arc: ball, beginPath() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {}, setLineDash() {},
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const mount = () => mountGameOverlay(document.body, new Store("a"), { onGameInput: input } as unknown as HudCallbacks);
  overlay = mount();
  const seat = (sessionId: string) => ({ sessionId, name: "Casey", avatarId: "ruby" });
  const game: ActiveGame = {
    type: "ping-pong", id: "table", turnId: 1, status: "playing", player1: seat("a"), player2: seat("b"),
    score1: 0, score2: 0, state: null, winnerSessionId: null,
  };
  function receive(ms: number, left: number, right: number, extra: Partial<PongState> = {}) {
    now = ms;
    game.state = { ballX: 100, ballY: 140, ballVelX: 200, ballVelY: -100, paddle1Y: left, paddle2Y: right, ...extra };
    overlay.render(game);
  }
  function paint(ms: number) {
    now = ms;
    expect(frames.size).toBe(1);
    const [fn] = frames.values();
    frames.clear();
    paddles.fill(NaN);
    fn(now);
    return paddles;
  }
  return { game, receive, paint, frames, paddles, ball, input, mount };
}

it.each([30, 60, 120, 144, 240])("draws the same rally at shared timestamps with %i paints per second", hz => {
  const f = court();
  // Nominal 32 ms snapshots, both paddles moving at 520 px/s until 192 ms.
  // Insert common probes even when they fall between display frames.
  const times = Array.from({ length: hz / 2 + 1 }, (_, i) => i * 1000 / hz);
  let next = 0;
  for (const ms of [...new Set([...times, 200, 224, 300, 500])].sort((a, b) => a - b)) {
    while (next <= ms) {
      const offset = Math.min(next, 192) * 0.52;
      f.receive(next, 160 - offset, 160 + offset);
      next += 32;
    }
    const [left, right] = f.paint(ms);
    const distance = Math.max(0, Math.min(ms - 32, 192)) * 0.52;
    expect(left).toBeCloseTo(160 - distance, 7);
    expect(right).toBeCloseTo(160 + distance, 7);
    if (ms === 200) expect(f.ball.mock.lastCall!.slice(0, 2)).toEqual([101.6, 139.2]);
  }
  expect(f.input).not.toHaveBeenCalled();
  overlay.destroy();
  expect(f.frames.size).toBe(0);
});

it("retargets between paints without restarting the other paddle or moving a frozen serve", () => {
  const f = court();
  f.receive(0, 160, 160);
  f.receive(10, 96, 224);
  f.receive(18, 96, 112, { serveIn: 560 }); // Right reverses at 176 before the first draw.
  expect(f.paint(26)).toEqual([128, 160]);
  expect(f.ball.mock.lastCall!.slice(0, 2)).toEqual([PONG_COURT_W / 2, PONG_COURT_H / 2]);
  expect(document.querySelector(".pong-serve")?.textContent).toBe("Serve in 1…");
  f.receive(34, 256, 112); // Left reverses at 112. Right retains its 50 ms deadline.
  expect(f.paint(42)).toEqual([148, 128]);
  expect(f.paint(50)).toEqual([184, 112]);
  expect(f.paint(2048)).toEqual([256, 112]);
  expect(f.ball.mock.lastCall!.slice(0, 2)).toEqual([120, 130]); // Existing 100 ms extrapolation cap.
  f.receive(2050, 0, 320);
  expect(f.paint(2049)).toEqual([256, 112]);
  expect(f.paint(2082)).toEqual([0, 320]);
  expect(f.input).not.toHaveBeenCalled();
});

it("snaps to the accepted positions on table, generation or seat changes even with a reused object", () => {
  const f = court();
  f.receive(0, 0, 320);
  const game = f.game;
  let at = 0;
  for (const change of [
    () => { game.id = "other"; },
    () => { game.turnId = 2; },
    () => { game.player2!.sessionId = "c"; },
    () => { [game.player1, game.player2] = [game.player2, game.player1]; },
  ]) {
    f.receive(at + 4, 40, 280);
    change();
    f.receive(at + 8, 120, 200);
    expect(f.paint(at + 8)).toEqual([120, 200]);
    f.receive(at + 10, 0, 320);
    expect(f.paint(at + 42)).toEqual([0, 320]);
    at += 50;
  }
  expect(f.input).not.toHaveBeenCalled();
});

it("retires missed frames and draws the final confirmed rally once, with no motion carried to a remount", () => {
  const f = court();
  f.receive(0, 60, 260);
  f.receive(1, 120, 200);
  f.game.state = null;
  overlay.render(f.game);
  expect(f.frames.size).toBe(0);
  f.receive(2, 180, 140);
  expect(f.paint(2)).toEqual([180, 140]);
  const partner = f.game.player2;
  f.game.status = "waiting";
  f.game.turnId = 2;
  f.game.player2 = null;
  f.game.state = null;
  overlay.render(f.game);
  expect(f.frames.size).toBe(0);
  f.game.status = "playing";
  f.game.turnId = 3;
  f.game.player2 = partner;
  f.receive(3, 90, 230);
  expect(f.paint(3)).toEqual([90, 230]);
  f.game.status = "gameover";
  f.game.turnId = 4;
  f.receive(4, 130, 190);
  expect(f.paddles).toEqual([130, 190]);
  expect(f.frames.size).toBe(0);
  expect(f.ball).toHaveBeenCalledTimes(3);
  overlay.destroy();
  overlay = f.mount();
  f.game.status = "playing";
  f.game.turnId = 5;
  f.receive(5, 100, 220);
  expect(f.paint(5)).toEqual([100, 220]);
  overlay.destroy();
  expect(f.frames.size).toBe(0);
  expect(f.input).not.toHaveBeenCalled();
});
