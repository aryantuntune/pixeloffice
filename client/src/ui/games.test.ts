// @vitest-environment jsdom
import { computeAccessibleName } from "dom-accessibility-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveGame, ConnectFourState, PoolState, TicTacToeState } from "@pixeloffice/shared";
import { mountGameOverlay, type GameOverlayHandle } from "./games";
import { BOARD_RETRY_MS } from "./board-games";
import type { HudCallbacks } from "./hud";
import { Store } from "./state";

const alice = { sessionId: "alice", name: "Alice", avatarId: "ruby" };
const bob = { sessionId: "bob", name: "Bob", avatarId: "sapphire" };

function tic(turnId: number | undefined, turn: string, marks: Record<number, string> = {}, extra: Partial<ActiveGame> = {}): ActiveGame {
  const board = Array<string>(9).fill("");
  for (const [index, mark] of Object.entries(marks)) board[Number(index)] = mark;
  return { id: "ttt", type: "tic-tac-toe", player1: alice, player2: bob,
    score1: 0, score2: 0, winnerSessionId: null, status: "playing",
    turnId, state: { turn, board } satisfies TicTacToeState, ...extra };
}

function connect(turnId: number, turn: string, board = Array.from({ length: 6 }, () => Array<string>(7).fill(""))): ActiveGame {
  return { id: "c4", type: "connect-four", player1: alice, player2: bob, score1: 0, score2: 0,
    winnerSessionId: null, status: "playing", turnId, state: { turn, board } satisfies ConnectFourState };
}

const overlays: GameOverlayHandle[] = [];
beforeEach(() => {
  // JSDOM supports real DOM focus/disabled states and semantic names. It
  // does not implement the browser's modal top layer or keyboard defaults.
  vi.stubGlobal("HTMLDialogElement", window.HTMLDialogElement);
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) {
      this.open = true;
      this.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});
