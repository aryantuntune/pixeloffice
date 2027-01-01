// @vitest-environment jsdom
import { computeAccessibleName } from "dom-accessibility-api";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDefaultBuilding, PresenceState, type ActiveGame, type PlayerSnapshot } from "@pixeloffice/shared";
import { createHud } from "./hud";
import { OfficeInputLocks } from "../input-locks";
import { PUZZLES } from "../pocket-puzzles";
import type { CallSnapshot } from "../rtc/call-session";
import { Store } from "./state";

const building = buildDefaultBuilding();
const floor = building.floors.find(f => f.areas.some(a => a.type === "LOUNGE"))!;
const lounge = floor.areas.find(a => a.type === "LOUNGE")!;
const self: PlayerSnapshot = {
  sessionId: "self", userId: "guest", name: "Riley", avatarId: "ruby", department: "Engineering",
  dir: "down", x: lounge.x + 1, y: lounge.y + 1, floorId: floor.id,
  presence: PresenceState.AVAILABLE, source: "SYSTEM",
};
const root = document.createElement("div");
const button = (name: string) => Array.from(root.querySelectorAll("button")).find(b => computeAccessibleName(b) === name)!;
const trigger = () => root.querySelector<HTMLButtonElement>(".hud-interact-prompt button")!;
const dialog = () => root.querySelector<HTMLDialogElement>("dialog.puzzle-book[open]");
const cells = () => Array.from(root.querySelectorAll<HTMLButtonElement>(".puzzle-cell"));
const changed = vi.fn(), action = vi.fn();
let store: Store, hud: ReturnType<typeof createHud>, locks: OfficeInputLocks;
let choices: boolean, call: CallSnapshot;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  choices = false;
  call = { current: null, waiting: false, available: true };
  locks = new OfficeInputLocks();
  locks.attach({ setInputLocked: changed });
  document.body.append(root);
  store = new Store(self.sessionId);
  store.welcome({ self, building, meeting: null, players: [], events: [] });
  store.acceptFloor(floor);
  hud = createHud(root, store, {
    onSetStatus: action, onJoinMeeting: action, onLeaveMeeting: action,
    onJoinEvent: action, onLeaveEvent: action, onGameInput: action, onLeaveGame: action, onJoinGame: action,
    onGameOpenChange: open => locks.set("game", open),
    onPuzzleOpenChange: open => locks.set("puzzle", open),
    callSnapshot: () => call, hasCallChoices: () => choices,
  });
  store.subscribe(hud.render);
});

