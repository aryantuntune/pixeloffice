// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDefaultBuilding, PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { OfficeInputLocks } from "../input-locks";
import { createHud } from "./hud";
import { Store } from "./state";

const building = buildDefaultBuilding();
const office = building.floors.find(f => f.areas.some(a => a.name === "Engineering"))!;
const desk = office.areas.find(a => a.name === "Engineering")!;
function person(id: string, name: string, department: PlayerSnapshot["department"] = "Engineering"): PlayerSnapshot {
  return { sessionId: id, userId: "private-" + id, name, department, avatarId: "ruby", floorId: office.id,
    dir: "down", x: desk.x + 1, y: desk.y + 1, presence: PresenceState.AVAILABLE, source: "SYSTEM" };
}
const self = person("self", "Riley");
const peer = person("peer", "Riley", "Product");
const bot = { ...person("bot", "Office bot", "HR"), isNpc: true };
const root = document.createElement("div");
const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) => root.querySelector<T>(selector)!;
const control = () => get(".team-find-toggle");
const field = () => get<HTMLInputElement>(".team-find input");
const row = (id: string) => get('[data-session="' + id + '"]');
const locate = (id: string) => get('[data-session="' + id + '"] .roster-locate');
const profile = (id: string) => get('[data-session="' + id + '"] .roster-info-btn');
const shown = () => Array.from(root.querySelectorAll<HTMLElement>(".roster-row:not([hidden])"), el => el.dataset.session);
const total = () => get(".team-find-count").textContent;
const type = (text: string) => {
  field().value = text;
  field().dispatchEvent(new Event("input", { bubbles: true }));
};
const key = (key: string, extra?: KeyboardEventInit) => document.activeElement!.dispatchEvent(
  new KeyboardEvent("keydown", { key, ...extra, bubbles: true, cancelable: true }),
);

function mount(people: PlayerSnapshot[] = [peer, bot]) {
  const store = new Store(self.sessionId);
  store.welcome({ self, players: people, events: [], meeting: null, building });
  store.acceptFloor(office);
  const action = vi.fn(), input = { setInputLocked: vi.fn() };
  const locks = new OfficeInputLocks();
  locks.attach(input);
  let hideBots = true;
  const hud = createHud(root, store, {
    isNpcHidden: () => hideBots,
    onTeamFindFocus: active => locks.set("teamFind", active),
    onLocate: action, onOpenProfile: action, onSetStatus: action, onGameInput: action, onLeaveGame: action,
    onJoinEvent: action, onLeaveEvent: action, onJoinMeeting: action, onLeaveMeeting: action,
  });
  const unsubscribe = store.subscribe(hud.render);
  cleanup = () => { unsubscribe(); hud.destroy(); };
  return { store, hud, action, locks, input, bots(hidden: boolean) { hideBots = hidden; hud.render(); } };
}

let cleanup: () => void;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  root.id = "hud-root";
  document.body.append(root);
});
afterEach(() => {
  cleanup();
  root.className = "";
  root.remove();
  vi.unstubAllGlobals();
});

it.each([30, 100])("filters %i existing rows literally, retaining keyed actions and group order", n => {
  const others = Array.from({ length: n - 3 }, (_, i) => person("session" + i, "Member " + i, "Design"));
  const { action } = mount([peer, person("other", "Zoë [a.*]"), ...others, bot]);
  const original = shown(), first = row("self"), other = profile("other");
  expect(original).toHaveLength(n);
  expect(original[0]).toBe("self");
  expect(control()?.textContent).toBe("Find");
  expect(control().getAttribute("aria-label")).toBe("Find in Team");
  expect(control().getAttribute("aria-expanded")).toBe("false");
  expect(document.getElementById(control().getAttribute("aria-controls")!)?.hidden).toBe(true);
  control().click();
  expect(control().getAttribute("aria-label")).toBe("Close Find in Team");
  expect(document.activeElement).toBe(field());
  expect(field().getAttribute("aria-label")).toBe("Name or department");
  expect(field().type).toBe("search");
  expect(field().autocomplete).toBe("off");
  expect(get(".team-find-count").getAttribute("role")).toBe("status");
  expect(total()).toBe(n + " of " + n);
  for (const query of ["  ZOË ", "[a.*]", ".*"]) {
    type(query);
    expect(shown()).toEqual(["other"]);
    expect(total()).toBe("1 of " + n);
    expect(get(".roster-group:not([hidden]) .roster-group-head").textContent).toBe("Available (1)");
    expect(profile("other")).toBe(other);
    expect(row("self")).toBe(first);
    expect(first.hidden).toBe(true);
  }
  type(" dEsIgN ");
  expect(shown()).toHaveLength(n - 3);
  type("  ");
  expect(shown()).toEqual(original);
  for (const query of ["private-", "session1", "office bot", "HR", "you", "Available", "Hallway"]) {
    type(query);
    expect(shown()).toEqual([]);
    expect(get(".roster-group:not([hidden])")).toBeNull();
    expect(total()).toBe("0 of " + n);
    expect(get(".hud-roster .hud-empty:not([hidden])").textContent).toContain("No matches");
  }
  profile("other").click();
  locate("other").click();
  expect(action).not.toHaveBeenCalled();
  get(".team-find-clear").click();
  expect(document.activeElement).toBe(field());
  expect(shown()).toEqual(original);
  expect(field().value).toBe("");
  type("riley");
  expect(shown()).toEqual(["self", "peer"]);
  control().click();
  expect(shown()).toEqual(original);
  expect(document.activeElement).toBe(control());
  expect(field().value).toBe("");
  expect(profile("other")).toBe(other);
  expect(action).not.toHaveBeenCalled();
});