afterEach(() => {
  for (const overlay of overlays.splice(0)) overlay.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(self = "alice") {
  const origin = document.createElement("button");
  origin.textContent = "Join table";
  const outside = document.createElement("button");
  outside.textContent = "Another control";
  document.body.append(origin, outside);
  origin.focus();
  const input = vi.fn(), leave = vi.fn();
  const store = new Store(self);
  const overlay = mountGameOverlay(document.body, store, { onGameInput: input, onLeaveGame: leave } as unknown as HudCallbacks);
  overlays.push(overlay);
  const dialog = document.querySelector("dialog")!;
  const cells = () => Array.from(dialog.querySelectorAll<HTMLButtonElement>(".ttt-cell, .c4-col-btn"));
  const status = () => dialog.querySelector<HTMLElement>("[role=status]")!;
  const header = () => dialog.querySelector<HTMLButtonElement>(".game-leave-btn")!;
  return { origin, outside, input, leave, overlay, dialog, cells, status, header };
}

describe("Pong keyboard ownership", () => {
  function court() {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const f = fixture();
    const game: ActiveGame = { id: "pong", type: "ping-pong", player1: alice, player2: bob,
      score1: 0, score2: 0, winnerSessionId: null, status: "playing", turnId: 2,
      state: { ballX: 320, ballY: 200, paddle1Y: 160, paddle2Y: 160 } };
    const render = (changes: Partial<ActiveGame> = {}) => f.overlay.render({ ...game, ...changes });
    const key = (kind: string, key: string, extra: KeyboardEventInit = {}) =>
      document.activeElement!.dispatchEvent(new KeyboardEvent(kind, { bubbles: true, cancelable: true, key, ...extra }));
    return { ...f, render,
      down: (k: string, extra?: KeyboardEventInit) => key("keydown", k, extra),
      up: (k: string, extra?: KeyboardEventInit) => key("keyup", k, extra),
      directions: () => f.input.mock.calls.map(([_, command]) => command.dir),
    };
  }

  it("requires a new press across waiting, a new game, a new opponent or a seat swap", () => {
    const f = court();
    f.render({ turnId: 1, status: "waiting", player2: null, state: null });
    f.down("ArrowUp");
    f.render();
    f.down("ArrowUp", { repeat: true });
    f.up("ArrowUp");
    expect(f.input).not.toHaveBeenCalled();
    for (const state of [{}, { turnId: 3 }, { turnId: 3, id: "other" },
      { turnId: 3, id: "other", player2: { ...bob, sessionId: "next" } },
      { turnId: 3, id: "other", player1: bob, player2: alice }]) {
      f.render(state);
      const count = f.input.mock.calls.length;
      f.down("w", { repeat: true });
      f.up("w");
      expect(f.input).toHaveBeenCalledTimes(count);
      f.down("w");
      expect(f.input).toHaveBeenCalledTimes(count + 1);
      expect(f.input).toHaveBeenLastCalledWith(state.id ?? "pong", { dir: "up" }, state.turnId ?? 2);
      f.render(state);
      f.down("w", { repeat: true });
      expect(f.input).toHaveBeenCalledTimes(count + 1);
    }
    expect(f.directions()).toEqual(Array(5).fill("up"));
  });

  it("keeps legacy turn-less pairs playable, with no stop leaking into a replacement pair", () => {
    const f = court();
    f.render({ turnId: undefined });
    expect(f.down("ArrowUp")).toBe(false);
    expect(f.input).toHaveBeenLastCalledWith("pong", { dir: "up" }, undefined);
    f.render();
    window.dispatchEvent(new Event("blur"));
    f.up("ArrowUp");
    f.render({ player1: bob, player2: null });
    f.down("s");
    f.render({ player2: null });
    f.down("s");
    f.render();
    f.down("s", { repeat: true });
    f.up("s");
    expect(f.directions()).toEqual(["up"]);
    f.down("s");
    f.up("s");
    expect(f.input).toHaveBeenLastCalledWith("pong", { dir: "stop" }, 2);
  });

  it("keeps input local to the focused court and ignores an interrupted key after returning", () => {
    const f = court();
    f.render();
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    f.down("s");
    focus.mockReturnValue(true);
    f.dialog.setAttribute("inert", "");
    f.down("s");
    f.dialog.removeAttribute("inert");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w" }));
    expect(f.input).not.toHaveBeenCalled();
    f.down("w", { code: "KeyW" });
    const editor = document.createElement("textarea");
    f.dialog.append(editor);
    editor.focus();
    f.down("w", { code: "KeyW" });
    f.header().focus();
    f.down("w", { code: "KeyW", repeat: true });
    f.up("w", { code: "KeyW" });
    expect(f.directions()).toEqual(["up", "stop"]);
    f.down("s", { code: "KeyS" });
    f.up("Process", { code: "KeyS", isComposing: true });
    expect(f.directions()).toEqual(["up", "stop", "down", "stop"]);
  });

  it("keeps aliases independent and gives the newest held direction precedence", () => {
    const f = court();
    f.render();
    f.down("ArrowDown");
    f.down("s", { code: "KeyS" });
    f.up("ArrowDown");
    expect(f.directions()).toEqual(["down"]);
    f.down("w", { code: "KeyW" });
    f.down("s", { repeat: true, code: "KeyS" });
    f.up("W", { code: "KeyW", shiftKey: true });
    expect(f.directions()).toEqual(["down", "up", "down"]);
    f.up("S", { code: "KeyS", ctrlKey: true });
    f.up("s", { code: "KeyS" });
    expect(f.directions()).toEqual(["down", "up", "down", "stop"]);
  });

  it("releases once on blur or hide without resuming a held key", () => {
    const f = court();
    f.render();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    f.down("ArrowUp");
    window.dispatchEvent(new Event("blur"));
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    f.down("s");
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    f.down("ArrowUp", { repeat: true });
    f.up("ArrowUp");
    expect(f.directions()).toEqual(["up", "stop"]);
    f.down("ArrowDown");
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("blur"));
    expect(f.directions()).toEqual(["up", "stop", "down", "stop"]);
    expect(f.input).toHaveBeenLastCalledWith("pong", { dir: "stop" }, 2);
  });

  it("leaves shortcuts and typing alone and releases when focus exits the game", () => {
    const f = court();
    f.render();
    for (const opts of [{ isComposing: true }, { ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(f.down("w", opts)).toBe(true);
    }
    f.dialog.hidden = true;
    f.down("s");
    f.dialog.hidden = false;
    const editor = document.createElement("input");
    f.dialog.append(editor);
    editor.focus();
    f.down("w");
    f.outside.focus();
    f.down("ArrowUp");
    expect(f.input).not.toHaveBeenCalled();
    f.header().focus();
    f.down("w");
    f.outside.focus();
    f.down("ArrowDown");
    f.up("w");
    f.header().focus();
    f.down("w", { repeat: true });
    expect(f.directions()).toEqual(["up", "stop"]);
    expect(f.leave).not.toHaveBeenCalled();
  });

  it("never forwards a stop to a departed, completed or destroyed seat", () => {
    const f = court();
    f.render();
    f.down("s");
    f.render({ status: "gameover", winnerSessionId: "bob" });
    f.up("s");
    f.render({ turnId: 3 });
    f.down("ArrowUp");
    f.render({ turnId: 4, player1: bob, player2: null, status: "waiting", state: null });
    window.dispatchEvent(new Event("blur"));
    f.up("ArrowUp");
    f.render({ turnId: 5 });
    f.down("s");
    f.overlay.destroy();
    window.dispatchEvent(new Event("blur"));
    f.up("s");
    f.down("w");
    expect(f.directions()).toEqual(["down", "up", "down"]);
  });
});

describe("pool canvas gestures", () => {
  function setup(pocketed = true, ballInHand = true, replay = false) {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    let frame: FrameRequestCallback;
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { frame = run; return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const f = fixture();
    const state: PoolState = {
      balls: [
        { id: 0, kind: "cue", x: 50, y: 50, vx: 0, vy: 0, pocketed },
        { id: 1, kind: "solid", x: 140, y: 50, vx: 0, vy: 0, pocketed: false },
      ],
      currentTurn: "alice", assignedGroups: {}, lastEvent: null, animating: false, ballInHand,
    };
    if (replay) state.trajectory = [[{ id: 0, x: 41, y: 32, pocketed: false }], state.balls];
    const game: ActiveGame = { ...tic(11, "alice"), id: "pool", type: "pool", state };
    f.overlay.render(game);
    const canvas = f.dialog.querySelector("canvas")!;
    // Half-size CSS canvas, offset from the viewport origin.
    canvas.getBoundingClientRect = () => new DOMRect(30, 60, 322, 172);
    function pointer(type: string, x: number, y: number, pointerId = 1) {
      canvas.dispatchEvent(Object.assign(new MouseEvent(type, {
        clientX: 30 + 11 + 1.5 * x, clientY: 60 + 11 + 1.5 * y, bubbles: true,
      }), { pointerId }));
    }
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn(id => pointer("lostpointercapture", 0, 0, id));
    function drag(x: number, y: number, endX: number, endY: number) {
      pointer("pointerdown", x, y);
      pointer("pointermove", endX, endY);
      pointer("pointerup", endX, endY);
    }
    return { ...f, game, state, canvas, pointer, drag, tick: (t: number) => frame(t) };
  }

  it("waits for replay, describes an invalid spot, then aims from the chosen ghost after implicit capture loss", () => {
    const f = setup(true, true, true);
    f.drag(20, 20, 64, 60);
    expect(f.canvas.setPointerCapture).not.toHaveBeenCalled();
    f.tick(10);
    f.tick(60);
    f.drag(50, 50, 140, 50);
    expect(f.status().textContent).toMatch(/other ball/i);
    f.drag(50, 50, 100, 4);
    expect(f.status().textContent).toMatch(/pocket/i);
    f.drag(50, 50, 202, 40);
    expect(f.status().textContent).toMatch(/rail/i);
    f.drag(50, 50, 64, 60);
    expect(f.input).not.toHaveBeenCalled();
    f.drag(64, 60, 48, 72);
    expect(f.input.mock.calls).toEqual([["pool", {
      angleRad: Math.atan2(-12, 16), power: 0.2, cueX: 64, cueY: 60,
    }, 11]]);
  });

  it("offers the live cue after a foul and moves it only on explicit Reposition", () => {
    const f = setup(false);
    const button = Array.from(f.dialog.querySelectorAll("button")).find(b => b.textContent === "Reposition")!;
    expect(button.hidden).toBe(false);
    button.click();
    f.drag(50, 50, 80, 40);
    expect(f.input).not.toHaveBeenCalled();
    f.drag(80, 40, 52, 40);
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .28, cueX: 80, cueY: 40 }, 11]]);
    expect(f.state.balls[0]).toMatchObject({ x: 50, y: 50 });
  });

  it.each(["pointercancel", "lostpointercapture", "blur", "second finger", "leave", "destroy"])(
    "never completes a canceled shot after %s", reason => {
      const f = setup(false, false);
      f.pointer("pointerdown", 50, 50);
      f.pointer("pointermove", 30, 50);
      if (reason === "blur") window.dispatchEvent(new Event("blur"));
      else if (reason === "leave") f.header().click();
      else if (reason === "destroy") f.overlay.destroy();
      else if (reason === "second finger") {
        f.pointer("pointerdown", 90, 60, 2);
        f.pointer("pointerup", 110, 60, 2);
      } else f.pointer(reason, 30, 50);
      f.pointer("pointerup", 30, 50);
      expect(f.input).not.toHaveBeenCalled();
      if (reason === "leave") expect(f.leave).toHaveBeenCalledWith("pool");
    },
  );

  it.each([
    ["position", 60, 60, 322, 172],
    ["scroll", 30, 40, 322, 172],
    ["scale", 30, 60, 644, 344],
  ] as const)("rejects a stationary release after a change in canvas %s", (_, left, top, width, height) => {
    const f = setup(false);
    const rect = f.canvas.getBoundingClientRect;
    f.pointer("pointerdown", 50, 50);
    f.canvas.getBoundingClientRect = () => new DOMRect(left, top, width, height);
    f.pointer("pointerup", 50, 50);
    expect(f.input).not.toHaveBeenCalled();
    expect(f.canvas.releasePointerCapture).toHaveBeenCalledWith(1);
    f.canvas.getBoundingClientRect = rect;
    f.drag(50, 50, 30, 50);
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .2, cueX: 50, cueY: 50 }, 11]]);
  });

  it("retires a drag on a changed move even when the original bounds return before release", () => {
    const f = setup();
    f.drag(50, 50, 60, 50);
    const rect = f.canvas.getBoundingClientRect;
    f.pointer("pointerdown", 60, 50);
    f.canvas.getBoundingClientRect = () => new DOMRect(40, 60, 322, 172);
    f.pointer("pointermove", 45, 50);
    f.canvas.getBoundingClientRect = rect;
    f.pointer("pointerup", 40, 50);
    expect(f.input).not.toHaveBeenCalled();
    f.drag(60, 50, 40, 50);
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .2, cueX: 60, cueY: 50 }, 11]]);
  });

  it.each(["blur", "focusout", "hidden", "resize"])("retires placement and aim on %s", reason => {
    const f = setup();
    const button = f.dialog.querySelector<HTMLButtonElement>(".pool-reposition")!;
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const interrupted = () => {
      f.canvas.focus();
      f.pointer("pointerdown", 50, 50);
      f.pointer("pointermove", 80, 50);
      if (reason === "blur") f.header().focus();
      if (reason === "focusout") f.canvas.dispatchEvent(new FocusEvent("focusout"));
      if (reason === "hidden") {
        hidden.mockReturnValue(true);
        document.dispatchEvent(new Event("visibilitychange"));
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event("visibilitychange"));
      }
      if (reason === "resize") window.dispatchEvent(new Event("resize"));
      f.pointer("pointerup", 80, 50);
    };
    interrupted();
    expect(button.hidden).toBe(true);
    f.drag(50, 50, 60, 50);
    interrupted();
    expect(f.input).not.toHaveBeenCalled();
    expect(button.hidden).toBe(false);
    f.drag(60, 50, 40, 50);
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .2, cueX: 60, cueY: 50 }, 11]]);
  });

  it("keeps a live position without a shot or forfeit and returns focus to Reposition", () => {
    const f = setup(false);
    const button = f.dialog.querySelector<HTMLButtonElement>(".pool-reposition")!;
    button.focus();
    button.click();
    expect(computeAccessibleName(button)).toBe("Keep position");
    expect(document.activeElement).toBe(button);
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, cancelable: true });
    expect(button.dispatchEvent(held)).toBe(false);
    f.drag(50, 50, 140, 50);
    expect(f.status().textContent).toMatch(/other balls/);
    button.click();
    expect(computeAccessibleName(button)).toBe("Reposition");
    expect(document.activeElement).toBe(button);
    expect(f.status().textContent).toMatch(/aim/);
    expect(f.leave).not.toHaveBeenCalled();
    expect(f.input).not.toHaveBeenCalled();
    f.drag(50, 50, 30, 50);
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .2, cueX: 50, cueY: 50 }, 11]]);
  });

  it("lets CSS choose the power axis and ignores unrelated focus, visibility and pointer events", () => {
    const f = setup(false);
    const fill = f.dialog.querySelector<HTMLElement>(".pool-power i")!;
    f.pointer("pointerdown", 50, 50);
    f.pointer("pointermove", 30, 50);
    expect(fill.style.getPropertyValue("--pool-power")).toBe("20%");
    expect([fill.style.width, fill.style.height]).toEqual(["", ""]);
    f.outside.dispatchEvent(new FocusEvent("blur"));
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    f.pointer("pointercancel", 40, 50, 2);
    f.pointer("pointerup", 30, 50);
    expect(f.input).toHaveBeenCalledOnce();
    expect(fill.style.getPropertyValue("--pool-power")).toBe("0%");
  });

  it("retires both placement and aim across a takeover, a rematch and a different table", () => {
    const f = setup();
    f.pointer("pointerdown", 44, 24);
    f.overlay.render({ ...f.game, player2: { ...bob, sessionId: "other" }, turnId: 12 });
    f.pointer("pointerup", 30, 20);
    f.drag(40, 40, 60, 70);
    f.pointer("pointerdown", 60, 70);
    f.pointer("pointermove", 40, 60);
    f.overlay.render({ ...f.game, turnId: 13 });
    f.pointer("pointerup", 40, 60);
    f.drag(50, 50, 60, 50);
    f.overlay.render({ ...f.game, id: "other-table", turnId: 14 });
    f.drag(60, 50, 20, 50);
    expect(f.input).not.toHaveBeenCalled();
    f.drag(20, 50, 10, 50);
    expect(f.input.mock.calls).toEqual([["other-table", { angleRad: 0, power: .1, cueX: 20, cueY: 50 }, 14]]);
  });

  it("ignores a tap away from the cue, keeping ordinary shots free of placement fields", () => {
    const f = setup(false, false);
    f.drag(8, 50, 8, 50);
    f.drag(50, 50, 30, 50);
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .2 }, 11]]);
  });

  function keyboard(f: ReturnType<typeof setup>) {
    const button = (name: string) => Array.from(f.dialog.querySelectorAll("button"))
      .find(b => computeAccessibleName(b) === name)!;
    const field = (name: string) => Array.from(f.dialog.querySelectorAll("input"))
      .find(i => computeAccessibleName(i) === name)!;
    const set = (name: string, value: string) => {
      const input = field(name);
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const toggle = button("Keyboard controls");
    const shoot = button("Shoot");
    const open = () => {
      toggle.focus();
      toggle.click();
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
    };
    return { button, field, set, toggle, shoot, open };
  }

  it("previews a precise shot, retains it on passive hover and submits once on explicit Shoot", () => {
    const f = setup(false, false);
    const k = keyboard(f);
    k.open();
    k.set("Angle", "90");
    expect(k.shoot.disabled).toBe(true);
    k.set("Power", "2");
    expect(k.shoot.disabled).toBe(true);
    k.set("Power", "35");
    expect(k.field("Angle").getAttribute("aria-valuetext")).toBe("90 degrees");
    expect(k.field("Power").getAttribute("aria-valuetext")).toBe("35%");
    f.pointer("pointermove", 70, 40);
    f.pointer("pointerleave", 70, 40);
    expect(f.input).not.toHaveBeenCalled();
    k.shoot.focus();
    k.shoot.click();
    k.shoot.click();
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: Math.PI / 2, power: .35 }, 11]]);
    expect(f.status().textContent).toMatch(/shot sent/i);
    expect(document.activeElement).toBe(f.header());
    for (const key of ["Enter", " "]) {
      const repeat = new KeyboardEvent("keydown", { key, repeat: true, cancelable: true, bubbles: true });
      expect(f.header().dispatchEvent(repeat)).toBe(false);
    }
    f.overlay.render({ ...f.game });
    f.drag(50, 50, 30, 50);
    expect(f.input).toHaveBeenCalledOnce();
    expect(f.leave).not.toHaveBeenCalled();
    vi.advanceTimersByTime(4000);
    expect(f.status().textContent).toMatch(/unconfirmed/i);
    expect(f.input).toHaveBeenCalledOnce();
    k.open();
    expect(k.shoot.disabled).toBe(true);
    k.set("Power", "20");
    k.shoot.click();
    expect(f.input.mock.calls[1]).toEqual(["pool", { angleRad: 0, power: .2 }, 11]);
  });

  it("keeps invalid and legal placements local, restores the old center and clears stale power", () => {
    const f = setup();
    const k = keyboard(f);
    k.open();
    const place = k.button("Place cue");
    for (const [x, y, issue] of [["140", "50", "balls"], ["100", "4", "pocket"], ["", "50", "rail"]]) {
      k.set("Cue X", x);
      k.set("Cue Y", y);
      place.click();
      expect(f.status().textContent).toContain(issue);
      expect(k.field("Cue X").getAttribute("aria-invalid")).toBe("true");
      expect(k.field("Angle").closest("[hidden]")).not.toBeNull();
    }
    k.set("Cue X", "62.5");
    k.set("Cue Y", "36");
    place.focus();
    place.click();
    expect(document.activeElement).toBe(k.field("Angle"));
    k.set("Power", "70");
    k.button("Reposition").click();
    k.set("Cue X", "140");
    k.set("Cue Y", "50");
    k.button("Keep position").click();
    expect(k.field("Power").value).toBe("0");
    expect(k.shoot.disabled).toBe(true);
    expect(f.input).not.toHaveBeenCalled();
    k.set("Power", "30");
    k.shoot.click();
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .3, cueX: 62.5, cueY: 36 }, 11]]);
    expect(f.state.balls[0].pocketed).toBe(true);
  });

  it("switches input methods deliberately without releasing a canceled pull", () => {
    const f = setup(false, false);
    const k = keyboard(f);
    f.pointer("pointerdown", 50, 50);
    f.pointer("pointermove", 30, 50);
    k.open();
    expect(f.canvas.releasePointerCapture).toHaveBeenCalledWith(1);
    f.pointer("pointerup", 30, 50);
    k.set("Power", "50");
    f.pointer("pointerdown", 50, 50);
    expect(k.toggle.getAttribute("aria-expanded")).toBe("false");
    k.shoot.click();
    expect(f.input).not.toHaveBeenCalled();
    f.pointer("pointerup", 20, 50);
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .3 }, 11]]);
  });

  it("offers no keyboard action until the exact local turn is visible and settled", () => {
    const f = setup(false, false, true);
    const k = keyboard(f);
    const hidden = () => k.toggle.closest("[hidden]") !== null;
    expect(hidden()).toBe(true);
    f.tick(0);
    f.tick(20);
    expect(hidden()).toBe(false);
    k.open();
    k.set("Power", "55");
    f.overlay.render({ ...f.game, turnId: 12, state: { ...f.state, currentTurn: "bob" } });
    expect(hidden()).toBe(true);
    k.shoot.click();
    f.overlay.render({ ...f.game, turnId: 11 });
    expect(hidden()).toBe(true);
    f.overlay.render({ ...f.game, turnId: 15, state: { ...f.state, trajectory: undefined } });
    expect(hidden()).toBe(false);
    k.shoot.click();
    expect(f.input).not.toHaveBeenCalled();
    k.open();
    k.set("Power", "70");
    k.shoot.click();
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .7 }, 15]]);
  });

  it.each(["replacement", "leave", "destroy", "hidden", "blur"])("retires keyboard aim on %s", reason => {
    const f = setup(false, false);
    const k = keyboard(f);
    k.open();
    k.set("Power", "40");
    k.shoot.focus();
    if (reason === "replacement") f.overlay.render({ ...f.game, turnId: 12, player2: { ...bob, sessionId: "other" } });
    if (reason === "leave") f.header().click();
    if (reason === "destroy") f.overlay.destroy();
    if (reason === "hidden") {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    if (reason === "blur") window.dispatchEvent(new Event("blur"));
    k.shoot.click();
    expect(f.input).not.toHaveBeenCalled();
    expect(k.toggle.getAttribute("aria-expanded")).toBe("false");
    expect(f.leave).toHaveBeenCalledTimes(reason === "leave" ? 1 : 0);
  });

  it("retires an unconfirmed shot and its timer when the room answers or the table closes", () => {
    const f = setup(false, false);
    const k = keyboard(f);
    k.open();
    k.set("Power", "40");
    k.shoot.click();
    f.overlay.render({ ...f.game, turnId: 20 });
    vi.advanceTimersByTime(4000);
    expect(f.status().textContent).toMatch(/your shot/i);
    k.open();
    k.set("Power", "50");
    k.shoot.click();
    f.overlay.destroy();
    vi.advanceTimersByTime(4000);
    expect(f.input).toHaveBeenCalledTimes(2);
    expect(f.leave).not.toHaveBeenCalled();
  });

  it("ignores an old table before replacing the current shot or redirecting Leave", () => {
    const f = setup(false, false);
    const k = keyboard(f);
    k.open();
    k.set("Power", "40");
    f.overlay.render({ ...f.game, id: "previous-table", turnId: 3 });
    k.shoot.click();
    expect(f.input.mock.calls).toEqual([["pool", { angleRad: 0, power: .4 }, 11]]);
    f.header().click();
    expect(f.leave.mock.calls).toEqual([["pool"]]);
  });
});

