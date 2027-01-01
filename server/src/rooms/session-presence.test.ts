import { ClientState, ErrorCode, type Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PresenceState, S2C } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

const identity = {
  userId: "fixture", name: "Test", avatarId: "ruby", department: "Design",
} as const;
const sessions = container.presence;
const rooms: OfficeRoom[] = [];

function createRoom() {
  const room = new OfficeRoom();
  rooms.push(room);
  room.autoDispose = false;
  room.setPatchRate(null);
  room["wireServiceListeners"]();
  return room;
}

function connect(room: OfficeRoom, sessionId: string) {
  const send = vi.fn();
  const client = { sessionId, state: ClientState.JOINING, send } as unknown as Client;
  room.clients.push(client);
  const joined = room.onJoin(client, {});
  return { client, send, joined };
}

function deferred() {
  let done!: () => void;
  const wait = new Promise<void>(resolve => { done = resolve; });
  return { wait, done };
}

beforeEach(() => {
  vi.spyOn(container.auth, "authenticate").mockResolvedValue(identity);
});

afterEach(() => {
  for (const room of rooms.splice(0)) {
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
  }
  vi.restoreAllMocks();
});

describe("presence belongs to a live connection", () => {
  it("retires an off-floor membership with its exact connection and never transfers it to a replacement", async () => {
    const room = createRoom();
    const old = connect(room, "same");
    await old.joined;
    room.clock.tick();
    const event = container.events.createEvent("COFFEE_BREAK", "Coffee", 1, Date.now());
    const action = { eventId: event.id };
    room["handleJoinEvent"](old.client, action);
    room["players"].get("same")!.floorId = "ground";
    old.send.mockClear();
    room.onLeave(old.client);
    expect(event.participantIds).toEqual([]);
    const replacement = connect(room, "same");
    await replacement.joined;
    room.clock.tick();
    const welcome = replacement.send.mock.calls.find(([kind]) => kind === S2C.WELCOME)![1];
    expect(welcome).not.toHaveProperty("joinedEvents");
    expect(welcome.events.find((e: { id: string }) => e.id === event.id).participantIds).toEqual([]);
    room["handleJoinEvent"](replacement.client, action);
    room["players"].get("same")!.floorId = "ground";
    room["handleLeaveEvent"](old.client, action);
    room.onLeave(old.client);
    expect(event.participantIds).toEqual(["same"]);
    container.events.tick(event.endTime);
    expect(replacement.send).toHaveBeenCalledWith(S2C.JOINED_EVENTS, { sessionId: "same", joinedEvents: [] });
    expect(old.send).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps the surviving tab independent across rooms, reverse=%s", async reverse => {
    const a = createRoom();
    const b = createRoom();
    const left = connect(a, "one");
    const right = connect(b, "two");
    await Promise.all([left.joined, right.joined]);
    a.clock.tick();
    b.clock.tick();
    left.send.mockClear();
    right.send.mockClear();
    const untrack = vi.spyOn(sessions, "untrack");
    a["handleSetStatus"](left.client, { state: "FOCUS" });
    b["handleSetStatus"](right.client, { state: "BREAK" });
    expect(left.send).toHaveBeenCalledTimes(1);
    expect(left.send).toHaveBeenCalledWith(S2C.PRESENCE, {
      sessionId: "one", state: PresenceState.FOCUS, source: "MANUAL",
    });
    expect(right.send).toHaveBeenCalledTimes(1);
    expect(right.send).toHaveBeenCalledWith(S2C.PRESENCE, {
      sessionId: "two", state: PresenceState.BREAK, source: "MANUAL",
    });
    const [first, last] = reverse ? [b, a] : [a, b];
    const [early, survivor] = reverse ? [right, left] : [left, right];
    first.onLeave(early.client);
    first.onLeave(early.client);
    first.onDispose();
    expect(sessions.getPresence(early.client.sessionId)).toBeNull();
    const expected = reverse ? PresenceState.FOCUS : PresenceState.BREAK;
    expect(sessions.getPresence(survivor.client.sessionId)).toEqual({ state: expected, source: "MANUAL" });
    expect(last.listPlayers()).toMatchObject([{ presence: expected, userId: identity.userId }]);
    last.onDispose();
    last.onDispose();
    last.onLeave(survivor.client);
    expect(sessions.getPresence(survivor.client.sessionId)).toBeNull();
    expect(untrack).toHaveBeenCalledTimes(2);
  });

  it("only reclaims its own humans, including when no leave callback runs", async () => {
    const here = createRoom();
    const elsewhere = createRoom();
    const first = connect(here, "first");
    vi.mocked(container.auth.authenticate).mockResolvedValueOnce({ ...identity, userId: "other" });
    const second = connect(here, "second");
    const third = connect(elsewhere, "third");
    await Promise.all([first.joined, second.joined, third.joined]);
    const snap = here.listPlayers()[0];
    here["players"].set("npc", { ...snap, sessionId: "npc", isNpc: true });
    const untrack = vi.spyOn(sessions, "untrack");
    const event = container.events.createEvent("COFFEE_BREAK", "Test", 1, Date.now());
    container.events.join(event.id, "first", Date.now());
    first.send.mockClear();
    second.send.mockClear();
    here.onDispose();
    here.clock.tick();
    expect(untrack.mock.calls).toEqual([["first"], ["second"]]);
    expect(sessions.getPresence("first")).toBeNull();
    expect(sessions.getPresence("second")).toBeNull();
    expect(sessions.getPresence("third")).not.toBeNull();
    expect(event.participantIds).toEqual([]);
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).not.toHaveBeenCalled();
    expect(here["sessionClients"].size).toBe(0);
    container.events.tick(event.endTime);
  });

  it("broadcasts only on the current floor and sends one departure on repeated leave", async () => {
    const room = createRoom();
    const a = connect(room, "a");
    const b = connect(room, "b");
    const c = connect(room, "c");
    await Promise.all([a.joined, b.joined, c.joined]);
    room.clock.tick();
    room["players"].get("c")!.floorId = "ground";
    b.send.mockClear();
    c.send.mockClear();
    room["handleSetStatus"](a.client, { state: "AWAY" });
    room.onLeave(a.client);
    room.onLeave(a.client);
    room.onLeave({ sessionId: "unknown" } as Client);
    expect(b.send.mock.calls.map(([kind]) => kind)).toEqual([S2C.PRESENCE, S2C.PLAYER_LEFT]);
    expect(c.send).not.toHaveBeenCalled();
  });

  it.each(["auth", "storage"])("ignores a delayed %s result after disposal", async step => {
    const room = createRoom();
    const gate = deferred();
    const save = vi.spyOn(container.users, "getOrInitialize");
    if (step === "auth") {
      vi.mocked(container.auth.authenticate).mockImplementationOnce(async () => {
        await gate.wait;
        return identity;
      });
    } else {
      save.mockImplementationOnce(async user => { await gate.wait; return user; });
    }
    const tab = connect(room, "stale");
    if (step === "storage") await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    room.onDispose();
    gate.done();
    await expect(tab.joined).rejects.toMatchObject({ code: ErrorCode.MATCHMAKE_EXPIRED });
    if (step === "auth") expect(save).not.toHaveBeenCalled();
    expect(room.listPlayers()).toEqual([]);
    expect(sessions.getPresence("stale")).toBeNull();
    expect(tab.send).not.toHaveBeenCalled();
  });

  it("does not treat a pending join as a recipient on the ground floor", async () => {
    const room = createRoom();
    const gate = deferred();
    vi.mocked(container.auth.authenticate).mockImplementationOnce(async () => {
      await gate.wait;
      return identity;
    });
    const pending = connect(room, "pending");
    room["broadcastToFloor"]("ground", S2C.PRESENCE, {});
    expect(room["clientFor"]("pending")).toBeUndefined();
    expect(pending.send).not.toHaveBeenCalled();
    gate.done();
    await pending.joined;
    expect(room["clientFor"]("pending")).toBe(pending.client);
  });

  it("checks transport state before the deferred onLeave runs", async () => {
    const room = createRoom();
    const save = vi.spyOn(container.users, "getOrInitialize");
    const early = connect(room, "early");
    early.client.state = ClientState.LEAVING;
    await expect(early.joined).rejects.toMatchObject({ code: ErrorCode.MATCHMAKE_EXPIRED });
    expect(save).not.toHaveBeenCalled();
    expect(room["sessionClients"].size).toBe(0);
    const late = connect(room, "late");
    await late.joined;
    late.client.state = ClientState.LEAVING;
    room.clock.tick();
    expect(late.send).not.toHaveBeenCalled();
    room.onLeave(late.client);
    expect(sessions.getPresence("late")).toBeNull();
  });

  it("does not let a stale join or leave overtake a replacement connection", async () => {
    const room = createRoom();
    const gate = deferred();
    vi.mocked(container.auth.authenticate).mockImplementationOnce(async () => {
      await gate.wait;
      return identity;
    });
    const stale = connect(room, "same");
    room.onLeave(stale.client);
    const fresh = connect(room, "same");
    await fresh.joined;
    gate.done();
    await expect(stale.joined).rejects.toMatchObject({ code: ErrorCode.MATCHMAKE_EXPIRED });
    room.onLeave(stale.client);
    room.clock.tick();
    expect(stale.send).not.toHaveBeenCalled();
    expect(fresh.send).toHaveBeenCalledWith(S2C.WELCOME, expect.anything());
    expect(sessions.getPresence("same")?.state).toBe(PresenceState.AVAILABLE);
  });

  it("refuses all queued actions on a replaced socket before spending any tokens", async () => {
    const room = createRoom();
    const old = connect(room, "reused");
    await old.joined;
    room.onLeave(old.client);
    const fresh = connect(room, "reused");
    await fresh.joined;
    room.clock.tick();
    const before = room.listPlayers();
    room["handleWhiteboardOpen"](fresh.client, { board: "Design" });
    const actions = vi.spyOn(room["actionBuckets"].get("reused")!, "tryRemove");
    const moves = vi.spyOn(room["moveBuckets"].get("reused")!, "tryRemove");
    old.send.mockClear();
    fresh.send.mockClear();
    room["handleMove"](old.client, { x: -1, y: -1, dir: "left", moving: true });
    room["handleUpdateProfile"](old.client, { name: "Changed" });
    room["handleSetStatus"](old.client, { state: "FOCUS" });
    room["handleWhiteboardClose"](old.client, { board: "Design" });
    expect(room.listPlayers()).toEqual(before);
    expect(container.boards.dependencies(room)).toEqual(["Design"]);
    expect(actions).not.toHaveBeenCalled();
    expect(moves).not.toHaveBeenCalled();
    expect(old.send).not.toHaveBeenCalled();
    expect(fresh.send).not.toHaveBeenCalled();
    room["handleSetStatus"](fresh.client, { state: "FOCUS" });
    expect(sessions.getPresence("reused")?.state).toBe(PresenceState.FOCUS);
    room["handleWhiteboardClose"](fresh.client, { board: "Design" });
    expect(container.boards.dependencies(room)).toEqual([]);
  });

  it("does not pin boards on overloaded sockets or spend an unbounded open budget", async () => {
    const room = createRoom();
    const { client, joined, send } = connect(room, "board-client");
    await joined;
    room.clock.tick();
    const socket = { readyState: 1, bufferedAmount: 512 * 1024 };
    Object.defineProperty(client, "ref", { value: socket });
    const open = () => room["handleWhiteboardOpen"](client, { board: "Design" });
    open();
    expect(send).toHaveBeenLastCalledWith(S2C.WHITEBOARD_REJECTED, expect.objectContaining({ reason: "delivery" }));
    expect(container.boards.dependencies(room)).toEqual([]);
    socket.bufferedAmount = 0;
    open();
    expect(container.boards.dependencies(room)).toEqual(["Design"]);
    socket.bufferedAmount = 18 * 1024 * 1024;
    const peer = connect(room, "board-author");
    await peer.joined;
    room.clock.tick();
    room["handleWhiteboardOpen"](peer.client, { board: "Design" });
    room["handleWhiteboardClear"](peer.client, { board: "Design" });
    room.onLeave(peer.client);
    expect(container.boards.dependencies(room)).toEqual([]);
    socket.bufferedAmount = 0;
    open();
    expect(container.boards.dependencies(room)).toEqual(["Design"]);
    open();
    expect(send).toHaveBeenLastCalledWith(S2C.WHITEBOARD_REJECTED, expect.objectContaining({ reason: "rate" }));
    expect(container.boards.dependencies(room)).toEqual([]);
  });

  it("rejects duplicate, closing and post-disposal sockets without replacing the live owner", async () => {
    const room = createRoom();
    const socket = (sessionId: string) =>
      ({ sessionId, state: ClientState.JOINING, send: vi.fn() } as unknown as Client);
    const current = socket("same");
    room.clients.push(current);
    await room.onJoin(current, {});
    const duplicate = socket("same");
    const leaving = socket("closing");
    for (const client of [duplicate, leaving]) {
      if (client === leaving) client.state = ClientState.LEAVING;
      await expect(room.onJoin(client, {})).rejects.toMatchObject({ code: ErrorCode.MATCHMAKE_EXPIRED });
      room.onLeave(client);
      expect(room["sessionClients"].get("same")).toBe(current);
    }
    const pending = socket("pending");
    room.onDispose();
    await expect(room.onJoin(pending, {})).rejects.toMatchObject({ code: ErrorCode.MATCHMAKE_EXPIRED });
    expect(room["sessionClients"].size).toBe(0);
  });

  it("confines management access to the recipient's own welcome", async () => {
    const room = createRoom();
    const member = connect(room, "ordinary");
    await member.joined;
    room.clock.tick();
    vi.mocked(container.auth.authenticate).mockResolvedValueOnce({
      ...identity, userId: "second", canManageOffice: true,
    });
    const admin = connect(room, "manager");
    await admin.joined;
    room.clock.tick();

    const welcome = (peer: typeof admin) => peer.send.mock.calls.find(([t]) => t === S2C.WELCOME)![1];
    expect(welcome(member).canManageOffice).toBe(false);
    expect(welcome(admin).canManageOffice).toBe(true);
    for (const peer of [member, admin]) {
      expect(welcome(peer).self).not.toHaveProperty("canManageOffice");
      expect(JSON.stringify(welcome(peer).players)).not.toContain("canManageOffice");
    }
    const joined = member.send.mock.calls.find(([t]) => t === S2C.PLAYER_JOINED)![1];
    expect(joined.player).not.toHaveProperty("canManageOffice");
    expect(JSON.stringify(room.listPlayers())).not.toContain("canManageOffice");
  });

  it("builds the welcome from the current roster, meeting and events on the delivery tick", async () => {
    const room = createRoom();
    const departing = connect(room, "departing");
    const staying = connect(room, "staying");
    await Promise.all([departing.joined, staying.joined]);
    room.clock.tick();

    const newcomer = connect(room, "newcomer");
    await newcomer.joined;
    room.onLeave(departing.client);
    const arriving = connect(room, "arriving");
    await arriving.joined;
    room["handleSetStatus"](staying.client, { state: "FOCUS" });
    room["handleSetStatus"](newcomer.client, { state: "AWAY" });
    const event = container.events.createEvent("TEAM_GATHERING", "Test", 1, Date.now());
    const meeting = {
      id: "recent", roomName: "Meeting Room A", roomFloorId: "floor-2", title: "Test",
      participantIds: [identity.userId], startTime: Date.now(), endTime: Date.now() + 60_000,
    };
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue(meeting);
    try {
      room.clock.tick();
      const packets = newcomer.send.mock.calls.filter(([type]) => type === S2C.WELCOME);
      expect(packets).toHaveLength(1);
      const welcome = packets[0][1];
      expect(welcome.players.map((p: { sessionId: string }) => p.sessionId)).toEqual(["staying", "arriving"]);
      expect(welcome.players[0]).toMatchObject({ presence: PresenceState.FOCUS, source: "MANUAL" });
      expect(welcome.self.presence).toBe(PresenceState.AWAY);
      expect(welcome.meeting).toEqual(meeting);
      expect(welcome.events).toEqual([event]);
      expect(welcome.confirmsMeetingSeats).toBe(true);
    } finally {
      container.events.tick(event.endTime);
    }
  });

  it("uses the player's actual floor if they cross before the first welcome", async () => {
    const room = createRoom();
    const peer = connect(room, "peer");
    const newcomer = connect(room, "newcomer");
    await Promise.all([peer.joined, newcomer.joined]);
    const player = room["players"].get("newcomer")!;
    const lift = room["floors"].get(player.floorId!)!.portals[0];
    Object.assign(player, { x: lift.x - 1, y: lift.y });
    room["handleMove"](newcomer.client, { x: lift.x, y: lift.y, dir: "right", moving: true });
    room.clock.tick();
    expect(newcomer.send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({
      self: expect.objectContaining({ floorId: lift.toFloorId, x: lift.toX, y: lift.toY }),
      players: [],
    }));
  });

  it("does not replay a manual status or a cancelled welcome after immediate reconnect", async () => {
    const room = createRoom();
    const old = connect(room, "old");
    await old.joined;
    room["handleSetStatus"](old.client, { state: "FOCUS" });
    old.send.mockClear();
    room.onLeave(old.client);
    room.clients.splice(room.clients.indexOf(old.client), 1);
    const next = connect(room, "new");
    await next.joined;
    room.clock.tick();
    expect(old.send).not.toHaveBeenCalled();
    expect(next.send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({
      self: expect.objectContaining({ presence: PresenceState.AVAILABLE, source: "SYSTEM" }),
    }));
  });
});