it("uses displayed context only for duplicate names and unavailable Locate actions", () => {
  const { store, action } = mount([peer, person("twin", "Riley", "Product")]);
  const label = (el: HTMLElement) => el.getAttribute("aria-label");
  const same = profile("peer");
  expect(label(profile("self"))).toBe("Open profile for Riley (you), Engineering");
  expect(label(locate("self"))).toBe("Locate Riley (you), Engineering");
  expect(label(same)).toBe("Open profile for Riley, Product");
  expect(label(locate("peer"))).toBe("Locate Riley, Product · Engineering");
  expect(label(profile("twin"))).toBe(label(same));
  expect(label(locate("twin"))).toBe(label(locate("peer")));
  control().click();
  type("product");
  same.focus();
  store.setPresence("peer", PresenceState.BREAK, "MANUAL");
  expect(profile("peer")).toBe(same);
  expect(document.activeElement).toBe(same);
  expect(shown()).toEqual(["twin", "peer"]);
  store.updateProfile("peer", { ...peer, name: "Robin" });
  expect(label(same)).toBe("Open profile for Robin, Product");
  expect(document.activeElement).toBe(same);
  store.invalidateFloor();
  expect(locate("peer").disabled).toBe(true);
  expect(label(locate("peer"))).toBe("Locate unavailable for Robin, Product");
  expect(document.activeElement).toBe(same);
  store.acceptFloor(office);
  store.updateProfile("peer", { ...peer, name: "Robin", department: "Design" });
  expect(row("peer").hidden).toBe(true);
  expect(label(same)).toBe("Open profile for Robin, Design");
  expect(document.activeElement).toBe(field());
  expect(shown()).toEqual(["twin"]);
  store.updateProfile("peer", peer);
  expect(shown()).toEqual(["twin", "peer"]);
  expect(profile("peer")).toBe(same);
  expect(label(same)).toBe("Open profile for Riley, Product");
  expect(total()).toBe("2 of 3");
  expect(field().value).toBe("product");
  expect(document.activeElement).toBe(field());
  expect(action).not.toHaveBeenCalled();
});

it("tracks joins, departures, effective bot visibility and empty versus unmatched rosters", () => {
  const { store, bots, action } = mount();
  control().click();
  type("hr");
  expect(total()).toBe("0 of 2");
  bots(false);
  expect(shown()).toEqual(["bot"]);
  expect(total()).toBe("1 of 3");
  const old = locate("bot");
  old.focus();
  bots(true);
  expect(document.activeElement).toBe(field());
  expect(old.isConnected).toBe(false);
  old.click();
  store.upsertPlayer(person("member", "Sam", "HR"));
  expect(total()).toBe("1 of 3");
  profile("member").focus();
  store.removePlayer("member");
  expect(document.activeElement).toBe(field());
  const outside = get(".hud-status-pill");
  outside.focus();
  store.removePlayer("peer");
  store.removePlayer("self");
  expect(total()).toBe("0 of 0");
  expect(get(".hud-roster .hud-empty:not([hidden])").textContent).toBe("No one here yet.");
  expect(document.activeElement).toBe(outside);
  expect(action).not.toHaveBeenCalled();
});