describe("Window Weave overlay", () => {
  const target = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  function weave(turnId: number, turn: "rows" | "columns" | null): ActiveGame {
    return {
      id: "window", type: "window-weave", turnId, player1: alice, player2: bob, score1: 0, score2: 0,
      winnerSessionId: null, status: turn === null ? "gameover" : "playing",
      state: { target, panes: turn === null ? target : [3, 1, 2, 4, 5, 6, 7, 8, 9], turn },
    };
  }
  function button(dialog: HTMLElement, text: string) {
    return Array.from(dialog.querySelectorAll("button")).find(item => item.textContent === text)!;
  }

  it("shows the seat and the two distinct readouts, then sends only one explicit move per turn", () => {
    const f = fixture();
    const active = weave(5, "rows");
    f.overlay.render(active);
    expect(f.dialog.querySelector(".weave-seats .self")?.textContent).toBe("Rows · Alice · You");
    const tables = Array.from(f.dialog.querySelectorAll("table"));
    expect(tables.map(t => t.caption?.textContent)).toEqual(["Target", "Our window"]);
    expect(tables.map(t => Array.from(t.querySelectorAll("td[data-pane] b"), b => b.textContent).join("")))
      .toEqual(["123456789", "312456789"]);
    expect(computeAccessibleName(tables[1].querySelector("td[data-pane]")!)).toBe("3 triangle");
    const rotate = button(f.dialog, "Row 1 left");
    const pass = button(f.dialog, "Pass turn");
    rotate.focus();
    rotate.click();
    pass.click();
    expect(f.input.mock.calls).toEqual([["window", { action: "rotate", line: 1, direction: "left" }, 5]]);
    expect(f.status().textContent).toContain("Waiting for the table");
    expect(document.activeElement).toBe(f.status());
    f.overlay.render(weave(5, "rows"));
    expect(rotate.disabled).toBe(true);
    f.overlay.render(weave(6, "columns"));
    expect(pass.disabled).toBe(true);
    expect(f.status().textContent).toContain("Your colleague’s turn");
    f.overlay.render(weave(7, "rows"));
    expect(button(f.dialog, "Row 1 left")).toBe(rotate);
    pass.click();
    expect(f.input.mock.calls.at(-1)).toEqual(["window", { action: "pass" }, 7]);
    expect(f.leave).not.toHaveBeenCalled();
  });

  it("keeps a shared finish and one vote per seat, even when a prior snapshot arrives late", () => {
    const f = fixture("bob");
    f.overlay.render(weave(8, "columns"));
    expect(f.dialog.querySelector(".weave-seats .self")?.textContent).toBe("Columns · Bob · You");
    button(f.dialog, "Column 2 down").click();
    expect(f.input.mock.calls).toEqual([["window", { action: "rotate", line: 2, direction: "down" }, 8]]);
    const complete = weave(9, null);
    f.overlay.render(complete);
    expect(f.status().textContent).toBe("Window complete");
    expect(f.dialog.textContent).not.toMatch(/draw|victory|lost|winner/i);
    const restart = button(f.dialog, "New puzzle");
    restart.click();
    restart.click();
    expect(f.input.mock.calls.at(-1)).toEqual(["window", { action: "restart" }, 9]);
    const vote = { ...complete, state: { target, panes: target, turn: null, restartVote: "columns" as const } };
    f.overlay.render(vote);
    f.overlay.render(complete);
    expect(restart.disabled).toBe(true);
    expect(f.status().textContent).toContain("Waiting for your colleague");
    f.overlay.render(weave(10, "rows"));
    f.overlay.render(vote);
    expect(f.status().textContent).toContain("Your colleague’s turn");
    expect(restart.hidden).toBe(true);
    expect(f.input).toHaveBeenCalledTimes(2);
  });

  it("keeps only a received result through departure and replaces the former seat's controls", () => {
    const f = fixture("bob");
    f.overlay.render(weave(2, "columns"));
    const stale = button(f.dialog, "Column 1 up");
    f.overlay.render(weave(3, null));
    const waiting: ActiveGame = { ...weave(4, "rows"), state: null, status: "waiting", player1: bob, player2: null };
    f.overlay.render(waiting);
    expect(f.status().textContent).toContain("Waiting for a colleague");
    expect(f.dialog.querySelector(".weave-previous")?.hasAttribute("hidden")).toBe(false);
    expect(f.dialog.querySelector(".weave-windows")?.hasAttribute("hidden")).toBe(true);
    f.overlay.render({ ...weave(5, "rows"), player1: bob, player2: alice });
    expect(f.dialog.querySelector(".weave-previous")?.hasAttribute("hidden")).toBe(true);
    stale.click();
    expect(f.input).not.toHaveBeenCalled();
    const current = button(f.dialog, "Row 1 left");
    f.overlay.destroy();
    current.click();
    expect(f.input).not.toHaveBeenCalled();
    expect(f.leave).not.toHaveBeenCalled();
  });

  it("shows honest unavailability and no actions for incomplete or malformed snapshots", () => {
    for (const game of [
      { ...weave(1, "rows"), turnId: undefined },
      { ...weave(2, "rows"), state: { target, panes: target, turn: "rows" as const } },
      { ...weave(3, null), state: { target, panes: [1, 1, 2, 3, 4, 5, 6, 7, 8], turn: null } },
    ]) {
      const f = fixture();
      f.overlay.render(game);
      expect(f.status().textContent).toContain("Puzzle unavailable");
      expect(f.dialog.querySelector(".weave-controls")?.hasAttribute("hidden")).toBe(true);
      button(f.dialog, "Pass turn").click();
      button(f.dialog, "New puzzle").click();
      expect(f.input).not.toHaveBeenCalled();
      f.header().click();
      expect(f.leave.mock.calls).toEqual([["window"]]);
      f.overlay.destroy();
    }
  });

  it("allows explicit retry after lost replies and clears callbacks on replacement", () => {
    vi.useFakeTimers();
    const schedule = vi.spyOn(window, "setTimeout");
    const cancel = vi.spyOn(window, "clearTimeout");
    const f = fixture();
    f.overlay.render(weave(8, "rows"));
    const pass = button(f.dialog, "Pass turn");
    pass.click();
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.input).toHaveBeenCalledOnce();
    expect(pass.disabled).toBe(false);
    pass.click();
    f.header().click();
    f.header().click();
    expect(f.leave).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.leave).toHaveBeenCalledOnce();
    f.header().click();
    expect(f.leave).toHaveBeenCalledTimes(2);
    const pending = schedule.mock.results.at(-1)!.value;
    f.overlay.render(tic(10, "alice"));
    expect(f.dialog.hasAttribute("data-weave")).toBe(false);
    expect(cancel).toHaveBeenCalledWith(pending);
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.dialog.textContent).not.toContain("Leave not confirmed");
    pass.click();
    expect(f.input).toHaveBeenCalledTimes(2);
  });
});

