import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, PresenceState, type ActiveGame, type PlayerSnapshot } from "@pixeloffice/shared";
import { Store } from "./state";

const self: PlayerSnapshot = {
  sessionId: "one", userId: "local", name: "Local", department: "Design", avatarId: "ruby",
  dir: "up", x: 3, y: 4, presence: PresenceState.AVAILABLE, source: "SYSTEM",
};

it("replaces private memberships atomically and ignores another session or a withdrawn offer", () => {
  const store = new Store(self.sessionId);
  const joined = { id: "tea", title: "Tea" };
  const offer = { ...joined, type: "TEA_BREAK" as const, startTime: 1, endTime: 9, areaName: "Coffee Area",
    participantIds: [self.sessionId, "other"] };
  const welcome = { self, players: [], events: [], meeting: null };
  const away = { ...self, selfFloorId: "away", players: [], events: [], joinedEvents: [joined] };
  store.welcome({ ...welcome, joinedEvents: [joined] });
  const privateCard = { ...joined, leaveOnly: true };
  expect([...store.get().events.values()]).toEqual([privateCard]);
  store.removeEvent(offer.id);
  store.setJoinedEvents({ sessionId: "retired", joinedEvents: [] });
  expect([...store.get().events.values()]).toEqual([privateCard]);
  const counts: number[] = [];
  store.subscribe(state => counts.push(state.events.size));
  store.changeFloor({ ...away, selfFloorId: "home", events: [offer] });
  expect([...store.get().events.values()]).toEqual([offer]);
  store.changeFloor(away, { id: "office", name: "Office", floors: [] });
  expect([...store.get().events.values()]).toEqual([privateCard]);
  store.setJoinedEvents({ sessionId: self.sessionId, joinedEvents: [] });
  expect(counts).toEqual([1, 1, 0]);
  store.changeFloor(away);
  store.welcome(welcome); // Legacy baseline cannot inherit a previous membership.
  expect(store.get().events.size).toBe(0);
});

it("does not wake HUD subscribers for unchanged position/facing wire poses", () => {
  const store = new Store(self.sessionId);
  store.upsertPlayer(self);
  const updates: string[] = [];
  store.subscribe(() => updates.push(store.self()!.dir));
  store.movePlayer(self.sessionId, self.x, self.y, "up", false);
  store.movePlayer(self.sessionId, self.x, self.y, "up", true);
  expect(updates).toEqual([]);
  store.movePlayer(self.sessionId, self.x, self.y, "right", false);
  expect(updates).toEqual(["right"]);
  store.movePlayer(self.sessionId, self.x + 1, self.y, "right", true);
  store.movePlayer(self.sessionId, self.x + 1, self.y, "right", false);
  expect(updates).toEqual(["right", "right"]);
});

it("drops a vacated table and ignores game snapshots for unrelated seats", () => {
  const store = new Store(self.sessionId);
  const game = {
    id: "lounge:pool", type: "pool" as const, status: "waiting" as const, score1: 0, score2: 0,
    player1: self, player2: null, winnerSessionId: null, state: null,
  };
  const frames: (ActiveGame | null)[] = [];
  store.subscribeGame(frame => frames.push(frame));
  store.setGame(game);
  store.setGame({ ...game, id: "another", player1: { ...self, sessionId: "other" } });
  expect(frames).toEqual([null, game]);
  store.setGame({ ...game, status: "idle", player1: null });
  expect(frames).toEqual([null, game, null]);
});

