import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketTransport, type WebSocketClient } from "@colyseus/ws-transport";
import { Server, ClientState, type Client as ServerClient } from "colyseus";
import { Client, type Room } from "colyseus.js";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { areaAt, C2S, ROOM_NAME, S2C, type MeetingInfo, type WelcomePayload } from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { createAdminRouter } from "../http/admin.routes";
import { gracefulShutdown } from "../lifecycle/shutdown";
import { transportLogger } from "../logging/logger";
import { NpcService, mulberry32 } from "../npcs/npc.service";
import { OfficePopulation } from "../npcs/room-population";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));
afterEach(() => vi.restoreAllMocks());

interface Peer {
  room: Room;
  welcome: WelcomePayload;
  messages: { kind: string | number; payload: any }[];
}

async function fixture(npcCount = 0) {
  // Real room population engine with deterministic synthetic NPC count.
  const population = new OfficePopulation((floor, primary) =>
    new NpcService(floor, mulberry32(42 + (primary ? 0 : floor.index)), npcCount));
  vi.spyOn(container.population, "stage").mockImplementation(population.stage.bind(population));
  const app = express().use(express.json()).use("/api", createAdminRouter());
  const http = createServer(app);
  const game = new Server({ logger: transportLogger,
    transport: new WebSocketTransport({ server: http, maxPayload: 5 * 1024 * 1024 }),
    gracefullyShutdown: false, greet: false });
  const rooms = new Map<string, OfficeRoom>();
  class TrackedRoom extends OfficeRoom {
    override onCreate() { super.onCreate(); rooms.set(this.roomId, this); }
    override onDispose() { rooms.delete(this.roomId); super.onDispose(); }
  }
  game.define(ROOM_NAME, TrackedRoom);
  const peers = new Set<Peer>();
  await game.listen(0, "127.0.0.1");
  const host = "127.0.0.1:" + (http.address() as AddressInfo).port, base = "http://" + host + "/api";
  let next = 0;
  async function connect(mode: "match" | "create" | string = "match", token?: string, meetingUpdates = false): Promise<Peer> {
    const client = new Client("ws://" + host);
    const options = { name: "Fixture " + (++next), department: "Engineering", avatarId: "ruby",
      ...(token && { token }), ...(meetingUpdates && { meetingUpdates }) };
    const room = mode === "match" ? await client.joinOrCreate(ROOM_NAME, options) :
      mode === "create" ? await client.create(ROOM_NAME, options) : await client.joinById(mode, options);
    const peer: Peer = { room, welcome: undefined as unknown as WelcomePayload, messages: [] };
    peers.add(peer);
    room.onMessage("*", (kind, payload) => {
      if (kind === S2C.WELCOME) peer.welcome = payload;
      // Only retain the small protocol signals under test, not every roster.
      if ((typeof kind === "string" || typeof kind === "number") &&
          [S2C.TOAST, S2C.EMOTE, S2C.CHAT, S2C.PRESENCE, S2C.MEETING_STARTED, S2C.MEETING_UPDATED,
            S2C.MEETING_SEAT, S2C.MEETING_ENDED].some(value => value === kind)) {
        peer.messages.push({ kind, payload });
      }
    });
    await vi.waitFor(() => expect(peer.welcome?.self.sessionId).toBe(room.sessionId), { timeout: 3000, interval: 5 });
    return peer;
  }
  async function leave(peer: Peer) { await peer.room.leave(); peers.delete(peer); }
  const roster = async () => {
    const answer = await fetch(base + "/users");
    expect(answer.status).toBe(200);
    return (await answer.json()).users as (WelcomePayload["self"] & { floor: string; area: string })[];
  };
  const postBroadcast = (message: string) => fetch(base + "/broadcast", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message }),
  });
  async function broadcast(message: string, partial = false) {
    const response = await postBroadcast(message);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ok: true, partial });
  }
  const matching = (peer: Peer, message: string) => peer.messages.filter(
    ({ kind, payload }) => kind === S2C.TOAST && payload.kind === "broadcast" && payload.message === message).length;
  const receives = async (all: Peer[], message: string) => {
    await vi.waitFor(() => {
      expect(all.map(peer => matching(peer, message))).toEqual(all.map(() => 1));
    }, { timeout: 5000, interval: 10 });
  };
  async function close() {
    await Promise.all([...peers].map(peer => peer.room.leave().catch(() => {})));
    await game.gracefullyShutdown(false);
  }
  return { peers, rooms, game, http, connect, leave, roster, broadcast, postBroadcast, matching, receives, close };
}

