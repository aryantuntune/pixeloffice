// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { C2S, PresenceState, S2C, type PlayerSnapshot, type WelcomePayload } from "@pixeloffice/shared";
import type { CreateGameOptions } from "./game";
import { currentEntryReturn } from "./auth/route-return";

// Run the real office composition across several welcomes without opening a
// socket, touching a provider or requiring a GPU in the test environment.
let signIn: () => void;
let current: Room;
const send = vi.fn();
class Room {
  sessionId = "";
  connectionState = "online";
  state!: (state: string) => void;
  welcome!: (payload: WelcomePayload) => void;
  constructor() { current = this; }
  onState(fn: Room["state"]) { this.state = fn; }
  on(type: string, fn: Room["welcome"]) { if (type === S2C.WELCOME) this.welcome = fn; }
  send = send;
  onLeave() {}
  onError() {}
  close() {}
  async connect() {}
}
vi.mock("./net/connection", () => ({ Connection: Room, serverHttpBase: () => "https://office.invalid" }));
vi.mock("./ui/login", () => ({
  createLogin({ onSubmit }: { onSubmit(opts: object): void }) {
    signIn = () => onSubmit({});
    return { hide() {}, recover() {}, setJoinDelay() {} };
  },
}));
function scene(options: CreateGameOptions) {
  return {
    walk: { press: vi.fn(), release: vi.fn(), cancel: vi.fn(), activate: vi.fn() },
    pathOccupied: options.onPathOccupied!,
    setNpcVisibility: vi.fn(), panToPlayer: vi.fn(), destroy: vi.fn(), addPlayer: vi.fn(),
    setInputLocked: vi.fn(), setReducedMotion: vi.fn(), setOfficeShortcuts: vi.fn(), setZoom: vi.fn(),
    setLabelObstacles: vi.fn(), refreshViewport: vi.fn(), setFloorPending: vi.fn(),
  };
}
let game: ReturnType<typeof scene>;
const beforeReady = vi.fn<(initial: boolean | undefined) => void>();
vi.mock("./game", () => ({
  async createOfficeGame(opts: CreateGameOptions) {
    game = scene(opts);
    beforeReady(opts.initialOfficeShortcuts?.());
    return game;
  },
}));

const key = "pixeloffice.settings.hideNpcs";
const player = (id: string, x: number): PlayerSnapshot => ({
  sessionId: id, userId: id, name: id, x, y: 12, dir: "down", department: "Design", avatarId: "ruby",
  source: "SYSTEM", presence: PresenceState.AVAILABLE,
});
const bot = { ...player("Bot", 10), isNpc: true };
const human = player("Human", 18);
const row = (id: string) => document.querySelector<HTMLElement>(`[data-session="${id}"]`);
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
const follow = () => document.querySelector<HTMLElement>(".follow-chip")!;
const card = () => document.querySelector<HTMLElement>(".profile-card")!;

async function welcome(id: string, manage: boolean) {
  current.sessionId = id;
  current.welcome({
    self: player(id, 6), players: [bot, human], events: [], meeting: null, canManageOffice: manage,
    integrations: { attendance: false, googleCalendar: false, hrSignIn: false },
  });
  await vi.waitFor(() => expect(row(id)).not.toBeNull());
}