it("keeps search and keyed row controls untouched by unrelated movement and ticks", () => {
  const { store, hud } = mount();
  control().click();
  type("riley");
  const changes = new MutationObserver(() => {});
  changes.observe(get(".hud-roster"), { attributes: true, subtree: true, childList: true, characterData: true });
  for (let i = 0; i < 8; i++) {
    store.movePlayer("peer", desk.x + 1 + i % 2, peer.y, "right", true);
    hud.render();
  }
  expect(changes.takeRecords()).toEqual([]);
  changes.disconnect();
  expect(document.activeElement).toBe(field());
  expect(field().value).toBe("riley");
});

it("keeps IME, editing and held keys scoped and releases only its independent input lock", () => {
  const { input, locks, action } = mount();
  const world = vi.fn();
  window.addEventListener("keydown", world);
  try {
    control().click();
    type("Ri");
    expect(locks.locked).toBe(true);
    for (const k of ["e", "w", "a", "s", "d", "1", "4", " ", "ArrowLeft", "Backspace", "Tab"]) {
      expect(key(k, { repeat: true })).toBe(true);
    }
    for (const k of ["Enter", "Escape"]) {
      expect(key(k, { isComposing: true })).toBe(true);
      expect(key(k, { keyCode: 229 })).toBe(true);
    }
    field().dispatchEvent(new Event("compositionstart"));
    key("Escape");
    expect(document.activeElement).toBe(field());
    field().dispatchEvent(new Event("compositionend"));
    expect(key("Enter")).toBe(false);
    expect(key("Enter", { repeat: true })).toBe(false);
    expect(field().value).toBe("Ri");
    locks.set("profile", true);
    expect(key("Escape")).toBe(false);
    expect(document.activeElement).toBe(control());
    expect(field().value).toBe("");
    expect(key("Escape", { repeat: true })).toBe(false);
    expect(get(".hud-sidebar").hidden).toBe(false);
    expect(locks.locked).toBe(true);
    locks.set("profile", false);
    expect(input.setInputLocked.mock.calls).toEqual([[false], [true], [false]]);
    expect(world).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", world);
  }
});

it.each(["body", "panel", "hud", "compact", "floor", "welcome", "destroy"])(
  "clears a retired %s owner without reviving the search or acting on a peer", async kind => {
    const { store, locks, hud, action } = mount();
    control().click();
    const previous = field();
    type("product");
    expect(shown()).toEqual(["peer"]);
    get(".hud-sidebar").classList.add("collapsed");
    await Promise.resolve();
    expect(field().value).toBe("product"); // a desktop CSS class does not retire the list
    get(".hud-sidebar").classList.remove("collapsed");
    if (kind === "body") get(".hud-roster-toggle").click();
    if (kind === "panel") get(".hud-sidebar-toggle").click();
    if (kind === "hud") root.classList.add("hud-hidden");
    if (kind === "compact") { root.classList.add("compact-office"); hud.fitMenus(); }
    if (kind === "floor") store.changeFloor({ selfFloorId: office.id, x: self.x, y: self.y, dir: "left", players: [], events: [] });
    if (kind === "welcome") store.welcome({ self, players: [peer], events: [], meeting: null, building });
    if (kind === "destroy") cleanup();
    await Promise.resolve();
    expect(previous.value).toBe("");
    expect(document.activeElement).not.toBe(previous);
    expect(locks.locked).toBe(false);
    if (kind !== "destroy") {
      expect(control().getAttribute("aria-expanded")).toBe("false");
      if (kind === "body") get(".hud-roster-toggle").click();
      if (get(".hud-sidebar").hidden) get(".hud-sidebar-toggle").click();
      root.classList.remove("hud-hidden");
      expect(shown()).toEqual(kind === "floor" ? ["self"] : ["self", "peer"]);
    }
    expect(action).not.toHaveBeenCalled();
  },
);

it("keeps compact drawer and search lifetimes independent of a tab to another input", () => {
  root.classList.add("compact-office");
  const { locks } = mount();
  get(".hud-sidebar-toggle").click();
  control().click();
  type("prod");
  locks.set("compactHud", true);
  profile("peer").focus();
  expect(field().value).toBe("prod");
  const outside = document.createElement("input");
  root.append(outside);
  outside.focus();
  expect(document.activeElement).toBe(outside);
  expect(get(".hud-sidebar").hidden).toBe(true);
  expect(field().value).toBe("");
  locks.set("compactHud", false);
  expect(locks.locked).toBe(false);
  outside.remove();
});