it("updates only the matching live display, keeping older clients and an explicit seat intact", async () => {
  const office = await fixture();
  const sub = "google:fixture-calendar";
  const token = container.authConfig.jwt.sign({
    sub, email: "fixture@example.invalid", name: "Calendar", department: "Engineering", role: "member",
  });
  let current: MeetingInfo | null = null;
  vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockImplementation(id => id === sub ? current : null);
  const messages = (peer: Peer, type: string) => peer.messages.filter(m => m.kind === type).map(m => m.payload);
  const tick = () => container.presence.tick(Date.now());
  try {
    const owner = await office.connect("create", token, true);
    const room = office.rooms.get(owner.room.roomId)!;
    const legacy = await office.connect(owner.room.roomId, token);
    const other = await office.connect(owner.room.roomId, undefined, true);
    const initial: MeetingInfo = {
      id: "occurrence", title: "Planning", roomName: "Meeting Room A", roomFloorId: "floor-2", participantIds: [sub],
      startTime: Date.now() - 1000, endTime: Date.now() + 60_000, meetLink: "https://meet.example.test/one",
    };
    current = initial;
    tick();
    await vi.waitFor(() => {
      expect(messages(owner, S2C.MEETING_STARTED)).toEqual([{ meeting: initial, meetingDisplayId: expect.any(String) }]);
      expect(messages(legacy, S2C.MEETING_STARTED)).toEqual([{ meeting: initial }]);
    });
    const { meetingDisplayId } = messages(owner, S2C.MEETING_STARTED)[0];
    owner.room.send(C2S.JOIN_MEETING, { meetingId: initial.id, roomName: initial.roomName, roomFloorId: initial.roomFloorId });
    await vi.waitFor(() => expect(messages(owner, S2C.MEETING_SEAT)).toEqual([{ meetingId: initial.id, joined: true }]));
    const seat = { ...room["players"].get(owner.room.sessionId)! };
    const release = vi.spyOn(room["meetingSlots"], "releaseEverywhere");
    current = { ...initial, title: "Review", endTime: initial.endTime + 60_000, meetLink: "https://meet.example.test/two" };
    tick();
    tick();
    const expected = {
      meetingId: initial.id, meetingDisplayId, revision: 1,
      title: current.title, startTime: current.startTime, endTime: current.endTime, meetLink: current.meetLink,
    };
    await vi.waitFor(() => expect(messages(owner, S2C.MEETING_UPDATED)).toEqual([expected]));
    const prior = container.presence.currentMeetingDisplay(owner.room.sessionId)!;
    const next = await office.connect("create", token, true);
    expect(next.welcome.meeting).toEqual(current);
    expect(next.welcome.meetingDisplayId).toEqual(expect.any(String));
    expect(next.welcome.meetingDisplayId).not.toBe(meetingDisplayId);
    const { meetLink, ...removed } = current;
    current = removed;
    tick();
    tick();
    await vi.waitFor(() => {
      expect(messages(owner, S2C.MEETING_UPDATED)).toHaveLength(2);
      expect(messages(next, S2C.MEETING_UPDATED)).toHaveLength(1);
    });
    const latest = messages(owner, S2C.MEETING_UPDATED)[1];
    expect(latest).not.toHaveProperty("meetLink");
    expect(latest).toMatchObject({ meetingDisplayId, revision: 2 });
    expect(messages(next, S2C.MEETING_UPDATED)[0]).toEqual({
      ...latest, meetingDisplayId: next.welcome.meetingDisplayId, revision: 1,
    });
    expect(messages(legacy, S2C.MEETING_UPDATED)).toEqual([]);
    expect(messages(other, S2C.MEETING_UPDATED)).toEqual([]);
    expect(messages(other, S2C.MEETING_STARTED)).toEqual([]);
    expect(messages(owner, S2C.MEETING_STARTED)).toHaveLength(1);
    expect(messages(owner, S2C.MEETING_SEAT)).toHaveLength(1);
    expect(room["players"].get(owner.room.sessionId)).toEqual(seat);
    expect(room["meetingSlots"].spaceFor(owner.room.sessionId)).toBe(initial.id);
    expect(release).not.toHaveBeenCalled();

    // Even an out-of-date local dispatch must not pass to another owner.
    container.presence.emit("meeting-updated", { sessionId: next.room.sessionId, display: prior });
    await office.leave(owner);
    container.presence.emit("meeting-updated", { sessionId: owner.room.sessionId, display: prior });
    current = null;
    tick();
    await vi.waitFor(() => expect(messages(next, S2C.MEETING_ENDED)).toEqual([{ meetingId: initial.id }]));
    expect(messages(next, S2C.MEETING_UPDATED)).toHaveLength(1);
  } finally {
    await office.close();
  }
}, 15_000);

