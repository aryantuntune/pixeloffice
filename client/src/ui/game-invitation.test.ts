// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildDefaultBuilding, deriveCollision, gameStation, PresenceState, WINDOW_WEAVE_TABLE,
  type ActiveGame, type GameType, type PlayerSnapshot,
} from "@pixeloffice/shared";
import { BOARD_RETRY_MS } from "./board-games";
import { mountGameOverlay } from "./games";
import type { HudCallbacks } from "./hud";
import { Store } from "./state";

const self: PlayerSnapshot = {
  sessionId: "me", userId: "me", name: "Sam", avatarId: "ruby", department: "Engineering",
  x: 2, y: 2, dir: "down", presence: PresenceState.AVAILABLE, source: "SYSTEM",
};
const other = { sessionId: "other", name: "Lee", avatarId: "ruby" } as const;
const write = vi.fn<(value: string) => Promise<void>>();
let overlay: ReturnType<typeof mountGameOverlay> | undefined;

beforeEach(() => {
  vi.stubGlobal("navigator", { clipboard: { writeText: write } });
  write.mockReset().mockResolvedValue(undefined);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) {
      this.open = true;
      this.querySelector<HTMLButtonElement>(".game-leave-btn")?.focus();
    } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

afterEach(() => {
  overlay?.destroy();
  overlay = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function start(type: GameType = "pool", gameForeground?: HTMLDialogElement) {
  const building = structuredClone(buildDefaultBuilding());
  const floor = building.floors[2];
  let id = "lounge:" + type;
  if (type === "window-weave") {
    const table = { ...WINDOW_WEAVE_TABLE, x: 38, y: 21 };
    floor.furniture = floor.furniture.map(item => item.kind === "ping-pong-table" ? table : item);
    floor.solid = deriveCollision(floor);
    id = gameStation(floor.id, table)!.id;
  }
  const store = new Store(self.sessionId);
  store.welcome({
    self: { ...self, floorId: floor.id }, players: [], events: [], meeting: null, building,
    integrations: { googleCalendar: false, attendance: false, hrSignIn: false },
  });
  store.acceptFloor(floor);
  const leave = vi.fn(), join = vi.fn(), input = vi.fn();
  const callbacks = { onLeaveGame: leave, onGameInput: input, onJoinGame: join, placedGames: true, gameForeground };
  const view = overlay = mountGameOverlay(document.body, store, callbacks as unknown as HudCallbacks);
  const waiting: ActiveGame = {
    id, type, status: "waiting", player1: self, player2: null, turnId: 2,
    score1: 0, score2: 0, state: null, winnerSessionId: null,
  };
  const render = (changes: Partial<ActiveGame> = {}) => view.render({ ...waiting, ...changes });
  render();
  const dialog = document.querySelector("dialog")!;
  const button = () => dialog.querySelector<HTMLButtonElement>(".game-invitation button");
  const field = () => dialog.querySelector<HTMLTextAreaElement>(".game-invitation textarea");
  const status = () => dialog.querySelector<HTMLElement>(".game-invitation-feedback");
  const close = () => dialog.querySelector<HTMLButtonElement>(".game-leave-btn")!;
  return { store, floor, building, view, render, dialog, button, field, status, close, leave, join, input, waiting };
}

describe("Copy invitation in the game foreground", () => {
  it.each(["pool", "ping-pong", "tic-tac-toe", "connect-four", "window-weave"] as const)(
    "keeps one current invitation for %s and retires it when a partner joins",
    async type => {
      const f = start(type);
      const button = f.button()!;
      expect(button.textContent).toBe("Copy invitation");
      expect(write).not.toHaveBeenCalled();
      button.focus();
      f.store.upsertPlayer({ ...self, ...other, floorId: f.floor.id });
      f.render();
      expect(f.button()).toBe(button);
      expect(document.activeElement).toBe(button);
      button.click();
      button.click();
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0][0]).toContain("at Lounge · Floor 2?");
      await vi.waitFor(() => expect(f.status()?.textContent).toBe("Invitation copied."));
      expect(f.join).not.toHaveBeenCalled();
      expect(f.leave).not.toHaveBeenCalled();
      expect(f.input).not.toHaveBeenCalled();
      f.render({ status: "playing", player2: other, turnId: 3 });
      expect(f.button()).toBeNull();
      expect(document.activeElement).toBe(f.close());
      button.click();
      f.render(); // Older waiting frame.
      expect(f.button()).toBeNull();
      expect(write).toHaveBeenCalledOnce();
      f.render({ turnId: 4 });
      expect(f.button()).not.toBe(button);
      expect(f.status()?.textContent).toBe("");
    },
  );

  it("offers the exact read-only selection only on a refused write, without stealing later focus", async () => {
    const f = start();
    const text = "Anyone up for a game of Pool at Lounge · Floor 2?";
    write.mockRejectedValueOnce(new Error("Unavailable"));
    f.button()!.focus();
    f.button()!.click();
    await vi.waitFor(() => expect(f.field()?.value).toBe(text));
    expect(f.field()!.readOnly).toBe(true);
    expect(f.field()!.selectionStart).toBe(0);
    expect(f.field()!.selectionEnd).toBe(text.length);
    expect(document.activeElement).toBe(f.field());
    expect(f.status()?.textContent).toContain("Copy unavailable");
    let deny!: () => void;
    write.mockImplementationOnce(() => new Promise((_, reject) => { deny = reject; }));
    f.button()!.click();
    f.close().focus();
    deny();
    await vi.waitFor(() => expect(f.status()?.textContent).toContain("Copy unavailable"));
    expect(document.activeElement).toBe(f.close());
    expect(f.field()!.closest("label")!.hidden).toBe(false);
  });

  it("fits once after a resize, returns focus when space is short and retires a pending measurement", () => {
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(notify: () => void) { resize = notify; }
      observe() {}
      disconnect() {}
    });
    const f = start();
    const panel = f.dialog;
    const row = f.button()!.closest<HTMLElement>(".game-invitation")!;
    Object.defineProperties(panel, {
      clientWidth: { value: 400 }, clientHeight: { value: 320 },
      scrollHeight: { configurable: true, value: 380 },
    });
    const schedule = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    f.button()!.focus();
    resize();
    resize();
    expect(row.hidden).toBe(false);
    expect(schedule).toHaveBeenCalledOnce();
    schedule.mock.calls[0][0](0);
    expect(row.hidden).toBe(true);
    expect(document.activeElement).toBe(f.close());
    Object.defineProperty(panel, "scrollHeight", { value: 260 });
    resize();
    schedule.mock.calls[1][0](0);
    expect(row.hidden).toBe(false);
    resize();
    f.view.destroy();
    expect(cancel).toHaveBeenCalledWith(1);
    expect(row.isConnected).toBe(false);
  });

  it("includes the visible manual text in the shared game and call dialog's Tab order", async () => {
    const modal = document.body.appendChild(document.createElement("dialog"));
    const f = start("pool", modal);
    const button = f.button()!;
    const field = f.field()!;
    const leave = f.close();
    for (const el of [button, field, leave]) {
      Object.defineProperty(el, "getClientRects", { value: () => [new DOMRect()] });
    }
    const tab = (el: HTMLElement, shiftKey = false) => {
      el.focus();
      return el.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
    };
    expect(tab(leave, true)).toBe(false);
    expect(document.activeElement).toBe(button);
    write.mockRejectedValueOnce(new Error("Unavailable"));
    button.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    expect(tab(button)).toBe(true);
    expect(tab(leave, true)).toBe(false);
    expect(document.activeElement).toBe(field);
    const call = modal.appendChild(document.createElement("button"));
    Object.defineProperty(call, "getClientRects", { value: () => [new DOMRect()] });
    expect(tab(field)).toBe(true);
    expect(tab(leave, true)).toBe(false);
    expect(document.activeElement).toBe(call);
    field.focus();
    f.render({ status: "playing", player2: other, turnId: 3 });
    expect(document.activeElement).toBe(leave);
    expect(f.field()).toBeNull();
  });

  it("retires pending clipboard results on a publication, a new wait, floor loss and teardown", async () => {
    const f = start("tic-tac-toe");
    let finish!: () => void;
    write.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    for (const change of [
      () => f.store.acceptFloor({ ...f.floor }),
      () => f.render({ turnId: 3 }),
      () => f.store.invalidateFloor({ ...f.building }),
    ]) {
      const old = f.button()!;
      old.focus();
      old.click();
      change();
      expect(old.isConnected).toBe(false);
      expect(document.activeElement).toBe(f.close());
      finish();
      await Promise.resolve();
      await Promise.resolve();
      expect(f.status()?.textContent ?? "").toBe("");
      old.click();
    }
    expect(f.button()).toBeNull();
    f.store.acceptFloor(f.floor);
    f.button()!.click();
    f.view.destroy();
    finish();
    await Promise.resolve();
    expect(write).toHaveBeenCalledTimes(4);
    expect(f.button()).toBeNull();
  });

  it("copies just the game for an unknown station and blocks the old row before a solo request", () => {
    const f = start();
    f.render({ id: "other", turnId: 3 });
    const choices = f.dialog.querySelectorAll<HTMLButtonElement>(".pool-choose-btn");
    expect(Array.from(choices, button => button.textContent)).toEqual(["Play vs Bot", "Play with a friend"]);
    expect(choices[0].disabled).toBe(false);
    expect(choices[1].disabled).toBe(true);
    const button = f.button()!;
    button.click();
    expect(write).toHaveBeenCalledWith("Anyone up for a game of Pool?");
    f.join.mockImplementation(() => expect(f.button()).toBeNull());
    f.dialog.querySelector<HTMLButtonElement>(".pool-choose-btn.primary")!.click();
    expect(f.join).toHaveBeenCalledWith("other", "ai", 3);
    button.click();
    expect(write).toHaveBeenCalledOnce();
    f.render({ id: "other", turnId: 3 });
    expect(f.button()).toBeNull();
    f.render({ id: "other", turnId: 4, vsAi: true, player2: { ...other, name: "Pool Bot", sessionId: "AI" }, status: "playing" });
    expect(f.dialog.querySelector(".game-player-badge:not(.self)")?.textContent).toContain("Pool Bot");
    expect(f.dialog.textContent).not.toContain("🤖");
    expect(f.button()).toBeNull();
  });

  it("ignores a delayed Pong invitation from a different court and keeps Leave on the current court", () => {
    const f = start("ping-pong");
    f.render({ id: "west", turnId: 5 });
    const button = f.button();
    f.render();
    expect(f.button()).toBe(button);
    f.close().click();
    expect(f.leave).toHaveBeenCalledWith("west");
  });

  it("rejects a conflicting waiting frame while allowing live Pong frames with the same token", () => {
    const f = start("ping-pong");
    const playing = { status: "playing", player2: other, turnId: 3 } as const;
    f.render(playing);
    f.render({ ...playing, score2: 1 });
    f.render({ turnId: 3 });
    expect(f.button()).toBeNull();
    expect(f.dialog.querySelector(".p2 .game-score")?.textContent).toBe("1");
    f.render({ turnId: 4 });
    expect(f.button()).not.toBeNull();
  });

  it.each(["tic-tac-toe", "connect-four", "window-weave"] as const)(
    "does not restore a stale %s wait if a partner joined during Leave", type => {
      vi.useFakeTimers();
      const f = start(type);
      f.close().click();
      const state: ActiveGame["state"] = type === "window-weave"
        ? { target: [1, 2, 3, 4, 5, 6, 7, 8, 9], panes: [3, 1, 2, 4, 5, 6, 7, 8, 9], turn: "rows" }
        : {
            board: type === "tic-tac-toe" ? Array(9).fill("") : Array.from({ length: 6 }, () => Array(7).fill("")),
            turn: self.sessionId,
          };
      f.render({ status: "playing", player2: other, state, turnId: 3 });
      expect(f.button()).toBeNull();
      vi.advanceTimersByTime(BOARD_RETRY_MS);
      expect(f.button()).toBeNull();
      expect(f.leave).toHaveBeenCalledOnce();
      f.render({ turnId: 4 });
      expect(f.button()).not.toBeNull();
    },
  );

  it.each(["tic-tac-toe", "window-weave"] as const)("keeps a renewed %s wait hidden during Leave", type => {
    vi.useFakeTimers();
    const f = start(type);
    f.close().click();
    f.render({ turnId: 3 });
    expect(f.button()).toBeNull();
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.button()?.textContent).toBe("Copy invitation");
    expect(f.leave).toHaveBeenCalledOnce();
  });

  it.each(["pool", "ping-pong"] as const)("never revives a departed %s seat on a retry timeout", type => {
    vi.useFakeTimers();
    const f = start(type);
    f.close().click();
    f.render({ status: "playing", player2: other, turnId: 3 });
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.button()).toBeNull();
    f.render({ turnId: 4 });
    f.close().click();
    f.view.destroy();
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.button()).toBeNull();
    expect(f.leave).toHaveBeenCalledTimes(2);
  });

  it("reopens Pool's solo choice only after the unconfirmed leave can be retried", () => {
    vi.useFakeTimers();
    const f = start();
    const solo = () => f.dialog.querySelector<HTMLButtonElement>(".pool-choose-btn.primary")!;
    f.close().click();
    solo().click();
    expect(f.join).not.toHaveBeenCalled();
    vi.advanceTimersByTime(BOARD_RETRY_MS);
    expect(f.leave).toHaveBeenCalledOnce();
    expect(f.join).not.toHaveBeenCalled();
    solo().click();
    expect(f.join).toHaveBeenCalledWith(f.waiting.id, "ai", f.waiting.turnId);
    expect(f.button()).toBeNull();
  });

  it.each(["pool", "ping-pong", "tic-tac-toe", "window-weave"] as const)("blocks %s during Leave until retry is available", type => {
    vi.useFakeTimers();
    const f = start(type);
    f.leave.mockImplementation(() => expect(f.button()).toBeNull());
    f.close().click();
    expect(f.leave).toHaveBeenCalledOnce();
    f.render();
    expect(f.button()).toBeNull();
    vi.advanceTimersByTime(BOARD_RETRY_MS - 1);
    expect(f.button()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(f.button()?.textContent).toBe("Copy invitation");
    expect(f.leave).toHaveBeenCalledOnce();
  });
});