describe("persistent accessible multiplayer board overlay", () => {
  describe.each([
    { game: tic(2, "alice"), first: "X", second: "O" },
    { game: connect(2, "alice"), first: "Red", second: "Yellow" },
  ])("$game.type scoreboard", ({ game, first, second }) => {
    it.each(["alice", "bob", "spectator"])("labels only the viewer's seat for identical names (%s)", self => {
      const f = fixture(self);
      const same = { ...game, player1: { ...alice, name: "Alex" }, player2: { ...bob, name: "Alex" } };
      f.overlay.render(same);
      const labels = () => Array.from(f.dialog.querySelectorAll(".game-avatar-icon"));
      const initial = labels();
      expect(initial.map(el => el.textContent)).toEqual([
        "Alex (" + first + ")" + (self === "alice" ? " ·\u00a0You" : ""),
        "Alex (" + second + ")" + (self === "bob" ? " ·\u00a0You" : ""),
      ]);
      expect(f.dialog.querySelectorAll(".game-player-badge.self")).toHaveLength(self === "spectator" ? 0 : 1);
      const focus = self === "alice" ? f.cells()[2] : f.header();
      focus.focus();
      const status = f.status().textContent;
      f.overlay.render(same);
      f.overlay.render({ ...same, player2: { ...bob, name: "Renamed" } });
      expect(labels()[0]).toBe(initial[0]);
      expect(labels()[1]).toBe(initial[1]);
      expect(initial[1].textContent).toBe("Renamed (" + second + ")" + (self === "bob" ? " ·\u00a0You" : ""));
      expect(f.status().textContent).toBe(status);
      expect(document.activeElement).toBe(focus);
      expect(f.dialog.querySelectorAll("[aria-live]")).toHaveLength(1);
      expect(f.input).not.toHaveBeenCalled();
      expect(f.leave).not.toHaveBeenCalled();
    });

    function focusedBoard() {
      const f = fixture();
      f.overlay.render(game);
      const button = f.cells()[2];
      button.focus();
      button.style.outlineWidth = "2px";
      button.style.outlineOffset = "2px";
      const focus = vi.spyOn(button, "focus");
      const port = f.dialog;
      Object.defineProperties(port, { clientHeight: { value: 200 }, clientWidth: { value: 300 } });
      port.scrollTop = 10;
      vi.spyOn(port, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 200));
      const rect = vi.spyOn(button, "getBoundingClientRect").mockImplementation(() => {
        const wrapped = port.querySelector(".board-scoreboard")!.textContent!.includes("Long");
        return new DOMRect(90, (wrapped ? 170 : 164) - port.scrollTop, 36, 38);
      });
      const rename = { ...game, player2: { ...bob, name: "Long name" } };
      return { ...f, button, focus, rect, rename };
    }

    it("keeps a newly clipped focus ring visible without refocusing or following duplicate updates", () => {
      const f = focusedBoard();
      f.overlay.render(game);
      expect(f.rect).not.toHaveBeenCalled();
      f.overlay.render(f.rename);
      // The button still fits at 198px. Only two pixels of outline are missing.
      expect(f.dialog.scrollTop).toBe(12);
      expect(document.activeElement).toBe(f.button);
      expect(f.focus).not.toHaveBeenCalled();
      expect(f.input).not.toHaveBeenCalled();
      expect(f.leave).not.toHaveBeenCalled();
      f.rect.mockClear();
      f.dialog.scrollTop = 0;
      f.overlay.render(f.rename);
      expect(f.rect).not.toHaveBeenCalled();
      expect(f.dialog.scrollTop).toBe(0);
    });

    it("leaves an already clipped button and an intervening scroll alone", () => {
      const f = focusedBoard();
      f.dialog.scrollTop = 4;
      f.overlay.render(f.rename);
      expect(f.dialog.scrollTop).toBe(4);
      f.overlay.render(game);
      f.dialog.scrollTop = 10;
      const name = f.dialog.querySelectorAll(".game-avatar-icon")[1];
      const text = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!;
      Object.defineProperty(name, "textContent", {
        get: () => text.get!.call(name),
        set(value) { text.set!.call(name, value); f.dialog.scrollTop = 7; },
      });
      f.overlay.render(f.rename);
      expect(f.dialog.scrollTop).toBe(7);
      expect(f.focus).not.toHaveBeenCalled();
    });

    it("defers to the existing focus handoff when a rename also retires the control", () => {
      const f = focusedBoard();
      const state = game.state as TicTacToeState | ConnectFourState;
      f.overlay.render({ ...f.rename, turnId: 3, state: { ...state, turn: "bob" } });
      expect(f.button.disabled).toBe(true);
      expect(document.activeElement).toBe(f.status());
      expect(f.dialog.scrollTop).toBe(10);
      expect(f.focus).not.toHaveBeenCalled();
    });

    it("tracks a seat change, the outcome and empty positions in the same view", () => {
      const f = fixture("bob");
      const names = () => Array.from(f.dialog.querySelectorAll(".game-avatar-icon"), el => el.textContent);
      f.overlay.render(game);
      f.overlay.render({ ...game, turnId: 3, status: "gameover", winnerSessionId: "bob", score2: 1 });
      expect(names()).toEqual(["Alice (" + first + ")", "Bob (" + second + ") ·\u00a0You"]);
      expect(f.dialog.querySelector(".p2 .game-score")?.textContent).toBe("1");
      f.overlay.render({ ...game, turnId: 4, status: "waiting", player1: bob, player2: null, state: null });
      expect(names()).toEqual(["Bob (" + first + ") ·\u00a0You", "Waiting... (" + second + ")"]);
      f.overlay.render({ ...game, turnId: 5, player1: { ...bob, sessionId: "new" }, player2: alice });
      expect(names()).toEqual(["Bob (" + first + ")", "Alice (" + second + ")"]);
      expect(f.dialog.querySelector(".game-player-badge.self")).toBeNull();
      f.overlay.render({ ...game, turnId: 6, status: "idle", player1: null, player2: null, state: null });
      expect(names()).toEqual(["Empty (" + first + ")", "Waiting... (" + second + ")"]);
      expect(f.input).not.toHaveBeenCalled();
      expect(f.leave).not.toHaveBeenCalled();
    });

    it("does not label an empty session identifier as the viewer", () => {
      const f = fixture("");
      f.overlay.render({ ...game, player1: { ...alice, sessionId: "" } });
      expect(f.dialog.querySelector(".game-player-badge.self")).toBeNull();
      expect(f.dialog.querySelector(".board-scoreboard")?.textContent).not.toContain(" ·\u00a0You");
    });
  });

  it("marks only the confirmed square across pending input, conflicting snapshots and a new pair", () => {
    const f = fixture();
    const mark = () => f.dialog.querySelectorAll("[data-last-move]");
    const start = tic(10, "alice", { 0: "X", 3: "O", 4: "X", 1: "O" });
    const state = start.state as TicTacToeState;
    f.overlay.render({ ...start, state: { ...state, lastCell: 1 } });
    const cells = f.cells();
    expect(Array.from(mark())).toEqual([cells[1]]);
    expect(computeAccessibleName(cells[1])).toBe("Row 1, column 2: O, Last move");
    cells[8].focus();
    cells[8].click();
    expect(f.input).toHaveBeenCalledWith("ttt", { cellIndex: 8 }, 10);
    expect(Array.from(mark())).toEqual([cells[1]]);
    // Both O squares are plausible, but the same token cannot relocate the cue.
    f.overlay.render({ ...start, state: { ...state, lastCell: 3 } });
    f.overlay.render({ ...start, turnId: 9, state: { ...state, lastCell: 3 } });
    expect(Array.from(mark())).toEqual([cells[1]]);
    expect(cells[8].disabled).toBe(true);
    f.overlay.render({ ...start, turnId: 13, status: "gameover", winnerSessionId: "alice", score1: 1,
      state: { turn: "alice", board: ["X", "O", "", "O", "X", "", "", "", "X"], lastCell: 8 } });
    expect(Array.from(mark())).toEqual([cells[8]]);
    expect(computeAccessibleName(cells[1])).toBe("Row 1, column 2: O");
    expect(f.status().textContent).toContain("You won!");
    f.overlay.render(tic(14, "alice", {}, { status: "waiting", player2: null, state: null }));
    expect(mark()).toHaveLength(0);
    f.overlay.render(tic(15, "alice"));
    expect(mark()).toHaveLength(0);
    expect(f.input).toHaveBeenCalledTimes(1);
  });

  it("ignores malformed, missing or inconsistent placements without disabling an ordinary board", () => {
    const f = fixture();
    const board = ["X", "", "", "", "", "", "", "", ""];
    const legacy = tic(1, "bob", { 0: "X" });
    f.overlay.render(legacy);
    expect(f.dialog.querySelector("[data-last-move]")).toBeNull();
    for (const [i, lastCell] of [null, "0", false, -1, 9, 0.5, NaN, Infinity, 1].entries()) {
      f.overlay.render({ ...legacy, turnId: 2 + i, state: { turn: "bob", board, lastCell } as TicTacToeState });
      expect(f.dialog.querySelector("[data-last-move]")).toBeNull();
      expect(computeAccessibleName(f.cells()[0])).toBe("Row 1, column 1: X");
    }
    f.overlay.render({ ...legacy, turnId: 20, state: { turn: "alice", board, lastCell: 0 } });
    expect(f.dialog.querySelector("[data-last-move]")).toBeNull();
    expect(f.cells()[1].disabled).toBe(false);
    f.overlay.render({ ...legacy, turnId: 21, status: "gameover", winnerSessionId: "bob",
      state: { turn: "alice", board, lastCell: 0 } });
    expect(f.dialog.querySelector("[data-last-move]")).toBeNull();
    expect(f.input).not.toHaveBeenCalled();
  });

  it("does not release an unversioned move when an optional marker arrives without a new turn", () => {
    const f = fixture();
    const game = tic(undefined, "alice", { 0: "X", 1: "O" });
    f.overlay.render(game);
    f.cells()[2].click();
    const state = game.state as TicTacToeState;
    f.overlay.render({ ...game, state: { ...state, lastCell: 1 } });
    expect(f.dialog.querySelector("[data-last-move]")).toBeNull();
    expect(f.cells().every(button => button.disabled)).toBe(true);
    expect(f.input).toHaveBeenCalledTimes(1);
  });

  it("identifies the top disc in the semantic table and keeps column controls independent", () => {
    const f = fixture();
    const board = Array.from({ length: 6 }, () => Array<string>(7).fill(""));
    board[5][3] = "R";
    board[4][3] = "Y";
    board[3][3] = "R";
    const game = connect(5, "bob", board);
    const slots = () => f.dialog.querySelectorAll(".c4-slot");
    const readout = () => f.dialog.querySelectorAll(".c4-readout td");
    f.overlay.render({ ...game, state: { turn: "bob", board, lastCell: 24 } });
    expect(f.dialog.querySelector("[data-last-move]")).toBe(slots()[24]);
    expect(readout()[24].textContent).toBe("Red · Last move");
    expect(readout()[38].textContent).toBe("Red");
    expect(computeAccessibleName(f.cells()[3])).toBe("Column 4: 3 of 6 filled");
    f.overlay.render({ ...game, turnId: 6, state: { turn: "bob", board, lastCell: 38 } });
    expect(f.dialog.querySelector("[data-last-move]")).toBeNull();
    expect(readout()[24].textContent).toBe("Red");
    f.overlay.render({ ...game, turnId: 7, state: { turn: "bob", board, lastCell: 31 } });
    expect(f.dialog.querySelector("[data-last-move]")).toBeNull();
    expect(f.input).not.toHaveBeenCalled();
  });

  it("gives all nine native cells distinct coordinate and readable state names; arrow keys navigate valid controls", () => {
    const f = fixture();
    f.overlay.render(tic(2, "alice", { 1: "O", 7: "X" }));
    const cells = f.cells(), names = cells.map(button => computeAccessibleName(button));
    expect(names).toEqual([
      "Row 1, column 1: Empty", "Row 1, column 2: O", "Row 1, column 3: Empty",
      "Row 2, column 1: Empty", "Row 2, column 2: Empty", "Row 2, column 3: Empty",
      "Row 3, column 1: Empty", "Row 3, column 2: X", "Row 3, column 3: Empty",
    ]);
    expect(cells[1].disabled && cells[7].disabled).toBe(true);
    expect(cells[0].type).toBe("button");
    expect(computeAccessibleName(f.header())).toBe("Leave game");
    cells[0].focus();
    const right = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    cells[0].dispatchEvent(right);
    expect(right.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cells[2]); // skip already occupied
    expect(f.input).not.toHaveBeenCalled();
    cells[2].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(cells[5]);
    // Native button activation (Enter/Space in a browser) enters the same path.
    cells[5].click();
    expect(f.input).toHaveBeenCalledTimes(1);
    expect(f.input).toHaveBeenCalledWith("ttt", { cellIndex: 5 }, 2);
  });

  it("retains control identity/focus across duplicate snapshots, submits only once per turn and restores a valid coordinate", async () => {
    const f = fixture();
    f.overlay.render(tic(10, "alice"));
    const cells = f.cells(), status = f.status();
    cells[4].focus();
    const mutations = vi.fn();
    const observer = new MutationObserver(mutations);
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    observer.observe(cells[4], { attributes: true, attributeFilter: ["aria-label", "disabled"] });
    f.overlay.render(tic(10, "alice"));
    await Promise.resolve();
    expect(f.cells().every((cell, index) => cell === cells[index])).toBe(true);
    expect(f.status()).toBe(status);
    expect(document.activeElement).toBe(cells[4]);
    expect(mutations).not.toHaveBeenCalled();
    cells[4].click();
    cells[3].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).toHaveBeenCalledTimes(1);
    expect(f.input).toHaveBeenCalledWith("ttt", { cellIndex: 4 }, 10);
    expect(document.activeElement).toBe(status);
    expect(status.textContent).toContain("Move sent");
    f.overlay.render(tic(10, "alice"));
    expect(cells.every(button => button.disabled)).toBe(true);
    f.overlay.render(tic(11, "bob", { 4: "X" }));
    expect(document.activeElement).toBe(status);
    expect(status.textContent).toContain("Bob");
    f.overlay.render(tic(12, "alice", { 4: "X", 1: "O" }));
    expect(f.cells().every((cell, index) => cell === cells[index])).toBe(true);
    expect(document.activeElement).toBe(cells[3]); // original now occupied
    expect(status.textContent).toBe("Your turn!");
    f.overlay.render(tic(11, "bob", { 4: "X" })); // late old generation
    f.overlay.render(tic(12, "bob", { 4: "X", 1: "O" })); // inconsistent duplicate token
    expect(document.activeElement).toBe(cells[3]);
    cells[3].click();
    expect(f.input).toHaveBeenLastCalledWith("ttt", { cellIndex: 3 }, 12);
    expect(f.input).toHaveBeenCalledTimes(2);
    observer.disconnect();
  });

  it("names each Connect Four column, exposes actual table cells and prevents full-column or duplicate sends", () => {
    const f = fixture();
    const grid = Array.from({ length: 6 }, () => Array<string>(7).fill(""));
    grid.forEach((row, index) => { row[0] = index % 2 ? "Y" : "R"; });
    grid[5][2] = "R";
    f.overlay.render(connect(20, "alice", grid));
    const controls = f.cells();
    expect(controls.map(button => computeAccessibleName(button))).toEqual([
      "Column 1: 6 of 6 filled, full", "Column 2: 0 of 6 filled", "Column 3: 1 of 6 filled",
      "Column 4: 0 of 6 filled", "Column 5: 0 of 6 filled", "Column 6: 0 of 6 filled", "Column 7: 0 of 6 filled",
    ]);
    const table = f.dialog.querySelector("table")!;
    expect(computeAccessibleName(table)).toContain("Connect Four board");
    expect(table.tBodies[0].rows.length).toBe(6);
    expect(table.tBodies[0].rows[0].cells[1].textContent).toBe("Red");
    expect(table.tBodies[0].rows[5].cells[3].textContent).toBe("Red");
    expect(table.tBodies[0].rows[0].cells[2].textContent).toBe("Empty");
    expect(controls[0].disabled).toBe(true);
    controls[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).not.toHaveBeenCalled();
    controls[2].focus();
    controls[2].click();
    controls[3].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).toHaveBeenCalledTimes(1);
    expect(f.input).toHaveBeenCalledWith("c4", { colIndex: 2 }, 20);
    f.overlay.render(connect(21, "bob", grid));
    expect(f.cells().every((cell, index) => cell === controls[index])).toBe(true);
    expect(f.dialog.querySelector("table")).toBe(table);
  });

  it("never steals focus from Leave or another control; ends with reachable return and restores origin on teardown", () => {
    const f = fixture();
    f.overlay.render(tic(1, "alice"));
    const controls = f.cells(), leave = f.header();
    leave.focus();
    f.overlay.render(tic(2, "bob", { 0: "X" }));
    expect(document.activeElement).toBe(leave);
    f.outside.focus();
    f.overlay.render(tic(3, "alice", { 0: "X", 2: "O" }));
    expect(document.activeElement).toBe(f.outside);
    controls[4].focus();
    f.overlay.render(tic(4, "alice", { 0: "X", 2: "O", 4: "X" },
      { status: "gameover", winnerSessionId: "alice", score1: 1 }));
    const back = f.dialog.querySelector<HTMLButtonElement>(".game-over-btn")!;
    expect(document.activeElement).toBe(back);
    expect(computeAccessibleName(back)).toBe("Return to Office");
    expect(f.status().textContent).toContain("You won!");
    expect(controls.every(button => button.disabled)).toBe(true);
    back.click();
    leave.click();
    f.dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(f.leave).toHaveBeenCalledTimes(1);
    expect(f.leave).toHaveBeenCalledWith("ttt");
    f.overlay.destroy();
    expect(document.activeElement).toBe(f.origin);
    controls[5].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).not.toHaveBeenCalled();
  });

  it("keeps waiting and rematch controls keyed, rejects detached clicks and reports spectator outcomes correctly", () => {
    const f = fixture("spectator");
    f.overlay.render(tic(1, "alice", {}, { status: "waiting", player2: null, state: null }));
    const old = f.cells();
    expect(f.status().textContent).toContain("Spectating");
    expect(old.every(button => button.disabled)).toBe(true);
    f.overlay.render(tic(2, "alice"));
    expect(f.cells().every((cell, index) => cell === old[index])).toBe(true);
    expect(f.status().textContent).toContain("Alice");
    old[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    f.overlay.render(tic(3, "bob", { 2: "O" }, { status: "gameover", winnerSessionId: "bob" }));
    expect(f.status().textContent).toContain("Bob won");
    f.overlay.render(tic(4, "alice", {}, { status: "waiting", player2: null, state: null }));
    f.overlay.render(tic(5, "alice"));
    expect(f.cells().every((cell, index) => cell === old[index])).toBe(true);
    expect(f.dialog.querySelector<HTMLElement>(".game-over-banner")!.hidden).toBe(true);
    f.overlay.render(connect(6, "alice"));
    expect(f.cells()).toHaveLength(7);
    f.overlay.render(tic(5, "alice")); // previous table's stale generation
    expect(f.cells()).toHaveLength(7);
    old[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).not.toHaveBeenCalled();
  });

  it("does not send a move or retarget leave after synchronous focus repair supersedes the table/turn", () => {
    const f = fixture();
    f.overlay.render(tic(10, "alice"));
    const controls = f.cells();
    controls[0].focus();
    f.status().addEventListener("focus", () => {
      f.overlay.render(tic(11, "bob", { 1: "X" }));
    }, { once: true });
    controls[0].click();
    expect(f.input).not.toHaveBeenCalled();
    expect(f.status().textContent).toContain("Bob");
    f.overlay.render(tic(12, "alice", { 1: "X", 2: "O" }));
    controls[0].focus();
    f.status().addEventListener("focus", () => {
      f.overlay.render(connect(13, "alice"));
    }, { once: true });
    f.dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(f.leave).not.toHaveBeenCalled();
    expect(f.cells()).toHaveLength(7);
    expect(computeAccessibleName(f.header())).toBe("Leave game");
    f.header().click();
    expect(f.leave).toHaveBeenCalledWith("c4");
    expect(f.leave).toHaveBeenCalledTimes(1);
  });

  it("does not update or reopen a view destroyed by replacement focus", () => {
    const f = fixture();
    f.overlay.render(tic(1, "alice"));
    f.cells()[0].focus();
    const destroyOnFocus = (event: FocusEvent) => {
      if ((event.target as HTMLElement).classList.contains("game-leave-btn")) f.overlay.destroy();
    };
    document.addEventListener("focusin", destroyOnFocus);
    try {
      expect(() => f.overlay.render(connect(2, "alice"))).not.toThrow();
      expect(f.dialog.isConnected).toBe(false);
      expect(document.activeElement).toBe(f.origin);
      expect(f.input).not.toHaveBeenCalled();
      expect(f.leave).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("focusin", destroyOnFocus);
    }
  });

  it("does not replace a newer same-view render made by a focus listener", () => {
    const f = fixture();
    f.overlay.render(tic(1, "alice"));
    f.cells()[0].focus();
    const replaceOnFocus = (event: FocusEvent) => {
      if ((event.target as HTMLElement).classList.contains("game-leave-btn"))
        f.overlay.render(connect(3, "bob"));
    };
    document.addEventListener("focusin", replaceOnFocus);
    try {
      f.overlay.render(connect(2, "alice"));
      expect(f.status().textContent).toContain("Bob");
      expect(f.cells().every(button => button.disabled)).toBe(true);
    } finally {
      document.removeEventListener("focusin", replaceOnFocus);
    }
  });

  it("allows deliberate same-generation retry after a silent move drop but never automatically resends", () => {
    vi.useFakeTimers();
    const f = fixture();
    f.overlay.render(tic(10, "alice"));
    const controls = f.cells();
    controls[0].focus();
    controls[0].click();
    expect(f.input).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(BOARD_RETRY_MS - 1);
    expect(controls.every(cell => cell.disabled)).toBe(true);
    controls[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(f.input).toHaveBeenCalledTimes(1);
    expect(f.status().textContent).toContain("Retry the same move");
    expect(document.activeElement).toBe(f.status());
    expect(controls[0].disabled).toBe(false);
    expect(controls.slice(1).every(cell => cell.disabled)).toBe(true);
    const reload = Array.from(f.dialog.querySelectorAll("button")).find(button =>
      computeAccessibleName(button) === "Reload office to reconnect")!;
    expect(reload.hidden).toBe(false);
    controls[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).toHaveBeenCalledTimes(1);
    for (const key of ["Enter", " "]) {
      const held = new KeyboardEvent("keydown", { key, repeat: true, cancelable: true });
      controls[0].dispatchEvent(held);
      expect(held.defaultPrevented).toBe(true);
      // A fresh press still belongs to the browser's native button behavior.
      expect(controls[0].dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }))).toBe(true);
    }
    expect(f.input).toHaveBeenCalledTimes(1);
    controls[0].click();
    expect(f.input).toHaveBeenCalledTimes(2);
    expect(f.input).toHaveBeenLastCalledWith("ttt", { cellIndex: 0 }, 10);
    f.overlay.render(tic(11, "bob", { 0: "X" }));
    vi.advanceTimersByTime(BOARD_RETRY_MS * 2);
    expect(f.status().textContent).toContain("Bob");
    expect(f.input).toHaveBeenCalledTimes(2);
  });

  it("permits Escape to leave while a move is pending and permits manual retry of a dropped leave", () => {
    vi.useFakeTimers();
    const f = fixture();
    f.overlay.render(tic(10, "alice"));
    f.cells()[0].focus();
    f.cells()[0].click();
    const escape = () => f.dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    escape();
    escape();
    f.header().click();
    expect(f.input).toHaveBeenCalledTimes(1);
    expect(f.leave).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.leave).toHaveBeenCalledTimes(1);
    expect(f.status().textContent).toContain("Leave not confirmed");
    expect(f.status().textContent).toContain("reload to reconnect");
    expect(f.header().getAttribute("aria-disabled")).toBe("false");
    const held = new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true, cancelable: true });
    f.dialog.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    expect(f.leave).toHaveBeenCalledTimes(1);
    escape();
    expect(f.leave).toHaveBeenCalledTimes(2);
    f.overlay.destroy();
    vi.advanceTimersByTime(BOARD_RETRY_MS * 2);
    expect(f.leave).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not repeat ambiguous legacy moves without a wire generation", () => {
    vi.useFakeTimers();
    const f = fixture();
    f.overlay.render(tic(undefined, "alice"));
    f.cells()[0].click();
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.status().textContent).toContain("Leave and rejoin");
    expect(f.cells().every(cell => cell.disabled)).toBe(true);
    f.cells()[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).toHaveBeenCalledTimes(1);
    f.header().click();
    expect(f.leave).toHaveBeenCalledTimes(1);
  });

  it("permits the second seated player only on their new turn and sends the same wire shape", () => {
    const f = fixture("bob");
    f.overlay.render(tic(10, "alice"));
    const controls = f.cells();
    expect(controls.every(cell => cell.disabled)).toBe(true);
    expect(f.status().textContent).toContain("Alice");
    f.overlay.render(tic(11, "bob", { 4: "X" }));
    expect(controls[4].disabled).toBe(true);
    expect(controls[2].disabled).toBe(false);
    controls[2].focus();
    controls[2].click();
    expect(f.input).toHaveBeenCalledTimes(1);
    expect(f.input).toHaveBeenCalledWith("ttt", { cellIndex: 2 }, 11);
  });
  it("fences a legacy undefined token by the actual snapshot, without inventing wire tokens", () => {
    const f = fixture();
    f.overlay.render(tic(undefined, "alice"));
    f.cells()[0].click();
    f.overlay.render(tic(undefined, "alice"));
    f.cells()[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(f.input).toHaveBeenCalledTimes(1);
    expect(f.input).toHaveBeenCalledWith("ttt", { cellIndex: 0 }, undefined);
    f.overlay.render(tic(undefined, "bob", { 0: "X" }));
    f.overlay.render(tic(undefined, "alice", { 0: "X", 1: "O" }));
    f.cells()[2].click();
    expect(f.input).toHaveBeenLastCalledWith("ttt", { cellIndex: 2 }, undefined);
  });
});