it("uses two actual rooms for admin roster and one-time broadcasts, retaining tabs, floor labels and room-local wiring", async () => {
  const office = await fixture(2);
  const token = container.authConfig.jwt.sign({
    sub: "google:fixture-tabs", email: "fixture@example.invalid", name: "Fixture tabs", department: "Engineering", role: "member",
  });
  try {
    const a = await office.connect("create", token), b = await office.connect(a.room.roomId), c = await office.connect("create", token);
    expect(a.room.roomId).not.toBe(c.room.roomId);
    const humans = (await office.roster()).filter(row => !row.isNpc);
    expect(humans.map(p => p.sessionId).sort()).toEqual([a.room.sessionId, b.room.sessionId, c.room.sessionId].sort());
    expect(humans.filter(row => row.userId === "google:fixture-tabs")).toHaveLength(2);
    const npcs = (await office.roster()).filter(row => row.isNpc);
    expect(npcs.length).toBeGreaterThan(0);
    expect(new Set(npcs.map(row => row.sessionId)).size).toBe(npcs.length);
    for (const npc of npcs) expect(container.registry.human(npc.sessionId, container.layouts.active.revision)).toBeNull();
    expect(container.registry.human(a.room.sessionId, container.layouts.active.revision)?.userId).toBe("google:fixture-tabs");
    expect(container.registry.human(c.room.sessionId, container.layouts.active.revision)?.userId).toBe("google:fixture-tabs");

    // Actual sockets: room-local messages must not spill into the second room.
    expect(a.welcome.self.floorId).toBe(b.welcome.self.floorId);
    a.room.send(C2S.EMOTE, { emote: "WAVE" });
    a.room.send(C2S.CHAT, { text: "Room-local fixture" });
    await vi.waitFor(() => {
      expect(b.messages).toContainEqual({ kind: S2C.EMOTE, payload: { sessionId: a.room.sessionId, emote: "WAVE" } });
      expect(b.messages.some(m => m.kind === S2C.CHAT && m.payload.text === "Room-local fixture")).toBe(true);
    });
    expect(c.messages.some(m => m.payload?.sessionId === a.room.sessionId && [S2C.EMOTE, S2C.CHAT].some(k => k === m.kind))).toBe(false);

    const now = Date.now();
    const meeting = container.mockCalendar.createMeeting({
      title: "Synthetic selected meeting", startTime: now, durationMinutes: 5,
      participantIds: ["google:fixture-tabs"],
    }, now);
    container.presence.tick(now);
    await vi.waitFor(() => {
      for (const peer of [a,c]) {
        expect(peer.messages.some(m => m.kind === S2C.MEETING_STARTED && m.payload.meeting.id === meeting.id)).toBe(true);
      }
    });
    expect(b.messages.some(m => m.kind === S2C.MEETING_STARTED && m.payload.meeting.id === meeting.id)).toBe(false);

    // Same coordinates, different active floors: derive both expected labels
    // from their own layout; install fixture positions in actual server rooms.
    const floors = container.layouts.active.building.floors;
    const f1 = floors[0], f2 = floors[1];
    const xy = Array.from({ length: Math.min(f1.height, f2.height) }, (_, y) =>
      Array.from({ length: Math.min(f1.width, f2.width) }, (_, x) => ({ x, y }))).flat().find(({x,y}) => {
      const first = areaAt(f1,x,y), second = areaAt(f2,x,y);
      return first && second && first.name !== second.name;
    })!;
    expect(xy).toBeDefined();
    Object.assign(office.rooms.get(a.room.roomId)!["players"].get(a.room.sessionId)!, xy, { floorId: f1.id });
    Object.assign(office.rooms.get(c.room.roomId)!["players"].get(c.room.sessionId)!, xy, { floorId: f2.id });
    const all = await office.roster();
    expect(all.find(p => p.sessionId === a.room.sessionId)).toMatchObject({ floorId: f1.id, floor: f1.name, area: areaAt(f1,xy.x,xy.y)!.name });
    expect(all.find(p => p.sessionId === c.room.sessionId)).toMatchObject({ floorId: f2.id, floor: f2.name, area: areaAt(f2,xy.x,xy.y)!.name });

    await office.broadcast("Both rooms");
    await office.receives([a,b,c], "Both rooms");
    // A failed individual send does not suppress the following recipients.
    const recipient = office.rooms.get(a.room.roomId)!["sessionClients"].get(a.room.sessionId)!;
    // Preserve both overloads and every unrelated send, including NPC ticks.
    const transport = recipient as unknown as { send(...args: unknown[]): void };
    const originalSend = transport.send.bind(transport);
    const send = vi.spyOn(transport, "send").mockImplementation((...args) => {
      if (args[0] === S2C.TOAST && (args[1] as { message?: string })?.message === "Partial") {
        throw Error("synthetic peer write");
      }
      originalSend(...args);
    });
    await office.broadcast("Partial", true);
    await office.receives([b,c], "Partial");
    expect(office.matching(a,"Partial")).toBe(0);
    send.mockRestore();
    const state = vi.spyOn(recipient, "readyState", "get").mockImplementationOnce(() => {
      throw Error("synthetic transport state read");
    });
    await office.broadcast("Unreadable transport", true);
    await office.receives([b,c], "Unreadable transport");
    expect(office.matching(a,"Unreadable transport")).toBe(0);
    state.mockRestore();
    expect([a,b,c].map(p => office.matching(p,"Both rooms"))).toEqual([1,1,1]);

    // Remove the older room, not the newest. Current roster is still exact.
    await office.rooms.get(a.room.roomId)!.disconnect();
    office.peers.delete(a); office.peers.delete(b);
    await vi.waitFor(async () => expect((await office.roster()).filter(p => !p.isNpc).map(p => p.sessionId)).toEqual([c.room.sessionId]));
    const d = await office.connect("create");
    const failure = container.registry.register({ officeSnapshot: () => ({ revision: container.layouts.active.revision, players: [] }),
      enqueueOfficeToast: () => { throw Error("isolated fixture"); } });
    const order: string[] = [];
    try {
      await gracefulShutdown({
        enqueueRestartToast: toast => container.registry.enqueueToast(toast),
        restartMessage: "Synthetic restart",
        gameServer: { async gracefullyShutdown() {
          await office.receives([c,d], "Synthetic restart"); order.push("received before drain");
        } },
        httpServer: { close(cb) { cb?.(); } },
        exit: code => { expect(code).toBe(0); order.push("exit"); },
        logger: { log() {}, error() {} }, setTimer: () => ({}),
      });
      expect(order).toEqual(["received before drain", "exit"]);
    } finally { failure(); }
    await office.leave(c); await office.leave(d);
    await vi.waitFor(async () => {
      const rows = await office.roster();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(p => p.isNpc)).toBe(true);
    });
    expect((await office.postBroadcast("NPC only")).status).toBe(503);
  } finally { await office.close(); }
}, 30_000);