afterEach(() => {
  locks.detach();
  hud.destroy();
  root.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function show() {
  expect(trigger()).not.toBeNull();
  trigger().click();
  await vi.waitFor(() => expect(dialog()).not.toBeNull());
  expect(locks.locked).toBe(true);
}

it("uses accepted geometry, even with a renamed Lounge, and retires the previous action", async () => {
  expect(computeAccessibleName(trigger())).toBe("Puzzle book · Solo, local");
  const old = trigger();
  store.invalidateFloor();
  expect(trigger()).toBeNull();
  old.click();
  store.acceptFloor({ ...floor, areas: [{ ...lounge, name: "Lounge", type: "COFFEE" }] });
  expect(trigger()).toBeNull();
  store.acceptFloor({ ...floor, areas: [] });
  expect(trigger()).toBeNull();
  store.acceptFloor({ ...floor, areas: [{ ...lounge, name: "Upstairs" }] });
  expect(dialog()).toBeNull();
  await show();
  store.invalidateFloor();
  expect(dialog()).toBeNull();
  expect(locks.locked).toBe(false);
  store.acceptFloor(floor);
  expect(dialog()).toBeNull();
  expect(action).not.toHaveBeenCalled();
});

it("keeps a focused page on roster refresh, closes on departure and never auto-opens", async () => {
  await show();
  cells()[2].focus();
  cells()[2].click();
  store.upsertPlayer({ ...self, name: "Sam", sessionId: "other" });
  expect(document.activeElement).toBe(cells()[2]);
  button("Close puzzle book").click();
  expect(document.activeElement).toBe(trigger());
  await show();
  expect(cells()[2].dataset.state).toBe("filled");
  store.teleportPlayer(self.sessionId, 0, 0);
  expect(dialog()).toBeNull();
  expect(trigger()).toBeNull();
  expect(locks.locked).toBe(false);
  store.teleportPlayer(self.sessionId, self.x, self.y);
  expect(dialog()).toBeNull();
  await show();
  expect(cells()[2].dataset.state).toBe("unknown");
  hud.destroy();
  expect(locks.locked).toBe(false);
  expect(action).not.toHaveBeenCalled();
});

it("yields to station prompts, invitations and call choices before any active call", async () => {
  await show();
  store.setInteractPrompt("Press E to play", "lounge:pool");
  expect(trigger()).toBeNull();
  expect(dialog()).toBeNull();
  expect(root.querySelector(".hud-interact-prompt")?.textContent).toBe("Press E to play");
  store.setInteractPrompt(null);
  await show();
  choices = true;
  hud.refreshRoomCall();
  expect(dialog()).toBeNull();
  expect(trigger()).toBeNull();
  choices = false;
  call = { ...call, waiting: true };
  hud.refreshRoomCall();
  expect(trigger()).toBeNull();
  call = { ...call, waiting: false, current: { callId: "c", kind: "audio", membership: "m", participants: [], pending: [] } };
  hud.refreshRoomCall();
  expect(trigger()).toBeNull();
  call = { ...call, current: null };
  hud.refreshRoomCall();
  expect(dialog()).toBeNull();
  await show();
  store.setMeeting({ id: "m", title: "Review", startTime: 1, endTime: 2, participantIds: [], roomName: "Lounge" });
  expect(dialog()).toBeNull();
  expect(trigger()).toBeNull();
  expect(locks.locked).toBe(false);
  expect(action).not.toHaveBeenCalled();
});

it("hands the input lock to a real game without a gap", async () => {
  const game: ActiveGame = {
    id: "lounge:tic-tac-toe", type: "tic-tac-toe", player1: self, player2: null,
    score1: 0, score2: 0, state: null, winnerSessionId: null, status: "waiting",
  };
  await show();
  store.setGame(game);
  expect(dialog()).toBeNull();
  expect(trigger()).toBeNull();
  expect(root.querySelector<HTMLElement>(".hud-interact-prompt")!.style.display).toBe("none");
  expect(changed.mock.calls).toEqual([[false], [true]]);
  store.setGame({ ...game, player1: null, status: "idle" });
  expect(changed.mock.calls).toEqual([[false], [true], [false]]);
  expect(dialog()).toBeNull();
  expect(trigger()).not.toBeNull();
  expect(action).not.toHaveBeenCalled();
});

it("closes Window Weave and releases the office when a leaving player receives the final table", () => {
  const other = { sessionId: "partner", name: "Alex", avatarId: "sapphire" } as const;
  const game: ActiveGame = {
    id: "workshop:window-weave", type: "window-weave", player1: self, player2: other,
    score1: 0, score2: 0, winnerSessionId: null, status: "playing", turnId: 4,
    state: { target: [1, 2, 3, 4, 5, 6, 7, 8, 9], panes: [3, 1, 2, 4, 5, 6, 7, 8, 9], turn: "rows" },
  };
  store.setInteractPrompt("Press [E] to play Window Weave", game.id);
  store.setGame(game);
  const leave = button("Leave game");
  leave.click();
  expect(action.mock.calls).toEqual([[game.id]]);
  expect(leave.getAttribute("aria-disabled")).toBe("true");
  expect(locks.locked).toBe(true);
  store.setGame({ ...game, id: "elsewhere", status: "idle", player1: null, player2: null, state: null });
  expect(leave.isConnected).toBe(true);
  store.setGame({ ...game, turnId: 5, status: "waiting", player1: other, player2: null, state: null });
  expect(root.querySelector(".game-dialog[data-weave]")).toBeNull();
  expect(locks.locked).toBe(false);
  expect(root.querySelector(".hud-interact-prompt")?.textContent).toBe("Press [E] to play Window Weave");
  leave.click();
  expect(action.mock.calls).toEqual([[game.id]]);
});

it("does not reopen a deferred invitation after focus left and returned", async () => {
  const invitation = trigger();
  invitation.click();
  root.querySelector<HTMLButtonElement>(".hud-status-pill")!.focus();
  invitation.focus();
  await vi.waitFor(() => expect(invitation.hasAttribute("aria-disabled")).toBe(false));
  expect(dialog()).toBeNull();
  expect(locks.locked).toBe(false);
  await show();
  expect(action).not.toHaveBeenCalled();
});

it("keeps a reopened book locked when a previous native close arrives late", async () => {
  await show();
  const old = dialog()!;
  button("Close puzzle book").click();
  await show();
  old.dispatchEvent(new Event("close"));
  expect(locks.locked).toBe(true);
  expect(document.activeElement).toBe(cells()[0]);
  store.setRoomCall({
    roomName: "Studio", floorId: floor.id, occupants: [{ sessionId: "sam", name: "Sam" }], callId: "call", joined: false,
  });
  expect(dialog()).toBeNull();
  expect(trigger()).toBeNull();
  expect(locks.locked).toBe(false);
  expect(action).not.toHaveBeenCalled();
});

it("moves focus to the status control if the focused invitation retires", () => {
  trigger().focus();
  store.invalidateFloor();
  expect(document.activeElement).toBe(root.querySelector(".hud-status-pill"));
  expect(action).not.toHaveBeenCalled();
});

it("keeps clue labels, roving focus, page history and completion local", async () => {
  await show();
  expect(cells()).toHaveLength(25);
  expect(cells().filter(c => c.tabIndex === 0)).toHaveLength(1);
  expect(computeAccessibleName(cells()[0])).toMatch(/Row 1.*3.*column 1.*1.*unknown/i);
  const key = (value: string) => document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
  cells()[0].focus();
  key("ArrowLeft");
  expect(document.activeElement).toBe(cells()[0]);
  key("ArrowDown");
  key("ArrowRight");
  expect(document.activeElement).toBe(cells()[6]);
  button("Mark empty").click();
  cells()[6].click();
  expect(computeAccessibleName(cells()[6])).toMatch(/empty/i);
  button("Reset").click();
  expect(cells()[6].dataset.state).toBe("unknown");
  button("Undo").click();
  expect(cells()[6].dataset.state).toBe("empty");
  button("Erase").click();
  cells()[6].click();
  button("Fill").click();
  PUZZLES[0].pattern.forEach((fill, i) => { if (fill) cells()[i].click(); });
  expect(dialog()!.querySelector('[role="status"]')?.textContent).toMatch(/Desk lamp solved/);
  button("Next puzzle").click();
  const select = dialog()!.querySelector("select")!;
  expect(select.options).toHaveLength(6);
  expect(select.selectedIndex).toBe(1);
  expect(cells().every(c => c.dataset.state === "unknown")).toBe(true);
  select.selectedIndex = 0;
  select.dispatchEvent(new Event("change"));
  expect(cells()[1].dataset.state).toBe("filled");
  dialog()!.dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(dialog()).toBeNull();
  expect(locks.locked).toBe(false);
  expect(action).not.toHaveBeenCalled();
});