describe("private meeting display", () => {
  const meeting = { id: "occurrence", title: "First", roomName: "A", roomFloorId: "north",
    startTime: 1, endTime: 10, participantIds: [self.userId], meetLink: "http://localhost:8800/one" };
  const update = { meetingId: meeting.id, meetingDisplayId: "view", revision: 3,
    title: "Updated", startTime: 2, endTime: 20 };

  it("applies only current display fields, drops stale edits and respects withdrawal and replacement", () => {
    const store = new Store(self.sessionId);
    store.welcome({ self, players: [], events: [], meeting, meetingDisplayId: "view" });
    store.setMeetingSeat(meeting.id, true);
    const emissions: string[] = [];
    store.subscribe(state => emissions.push(state.myMeeting?.title ?? "none"));
    for (const bad of [
      { meetingDisplayId: "other" }, { meetingId: "different" }, { revision: 0 },
      { startTime: 1e30 }, { endTime: NaN }, { endTime: 1 },
    ]) store.refreshMeeting({ ...update, ...bad });
    expect(store.get().myMeeting).toBe(meeting);
    const extra = { ...update, id: "other", roomName: "Other", roomFloorId: "west", participantIds: [] };
    store.refreshMeeting(extra);
    store.refreshMeeting(update);
    store.refreshMeeting({ ...update, revision: 2, title: "Stale", meetLink: meeting.meetLink });
    expect(emissions).toEqual(["Updated"]);
    expect(store.get().myMeeting).toEqual({ id: meeting.id, roomName: "A", roomFloorId: "north",
      title: "Updated", startTime: 2, endTime: 20, participantIds: meeting.participantIds });
    expect(store.get().myMeeting).not.toHaveProperty("meetLink");
    expect(store.get().joinedMeetingId).toBe(meeting.id);
    store.clearMeeting(meeting.id, true);
    store.refreshMeeting({ ...update, revision: 4 });
    expect(store.get().myMeeting).toBeNull();
    expect(store.get().joinedMeetingId).toBe(meeting.id);
    store.setMeeting(meeting, "recovered");
    store.refreshMeeting({ ...update, revision: 5 });
    expect(store.get().myMeeting).toBe(meeting);
    store.refreshMeeting({ ...update, meetingDisplayId: "recovered", revision: 1 });
    expect(store.get().myMeeting?.title).toBe("Updated");
    store.welcome({ self, players: [], events: [], meeting }); // old server
    store.refreshMeeting(update);
    expect(store.get().myMeeting).toBe(meeting);
    expect(store.get().joinedMeeting).toBe(false);
  });

  it.each(["", "invalid", "tel:123"])("retires a link when the new destination isn't a web page (%s)", meetLink => {
    const store = new Store(self.sessionId);
    store.setMeeting({ ...meeting, meetLink });
    expect(store.get().myMeeting).not.toHaveProperty("meetLink");
    store.setMeeting(meeting, "view");
    expect(store.get().myMeeting?.meetLink).toBe(meeting.meetLink);
    store.refreshMeeting({ ...update, meetLink });
    expect(store.get().myMeeting).not.toHaveProperty("meetLink");
  });
});

describe("meeting seat confirmation", () => {
  it("reconciles a withdrawn offer with the held seat, a confirmed end or a replacement", () => {
    const store = new Store(self.sessionId);
    const meeting = { id: "a", title: "Sync", roomName: "Atlas", startTime: 1, endTime: 2, participantIds: [] };
    store.setMeeting(meeting);
    store.clearMeeting("a", true);
    store.setMeetingSeat("a", true); // late reply cannot revive a withdrawn invitation
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeeting(meeting);
    store.setMeetingSeat("a", true);
    store.clearMeeting("a", true);
    store.clearMeeting("other");
    store.setMeetingSeat("other", false);
    expect(store.get().joinedMeeting).toBe(true);
    expect(store.get().myMeeting).toBeNull();
    store.setMeeting({ ...meeting, roomName: "New room" });
    expect(store.get().joinedMeeting).toBe(true);
    store.clearMeeting("a", true);
    store.clearMeeting("a");
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeeting(meeting);
    store.setMeetingSeat("a", true);
    store.clearMeeting("a", true);
    store.setMeeting({ ...meeting, id: "b" });
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeetingSeat("b", true);
    store.clearMeeting("b", true);
    store.welcome({ self, players: [], events: [], meeting });
    expect(store.get().joinedMeeting).toBe(false);
  });

  it("preserves a confirmed seat through same-ID edits, including conversion to calendar only", () => {
    const store = new Store(self.sessionId);
    const meeting = {
      id: "a", title: "Sync", roomName: "Atlas", roomFloorId: "east", startTime: 1, endTime: 2, participantIds: [],
    };
    store.setMeeting(meeting);
    store.setMeetingSeat("a", true);
    store.setMeeting({ ...meeting, roomFloorId: "west" });
    expect(store.get().joinedMeeting).toBe(true);
    expect(store.get().myMeeting?.roomFloorId).toBe("west");
    store.setMeeting({ ...meeting, roomName: "", roomFloorId: undefined });
    expect(store.get().joinedMeeting).toBe(true);
    store.setMeetingSeat("a", false);
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeetingSeat("a", true);
    store.setMeeting({ ...meeting, id: "b" });
    expect(store.get().joinedMeeting).toBe(false);
  });

  it("applies only the current meeting's confirmation and ignores stale replies", () => {
    const store = new Store(self.sessionId);
    const meeting = {
      id: "a", title: "Sync", roomName: "Studio", startTime: 1, endTime: 2, participantIds: [],
    };
    store.setMeeting(meeting);
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeetingSeat("a", true);
    expect(store.get().joinedMeeting).toBe(true);
    store.setMeetingSeat("a", false);
    expect(store.get().joinedMeeting).toBe(false);
    store.setMeeting({ ...meeting, id: "b" });
    store.setMeetingSeat("a", true);
    expect(store.get().joinedMeeting).toBe(false);
    store.clearMeeting("b");
    store.setMeetingSeat("b", true);
    expect(store.get().joinedMeeting).toBe(false);
  });
});