it.each([true, false])("counts a closing socket as attempted but unaccepted (open peer: %s)", async withOpen => {
  const office = await fixture();
  try {
    const closing = await office.connect();
    const open = withOpen ? await office.connect(closing.room.roomId) : undefined;
    const room = office.rooms.get(closing.room.roomId)!;
    const client = room.clients.getById(closing.room.sessionId) as WebSocketClient;
    const socket = client.ref as WebSocketClient["ref"] & { pause(): void; resume(): void };
    const closingWrite = vi.spyOn(socket, "send");
    const openWrite = open && vi.spyOn((room.clients.getById(open.room.sessionId) as WebSocketClient).ref, "send");
    const enqueue = vi.spyOn(container.registry, "enqueueToast");
    const message = "Closing recipient";

    // Hold the close handshake on real TCP while Colyseus still owns this peer.
    socket.pause();
    try {
      socket.close();
      office.peers.delete(closing); // The server already initiated the leave.
      const response = await office.postBroadcast(message);
      const body = await response.json();
      expect(client.state).toBe(ClientState.JOINED);
      expect(socket.readyState).toBe(socket.CLOSING);
      expect(closingWrite).not.toHaveBeenCalled();
      expect(office.matching(closing, message)).toBe(0);
      if (open) {
        await office.receives([open], message);
        expect(openWrite).toHaveBeenCalledTimes(1);
      }
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect({ status: response.status, body, result: enqueue.mock.results[0].value }).toEqual({
        status: open ? 202 : 503,
        body: open ? { ok: true, partial: true } : { error: "No active recipient confirmed announcement acceptance" },
        result: { attempted: open ? 2 : 1, accepted: open ? 1 : 0, partial: true },
      });
    } finally {
      socket.resume();
      await vi.waitFor(() => expect(socket.readyState).toBe(socket.CLOSED));
    }
  } finally { await office.close(); }
}, 15_000);