describe("Pong court presentation", () => {
  function match() {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const f = fixture();
    const name = "W".repeat(24);
    const game: ActiveGame = { type: "ping-pong", id: "table", turnId: 4,
      player1: { ...alice, name }, player2: { ...bob, name }, status: "playing",
      state: { paddle1Y: 160, paddle2Y: 160, ballX: 300, ballY: 200 },
      score1: 4, score2: 2, winnerSessionId: null };
    f.overlay.render(game);
    return { ...f, game, name };
  }

  it("shows full names, scores and exact paddle ownership without assigning departments", () => {
    const { dialog, overlay, header, game, name, input, leave } = match();
    const left = dialog.querySelector(".game-player-badge.p1")!;
    const right = dialog.querySelector(".game-player-badge.p2")!;
    const canvas = dialog.querySelector("canvas")!;
    expect(dialog.dataset.pong).toBe("playing");
    expect([canvas.width, canvas.height]).toEqual([600, 400]);
    expect(dialog.querySelector("[data-dept]")).toBeNull();
    expect(computeAccessibleName(header())).toBe("Leave game");
    expect(left.textContent).toContain("Left · You");
    expect(right.textContent).toContain("Right");
    for (const badge of [left, right]) expect(badge.textContent).toContain(name);
    expect(left.querySelector(".game-score")!.textContent).toBe("4");
    expect(right.querySelector(".game-score")!.textContent).toBe("2");

    // Identical display names and scores must not mask a change in seat.
    overlay.render({ ...game, player1: game.player2, player2: game.player1, turnId: 5 });
    expect(left.textContent).not.toContain("You");
    expect(right.textContent).toContain("Right · You");
    expect(dialog.querySelector(".self")).toBe(right);
    expect(dialog.querySelector("canvas")).toBe(canvas);
    expect(document.activeElement).toBe(header());
    expect(input).not.toHaveBeenCalled();
    expect(leave).not.toHaveBeenCalled();
    header().click();
    expect(leave).toHaveBeenCalledTimes(1);
    expect(leave).toHaveBeenCalledWith("table");
  });

  it("keeps the serve label legible outside the scaled buffer and follows the current snapshot", () => {
    const { dialog, overlay, game, input } = match();
    const label = dialog.querySelector(".pong-serve")!;
    const serve = (serveIn: number) => overlay.render({ ...game, state: {
      paddle1Y: 160, paddle2Y: 160, ballX: 300, ballY: 200, serveIn,
    } });
    expect(label.textContent).toBe("");
    serve(1500);
    expect(label.textContent).toBe("Serve in 2…");
    const text = label.firstChild;
    serve(1100);
    expect(label.firstChild).toBe(text);
    serve(850);
    expect(label.textContent).toBe("Serve in 1…");
    serve(0);
    expect(label.textContent).toBe("");
    serve(700);
    overlay.render({ ...game, status: "gameover" });
    expect(dialog.querySelector(".pong-serve")).toBeNull();
    overlay.render(game);
    expect(dialog.querySelector(".pong-serve")!.textContent).toBe("");
    expect(input).not.toHaveBeenCalled();
  });

  it("scopes compact play to its court and clears it on result, waiting, type change and disposal", () => {
    const { dialog, overlay, game, input, leave } = match();
    overlay.render({ ...game, status: "gameover", winnerSessionId: "bob" });
    expect(dialog.dataset.pong).toBe("gameover");
    expect(dialog.querySelector(".game-over-title")).toBeTruthy();
    // A partner leaving starts a new waiting generation even after a result.
    overlay.render({ ...game, status: "waiting", state: null, player2: null, turnId: 5 });
    expect(dialog.dataset.pong).toBe("waiting");
    expect(dialog.querySelector(".p2")!.textContent).not.toContain("You");
    expect(dialog.querySelector(".pong-canvas")).toBeNull();
    overlay.render(tic(10, "alice"));
    expect(dialog.hasAttribute("data-pong")).toBe(false);
    expect(dialog.querySelector(".board-scoreboard")).toBeTruthy();
    overlay.render(game);
    overlay.destroy();
    expect(dialog.hasAttribute("data-pong")).toBe(false);
    expect(input).not.toHaveBeenCalled();
    expect(leave).not.toHaveBeenCalled();
  });
});