describe("live map refresh", () => {
  it("rebuilds from the latest roster without duplicating the local player", () => {
    const store = new Store(self.sessionId);
    store.upsertPlayer(self);
    store.upsertPlayer({ ...self, sessionId: "two" });
    store.teleportPlayer("two", 8, 4);
    expect(store.otherPlayers()).toEqual([{ ...self, sessionId: "two", x: 8 }]);
    store.removePlayer("two");
    expect(store.otherPlayers()).toEqual([]);
    expect(store.self()).toEqual(self);
  });
});

describe("accepted floor snapshots", () => {
  const building = buildDefaultBuilding();
  const [, atrium, garden] = building.floors;
  const current = { ...self, x: 2, y: 4, floorId: garden.id };
  const welcome = {
    self: current, building, meeting: null, players: [{ ...current, sessionId: "leaving" }],
    events: [{ id: "old", type: "COFFEE_BREAK" as const, areaName: "Coffee", title: "Coffee", startTime: 1, endTime: 2, participantIds: [] }],
  };

  it("publishes roster, events, fresh self and invalidation in a single notification", () => {
    const store = new Store(self.sessionId);
    store.welcome(welcome);
    store.acceptFloor(garden);
    store.setInteractPrompt("Play", "pool");
    store.setRoomCall({ roomName: "Meeting Room A", floorId: garden.id, occupants: [], callId: null, joined: false });
    expect(store.get().selfArea).toBe("Meeting Room A");
    const old = store.get().players;
    const emissions: unknown[] = [];
    store.subscribe(s => emissions.push({
      players: [...s.players.keys()], events: [...s.events.keys()], id: store.selfFloorId(),
      geometry: s.floor?.id, area: s.selfArea, prompt: s.interactPrompt, game: s.interactGameId, call: s.roomCall,
    }));
    store.changeFloor({
      selfFloorId: atrium.id, dir: "down", x: 2, y: 4,
      players: [{ ...current, sessionId: "arrived", floorId: atrium.id }, current],
      events: [{ ...welcome.events[0], id: "new" }],
    });
    expect(emissions).toEqual([{
      players: ["one", "arrived"], events: ["new"], id: atrium.id,
      geometry: undefined, area: null, prompt: null, game: null, call: null,
    }]);
    expect(old.has("leaving")).toBe(true);
    store.acceptFloor(garden);
    store.setInteractPrompt("old prompt");
    expect(emissions).toHaveLength(1);
    store.acceptFloor(atrium);
    expect(emissions[1]).toMatchObject({ id: atrium.id, geometry: atrium.id, area: "Cabin NW" });
    store.invalidateFloor({ ...building, name: "Revised" });
    expect(store.get()).toMatchObject({ floor: null, selfArea: null, building: { name: "Revised" } });
  });

  const room = {
    roomName: "Cabin NW", floorId: atrium.id, callId: "live-call", joined: false,
    occupants: [{ sessionId: "one", name: "Local" }, { sessionId: "two", name: "Rowan" }],
  };
  const clear = { roomName: null, floorId: null, occupants: [], callId: null, joined: false };
  const arrival = { selfFloorId: atrium.id, dir: "down" as const, x: 2, y: 4, players: [], events: [] };

  it.each(["before", "after"])("retains a destination invitation received %s FLOOR_CHANGED", order => {
    const store = new Store(self.sessionId);
    store.welcome(welcome);
    store.acceptFloor(garden);
    store.setRoomCall({ ...room, floorId: garden.id });
    if (order === "before") store.setRoomCall(room);
    store.changeFloor(arrival);
    if (order === "after") {
      expect(store.get().roomCall).toBeNull();
      store.setRoomCall(room);
    }
    store.acceptFloor(garden);
    expect(store.get()).toMatchObject({ floor: null, roomCall: room });
    store.acceptFloor(atrium);
    expect(store.get()).toMatchObject({ selfArea: "Cabin NW", roomCall: room });
    store.welcome({ ...welcome, self: { ...current, floorId: atrium.id } });
    expect(store.get().roomCall).toBeNull();
  });

  it.each(["before", "after"])("respects a room clear received %s FLOOR_CHANGED", order => {
    const store = new Store(self.sessionId);
    store.welcome(welcome);
    store.acceptFloor(garden);
    store.setRoomCall(room);
    if (order === "before") store.setRoomCall(clear);
    store.changeFloor(arrival);
    if (order === "after") store.setRoomCall(clear);
    store.acceptFloor(atrium);
    expect(store.get().roomCall).toBeNull();
  });

  it("patches profile fields onto the current player and drops edits for an old session", () => {
    const store = new Store(self.sessionId);
    store.welcome(welcome);
    const captured = store.self()!;
    store.changeFloor({ selfFloorId: atrium.id, dir: "up", x: 1, y: 3, players: [], events: [] });
    store.acceptFloor(atrium);
    store.movePlayer(self.sessionId, 2, 4, "left", false);
    store.setPresence(self.sessionId, PresenceState.FOCUS, "MANUAL");
    expect(store.updateProfile(self.sessionId, { ...captured, name: "Taylor" })).toBe(true);
    expect(store.self()).toMatchObject({ name: "Taylor", x: 2, y: 4, floorId: atrium.id, dir: "left", presence: "FOCUS" });
    expect(store.get().selfArea).toBe("Cabin NW");
    store.teleportPlayer(self.sessionId, -1, 0);
    expect(store.get().selfArea).toBeNull();
    expect(store.updateProfile("stale", captured)).toBe(false);
    expect(store.get().players.has("stale")).toBe(false);
  });

  it("uses a legacy welcome without leaking a default map into modern sessions", () => {
    const store = new Store(self.sessionId);
    store.welcome({ self, players: [], events: [], meeting: null });
    expect(store.get().selfArea).toBe("Meeting Room A");
    store.invalidateFloor();
    expect(store.get().selfArea).toBeNull();
    store.welcome(welcome);
    expect(store.get().floor).toBeNull();
    expect(store.get().selfArea).toBeNull();
  });
});