afterEach(() => {
  current?.state("offline");
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("keeps one live bot choice across the game, Team, map, profile, admin and replacement sessions", async () => {
  document.body.innerHTML = '<div id="game-root"></div><div id="hud-root"></div><div id="login-root"></div>';
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("CSS", { escape: (id: string) => id });
  vi.stubGlobal("Notification", undefined);
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("innerHeight", 900);
  const fetch = vi.fn(async () => Response.json({ users: [bot, human] }));
  vi.stubGlobal("fetch", fetch);
  const dots: number[][] = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function(this: HTMLCanvasElement) {
    const paint = { canvas: this, drawImage: () => { dots.length = 0; }, arc: (x: number, y: number) => dots.push([x, y]) };
    return new Proxy(paint, { get: (o, k) => Reflect.get(o, k) ?? (() => {}) }) as unknown as CanvasRenderingContext2D;
  });
  localStorage.setItem("pixeloffice.onboarding.seen", "1");
  localStorage.setItem(key, "0");
  const read = vi.spyOn(Storage.prototype, "getItem");
  const save = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function(this: Storage, name, value) {
    if (name === key) throw new DOMException("Full", "QuotaExceededError");
    save.call(this, name, value);
  });
  const { bootSignIn } = await import("./office-entry");
  const unavailable = vi.fn();
  bootSignIn(currentEntryReturn("app"), unavailable);
  expect(current).toBeUndefined();
  signIn();
  await vi.dynamicImportSettled();
  expect(unavailable).not.toHaveBeenCalled();
  expect(current).toBeDefined();
  // Exercise the boundary between Phaser reading the setting and the handle becoming available.
  beforeReady.mockImplementationOnce(() => button(".settings-shortcuts input").click());
  await welcome("First", true);
  expect(beforeReady).toHaveBeenCalledWith(true);
  expect(game.setOfficeShortcuts).toHaveBeenLastCalledWith(false);
  expect(button(".emote-btn").hasAttribute("aria-keyshortcuts")).toBe(false);
  const input = Array.from(document.querySelectorAll<HTMLInputElement>(".settings-toggle input"))
    .find(el => el.closest("label")!.textContent === "Hide office bots")!;
  async function check(hidden: boolean) {
    expect(input.checked).toBe(hidden);
    expect(game.setNpcVisibility).toHaveBeenLastCalledWith(!hidden);
    expect(row("Bot") === null).toBe(hidden);
    expect(row("Human")).not.toBeNull();
    // The map coalesces store changes into the next visible frame.
    await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
    expect(dots).toHaveLength(hidden ? 2 : 3);
  }
  function choose(hidden: boolean) {
    input.checked = hidden;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return check(hidden);
  }
  await check(false);
  const firstGame = game;
  const firstPad = button(".walk-right");
  const canvas = document.querySelector<HTMLCanvasElement>(".minimap canvas")!;
  const firstHandler = canvas.onclick;
  const [x, y] = dots[0];
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, parseFloat(canvas.style.width), parseFloat(canvas.style.height));
  const point = new MouseEvent("click", { clientX: Math.round(x), clientY: Math.round(y) });
  canvas.dispatchEvent(point);
  expect(firstGame.panToPlayer).toHaveBeenCalledWith("Bot");
  expect(follow().textContent).toContain("Bot");
  const info = button('[data-session="Bot"] .roster-info-btn');
  info.click();
  expect(card().hidden).toBe(false);
  await choose(true);
  expect(card().hidden && follow().hidden).toBe(true);
  info.click();
  canvas.dispatchEvent(point);
  expect(card().hidden).toBe(true);
  expect(firstGame.panToPlayer).toHaveBeenCalledTimes(1);
  await choose(false);
  button('[data-session="Human"] .roster-locate').click();
  button('[data-session="Human"] .roster-info-btn').click();
  await choose(true);
  expect(follow().textContent).toContain("Human");
  expect(card().hidden).toBe(false);

  const dialog = document.querySelector<HTMLDialogElement>(".admin-modal")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  button(".admin-trigger").click();
  Array.from(dialog.querySelectorAll<HTMLButtonElement>(".admin-tab")).find(tab => tab.textContent === "Users")!.click();
  const names = () => Array.from(dialog.querySelectorAll("tbody tr td:first-child")).map(td => td.lastChild?.textContent);
  await vi.waitFor(() => expect(names()).toEqual(["Human"]));
  await choose(false);
  expect(names()).toEqual(["Bot", "Human"]);
  await choose(true);
  expect(names()).toEqual(["Human"]);
  expect(fetch).toHaveBeenCalledOnce();
  // An in-flight refresh retires the previous list. Apply the latest choice
  // when its replacement arrives without firing any new requests.
  let finish!: (response: Response) => void;
  fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  button(".admin-users .admin-refresh").click();
  await choose(false);
  expect(names()).toEqual([]);
  finish(Response.json({ users: [human, bot] }));
  await vi.waitFor(() => expect(names()).toEqual(["Human", "Bot"]));
  await choose(true);
  expect(names()).toEqual(["Human"]);
  expect(fetch).toHaveBeenCalledTimes(2);
  const calls = firstGame.setNpcVisibility.mock.calls.length;
  const path = document.querySelector<HTMLElement>(".path-feedback[role=status]")!;
  expect(path.textContent).toBe("");
  const focus = document.activeElement;
  firstGame.pathOccupied(true);
  expect(path.textContent).toBe("Path occupied.");
  expect(document.activeElement).toBe(focus);
  current.state("reconnecting");
  expect(path.textContent).toBe("");
  await welcome("Rejoined", false);
  expect(beforeReady).toHaveBeenLastCalledWith(false);
  expect(game.setOfficeShortcuts).toHaveBeenLastCalledWith(false);
  await check(true);
  expect(firstPad.isConnected).toBe(false);
  expect(firstGame.walk.cancel).toHaveBeenCalled();
  expect(document.querySelectorAll(".walk-pad")).toHaveLength(1);
  firstPad.click();
  expect(firstGame.walk.activate).not.toHaveBeenCalled();
  expect(game.walk.activate).not.toHaveBeenCalled();
  firstGame.pathOccupied(true);
  expect(path.textContent).toBe("");
  game.pathOccupied(true);
  firstGame.pathOccupied(false);
  expect(path.textContent).toBe("Path occupied.");
  game.pathOccupied(false);
  expect(path.textContent).toBe("");
  expect(firstGame.destroy).toHaveBeenCalledOnce();
  expect(dialog.isConnected).toBe(false);
  expect(button(".admin-trigger").textContent).toBe("Meetings");
  current.state("offline");
  signIn();
  await welcome("Replacement", false);
  await check(true);
  await choose(false);
  // Simulate a retained callback after the renderer removed its listener.
  canvas.onclick = firstHandler;
  canvas.dispatchEvent(point);
  info.click();
  expect(game.panToPlayer).not.toHaveBeenCalled();
  expect(follow().hidden && card().hidden).toBe(true);
  expect(firstGame.setNpcVisibility).toHaveBeenCalledTimes(calls);
  expect(read.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
  expect(send.mock.calls.some(([type]) => type === C2S.MOVE || type === C2S.SET_STATUS)).toBe(false);
}, 15_000);