it("keeps all 120 → 121 → 120 live WebSocket recipients at the actual matchmaking boundary", async () => {
  const office = await fixture(0);
  try {
    const first: Peer[] = [];
    for (let i=0;i<120;i++) first.push(await office.connect());
    expect(new Set(first.map(peer => peer.room.roomId)).size).toBe(1);
    expect((await office.roster()).filter(row => !row.isNpc)).toHaveLength(120);
    await office.broadcast("120 connected");
    await office.receives(first, "120 connected");

    const overflow = await office.connect();
    expect(overflow.room.roomId).not.toBe(first[0].room.roomId);
    expect((await office.roster()).filter(row => !row.isNpc)).toHaveLength(121);
    await office.broadcast("121 connected");
    await office.receives([...first, overflow], "121 connected");

    await office.leave(overflow); // room autoDispose=false, just the last peer leaves.
    await vi.waitFor(async () => expect((await office.roster()).filter(row => !row.isNpc)).toHaveLength(120));
    await office.broadcast("120 remaining");
    await office.receives(first, "120 remaining");
    expect(first.map(peer => office.matching(peer,"120 connected"))).toEqual(first.map(() => 1));
    expect(first.map(peer => office.matching(peer,"121 connected"))).toEqual(first.map(() => 1));
    expect(office.matching(overflow,"120 remaining")).toBe(0);
  } finally { await office.close(); }
}, 60_000);

it("never registers a partially initialized room and unwinds installed listeners", () => {
  const before = container.registry.roster(container.layouts.active.revision);
  const listeners = container.presence.listenerCount("change");
  const room = new OfficeRoom();
  room.setPatchRate(null);
  vi.spyOn(room as any, "registerMessageHandlers").mockImplementation(() => { throw Error("synthetic setup failure"); });
  try {
    expect(() => room.onCreate()).toThrow("synthetic setup failure");
    expect(container.registry.roster(container.layouts.active.revision)).toEqual(before);
    expect(container.presence.listenerCount("change")).toBe(listeners);
  } finally { room.onDispose(); room.clock.clear(); room.clock.stop(); }
});

it("releases the call registration once if the final directory registration fails", () => {
  const room = new OfficeRoom();
  room.setPatchRate(null);
  const listeners = container.presence.listenerCount("change");
  const register = container.calls.register.bind(container.calls);
  const removed = vi.fn();
  const calls = vi.spyOn(container.calls, "register").mockImplementationOnce(service => {
    const detach = register(service);
    return () => { detach(); removed(); };
  });
  const directory = vi.spyOn(container.registry, "register").mockImplementationOnce(() => {
    throw Error("synthetic directory failure");
  });
  try {
    expect(() => room.onCreate()).toThrow("synthetic directory failure");
    expect(removed).toHaveBeenCalledTimes(1);
    expect(container.presence.listenerCount("change")).toBe(listeners);
    room.onDispose();
    expect(removed).toHaveBeenCalledTimes(1);
  } finally {
    calls.mockRestore();
    directory.mockRestore();
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
  }
});

it("excludes a registered player before WELCOME, then includes only the exact live welcomed client", async () => {
  const room = new OfficeRoom();
  room.setPatchRate(null);
  room.onCreate();
  const send = vi.fn();
  const guest = {
    sessionId: "pending-fixture", state: ClientState.JOINING, readyState: 1, send, leave: vi.fn(),
  } as unknown as ServerClient;
  room.clients.push(guest);
  try {
    await room.onJoin(guest, { name: "Pending fixture", department: "Engineering", avatarId: "ruby" });
    expect(room.listPlayers().some(p => p.sessionId === guest.sessionId)).toBe(true);
    const revision = container.layouts.active.revision;
    expect(container.registry.human(guest.sessionId, revision)).toBeNull();
    expect(container.registry.roster(revision)?.some(row => row.player.sessionId === guest.sessionId)).toBe(false);
    expect(container.registry.enqueueToast({ kind: "broadcast", message: "Before welcome" }).accepted).toBe(0);
    room["sendWelcome"](guest);
    expect(container.registry.human(guest.sessionId, revision)).toMatchObject({ sessionId: guest.sessionId });
    expect(container.registry.enqueueToast({ kind: "broadcast", message: "After welcome" })).toEqual({
      attempted: 1, accepted: 1, partial: false,
    });
    expect(send).toHaveBeenCalledWith(S2C.TOAST, { kind: "broadcast", message: "After welcome" });
    guest.readyState = 3;
    expect(container.registry.enqueueToast({ kind: "broadcast", message: "After close" })).toEqual({
      attempted: 1, accepted: 0, partial: true,
    });
    expect(send).not.toHaveBeenCalledWith(S2C.TOAST, { kind: "broadcast", message: "After close" });
    room.onLeave(guest);
    expect(container.registry.human(guest.sessionId, revision)).toBeNull();
  } finally { room.onDispose(); room.clock.clear(); room.clock.stop(); }
});