describe("game updates", () => {
  const base: ActiveGame = {
    id: "east", type: "ping-pong", player1: { sessionId: "one", name: "First", avatarId: "ruby" },
    player2: { sessionId: "two", name: "Second", avatarId: "slate" }, score1: 0, score2: 0,
    winnerSessionId: null, state: null, status: "playing",
  };

  it("delivers frames directly and drops the last local reference on departure", () => {
    const store = new Store("one");
    let general = 0, overlays = 0;
    store.subscribe(() => general++);
    const remove = store.subscribeGame(() => overlays++);
    for (let i = 0; i < 500; i++) store.setGame({ ...base });
    expect(overlays).toBe(501); // includes the initial empty view
    expect(general).toBe(0);
    store.setGame({ ...base, id: "other", player1: null });
    expect(overlays).toBe(501);
    remove();
    const current: (ActiveGame | null)[] = [];
    store.subscribeGame(game => current.push(game));
    store.setGame({ ...base, player1: null, status: "waiting" });
    expect(current).toEqual([base, null]);
    expect(overlays).toBe(501);
    expect(general).toBe(0);
  });

  it("ignores a departed table's delayed waiting frame even after the overlay is gone", () => {
    const store = new Store("one");
    const current: (ActiveGame | null)[] = [];
    store.subscribeGame(game => current.push(game));
    const east: ActiveGame = { ...base, status: "waiting", player2: null, turnId: 4 };
    const west = { ...east, id: "west", turnId: 8 };
    store.setGame(east);
    store.setGame({ ...east, status: "idle", player1: null, turnId: 5 });
    store.setGame(east);
    store.setGame(west);
    store.setGame(east);
    store.setGame({ ...west, player1: null, status: "idle", turnId: 6 });
    expect(current).toEqual([null, east, null, west]);
  });

  it("keeps Pool and paired-table generations independent across departures", () => {
    const store = new Store("one");
    const current: (ActiveGame | null)[] = [];
    store.subscribeGame(game => current.push(game));
    const pool: ActiveGame = { ...base, id: "pool", type: "pool", status: "waiting", player2: null, turnId: 25 };
    const playing = { ...base, turnId: 3 };
    store.setGame(pool);
    store.setGame({ ...pool, player1: null, status: "idle", turnId: 26 });
    store.setGame(playing);
    store.setGame({ ...playing, status: "waiting", player2: null });
    store.setGame(pool);
    const live = { ...playing, score1: 1 };
    store.setGame(live);
    expect(current).toEqual([null, pool, null, playing, live]);
  });

  it("ignores unrelated snapshots from earlier servers and retains the remaining seat", () => {
    const store = new Store("two");
    const current: (ActiveGame | null)[] = [];
    store.subscribeGame(game => current.push(game));
    for (let i = 0; i < 60; i++) {
      store.setGame({ ...base, id: "table-" + i, status: "idle", player1: null, player2: null });
    }
    store.setGame(base);
    const waiting: ActiveGame = { ...base, player1: base.player2, player2: null, status: "waiting" };
    store.setGame(waiting);
    store.setGame({ ...base, player1: null, player2: null, status: "idle" });
    expect(current).toEqual([null, base, waiting, null]);
  });
});
