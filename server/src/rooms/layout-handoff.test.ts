import express from "express";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPublishingMapsRouter } from "../http/maps.routes";
import { ClientState, type Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildDefaultBuilding, deriveCollision, gameStation, S2C,
  type Building, type BuildingUpdatedPayload, type MeetingInfo, type PublishLayout,
} from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { EventCreationPaused, EventVenueUnavailable } from "../events/event.service";
import { SessionFloorSync } from "../location/floor-sync.service";
import { DefaultSsidFloorResolver } from "../location/ssid-floor";
import { VersionedLayouts } from "../maps/layout-repository";
import { LayoutStorageError, type LayoutTransaction } from "../maps/layout-store";
import { LiveLayoutService } from "../maps/live-layout.service";
import { MemoryLayoutStore } from "../maps/memory-layout-store";
import { mulberry32, NpcService } from "../npcs/npc.service";
import { OfficePopulation } from "../npcs/room-population";
import { OfficeRoom } from "./office.room";

function signal() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

/** Hold an actual memory transaction after preflight, while readers still
 * see the previous layout. No sleeps or mock room dependencies. */
class DelayedStore extends MemoryLayoutStore {
  private barrier?: () => Promise<void>;

  delay(rollback = false) {
    const entered = signal(), end = signal();
    this.barrier = async () => {
      entered.release();
      await end.wait;
      if (rollback) throw new LayoutStorageError();
    };
    return { entered: entered.wait, finish: end.release };
  }

  override transaction<T>(work: (tx: LayoutTransaction) => Promise<T>): Promise<T> {
    const pause = this.barrier;
    this.barrier = undefined;
    return super.transaction(async tx => {
      const value = await work(tx);
      await pause?.();
      return value;
    });
  }
}

const profile = { name: "Test", department: "Design", avatarId: "ruby", liveLayoutVersion: 1 };
const rooms: OfficeRoom[] = [];
let layouts: LiveLayoutService;
let store: DelayedStore;
let plan: Building;
let report: ReturnType<typeof vi.fn>;

beforeAll(() => initContainer({}));
beforeEach(async () => {
  store = new DelayedStore();
  plan = structuredClone(buildDefaultBuilding());
  const repository = new VersionedLayouts(store);
  report = vi.fn();
  layouts = new LiveLayoutService(
    repository, await repository.initialize(plan), container.arrivals,
    () => container.events.holdDestinations(Date.now()), container.calls, report, randomUUID(),
  );
  vi.spyOn(container, "layouts", "get").mockReturnValue(layouts);
});

afterEach(() => {
  for (const room of rooms.splice(0)) {
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
  }
  container.events.tick(Date.now() + 600_000);
  vi.restoreAllMocks();
});

function create(room = new OfficeRoom()) {
  room.setPatchRate(null);
  room.onCreate();
  vi.spyOn(room, "broadcast").mockImplementation(() => {});
  rooms.push(room);
  return room;
}

function socket(room: OfficeRoom, sessionId: string) {
  const send = vi.fn();
  const client = { sessionId, state: ClientState.JOINING, send } as unknown as Client;
  room.clients.push(client);
  return { client, send };
}

async function join(room: OfficeRoom, id: string) {
  const { client, send } = socket(room, id);
  await room.onJoin(client, profile);
  room.clock.tick();
  const welcome = send.mock.calls.find(([type]) => type === S2C.WELCOME)![1];
  expect(welcome.building.revision).toBe(layouts.active.revision);
  send.mockClear();
  const updates = () => send.mock.calls.filter(([type]) => type === S2C.BUILDING_UPDATED)
    .map(([, p]) => p as BuildingUpdatedPayload);
  return { client, send, snap: room["players"].get(id)!, updates, welcome };
}

async function draft(): Promise<PublishLayout> {
  const previous = await layouts.drafts.draft(plan.id);
  const saved = await layouts.drafts.save(plan, previous!.draftRevision);
  return {
    id: plan.id, expectedActiveRevision: layouts.active.revision, expectedDraftRevision: saved.draftRevision,
    operationId: "publish_" + saved.draftRevision,
  };
}

function meeting(): MeetingInfo {
  return { id: "planning", title: "Planning", roomName: "Cabin NW", roomFloorId: plan.floors[1].id,
    participantIds: [], startTime: Date.now() - 6000, endTime: Date.now() + 60_000 };
}

describe("publication with real office rooms", () => {
  it.each([false, true])("checks the accepted venue before, during and after publication (rollback %s)", async rollback => {
    const room = create();
    const guest = await join(room, "venue-guest");
    const name = "Lounge";
    const main = plan.floors[2];
    main.areas.find(a => a.name === name)!.name = "Garden";
    main.anchors.Garden = main.anchors[name];
    delete main.anchors[name];
    const action = await draft();
    const createEvent = () => container.events.createEvent("TEAM_GATHERING", "Tea", 1, Date.now());
    // Saving a draft must not affect creation. An event created first
    // protects the current dependency until its ordinary expiry.
    const event = createEvent();
    await expect(layouts.publish(action)).rejects.toMatchObject({ reason: "EVENT", areaName: name });
    container.events.tick(event.endTime);
    guest.send.mockClear();

    const delay = store.delay(rollback);
    const publication = layouts.publish(action);
    await delay.entered;
    try {
      expect(createEvent).toThrow(EventCreationPaused);
      expect(container.events.activeEvents(Date.now())).toEqual([]);
    } finally { delay.finish(); }
    if (rollback) await expect(publication).rejects.toThrow(LayoutStorageError);
    else await expect(publication).resolves.toMatchObject({ applied: true });
    if (rollback) {
      const restored = createEvent();
      expect(guest.send).toHaveBeenCalledWith(S2C.EVENT_CREATED, { event: restored });
    } else {
      expect(createEvent).toThrow(EventVenueUnavailable);
      expect(container.events.activeEvents(Date.now())).toEqual([]);
      expect(guest.send).not.toHaveBeenCalledWith(S2C.EVENT_CREATED, expect.anything());
      expect(guest.send).not.toHaveBeenCalledWith(S2C.TOAST, expect.anything());
    }
  });

  it("publishes a fresh private membership baseline and observes a Leave during the next handoff", async () => {
    const room = create();
    const member = await join(room, "member");
    const home = await join(room, "home");
    const event = container.events.createEvent("COFFEE_BREAK", "Test", 1, Date.now());
    room["handleJoinEvent"](member.client, { eventId: event.id });
    const lift = plan.floors[2].portals[0];
    Object.assign(member.snap, { x: lift.x - 1, y: lift.y });
    room["handleMove"](member.client, { x: lift.x, y: lift.y, dir: "right", moving: true });
    expect(member.snap.floorId).toBe(lift.toFloorId);
    plan.name = "Updated";
    await layouts.publish(await draft());
    expect(member.updates()[0].floor?.joinedEvents).toEqual([{ id: event.id, title: event.title }]);
    expect(member.updates()[0].floor?.events).toEqual([]);
    expect(home.updates()[0].floor).not.toHaveProperty("joinedEvents");
    expect(home.updates()[0].floor?.events).toEqual([event]);
    plan.name = "Updated again";
    const action = await draft();
    const delay = store.delay();
    const publication = layouts.publish(action);
    await delay.entered;
    try {
      room["handleLeaveEvent"](member.client, { eventId: event.id });
      expect(member.send).toHaveBeenCalledWith(S2C.JOINED_EVENTS, { sessionId: "member", joinedEvents: [] });
    } finally { delay.finish(); }
    await publication;
    expect(member.updates()[1].floor).not.toHaveProperty("joinedEvents");
    expect(member.updates()[1].floor?.events).toEqual([]);
    expect(event.participantIds).toEqual([]);
  });

  it("advertises the draft-only manager binding without making the floor publishable", async () => {
    const { welcome } = await join(create(), "live");
    expect(welcome.building.storeId).toBe(layouts.publicationStoreId);
    expect(welcome).not.toHaveProperty("draftStoreId");
    const repository = new VersionedLayouts(new DelayedStore());
    layouts = new LiveLayoutService(
      repository, await repository.initialize(plan), container.arrivals,
      () => container.events.holdDestinations(Date.now()), container.calls, report,
    );
    vi.spyOn(container, "layouts", "get").mockReturnValue(layouts);
    const { welcome: draft } = await join(create(), "draft");
    expect(draft.canManageOffice).toBe(true);
    expect(draft.building).not.toHaveProperty("storeId");
    expect(draft.draftStoreId).toMatch(/^[a-f0-9-]{36}$/);
    expect(draft.draftStoreId).toBe(layouts.draftStoreId);
  });

  it("lets HTTP-only first-office management remain empty and respects a later same-manager seat", async () => {
    const room = create();
    const jwt = container.authConfig.jwt;
    const manager = jwt.sign({ sub: "google:fixture-manager", role: "admin", name: "Fixture Manager", email: "manager@example.invalid" });
    const member = jwt.sign({ sub: "google:fixture-member", role: "member", name: "Fixture Member", email: "member@example.invalid" });
    const app = express();
    // Exercise publication only inside this disposable fixture: production
    // composition continues to mount the draft-only router.
    app.use("/api/maps", createPublishingMapsRouter(layouts, { jwt, authRequired: true }));
    const http = createServer(app);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (http.address() as AddressInfo).port + "/api/maps";
    const request = async (path: string, credential = manager, method = "GET", data?: unknown) => {
      const response = await fetch(base + path, {
        method, headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json" },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      return { status: response.status, data: await response.json() };
    };
    const people = () => room.listPlayers().filter(person => !person.isNpc);
    try {
      const active = await request("/studio/active");
      expect(active.status).toBe(200);
      expect(active.data.storeId).toBe(layouts.publicationStoreId);
      expect((await request("/active", member)).data.storeId).toBe(active.data.storeId);
      expect((await request("/studio/active", member)).status).toBe(403);
      expect(people()).toEqual([]);
      const building = {
        id: "new-company", name: "New headquarters", schemaVersion: 1, entryFloorId: "ground", arrivalPolicy: "desk-first",
        floors: [{
          id: "ground", name: "Atrium", index: 0, width: 9, height: 7, spawn: { x: 4, y: 3 },
          solid: Array.from({ length: 7 }, () => Array<boolean>(9).fill(false)),
          walls: [], portals: [], desks: [], areas: [], furniture: [], anchors: {},
        }],
      };
      const saved = await request("/draft", manager, "PUT", {
        building, expectedDraftRevision: 0, storeId: active.data.storeId,
      });
      expect(saved.status).toBe(201);
      expect(people()).toEqual([]);
      expect(layouts.active.revision).toBe(active.data.revision);
      const review = await request("");
      expect(review.data.publicationEnabled).toBe(true);
      const intent = { id: building.id, storeId: active.data.storeId, expectedActiveRevision: active.data.revision,
        expectedDraftRevision: saved.data.draftRevision, operationId: randomUUID() };
      // The exact manager account now enters in a separate tab. It must retain
      // the same safeguards as everyone else between review and confirmation.
      const occupied = socket(room, "separate-office-tab");
      await room.onJoin(occupied.client, { ...profile, token: manager });
      // The welcome is deliberately scheduled after admission. Drive room
      // ticks like the transport instead of assuming one immediate tick.
      await vi.waitFor(() => {
        room.clock.tick();
        expect(occupied.send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({
          building: expect.objectContaining({ storeId: active.data.storeId, revision: 1 }),
        }));
      });
      room.clock.tick();
      expect(occupied.send.mock.calls.filter(([type]) => type === S2C.WELCOME)).toHaveLength(1);
      expect(people().map(person => person.userId)).toEqual(["google:fixture-manager"]);
      const position = structuredClone(people()[0]);
      occupied.send.mockClear();
      expect(await request("/publish", manager, "POST", intent)).toMatchObject({
        status: 409, data: { code: "LAYOUT_IN_USE", reason: "POSITION" },
      });
      expect(people()[0]).toEqual(position);
      expect(occupied.send).not.toHaveBeenCalledWith(S2C.BUILDING_UPDATED, expect.anything());
      room.onLeave(occupied.client);
      expect(people()).toEqual([]);
      expect(layouts.active.revision).toBe(active.data.revision); // never auto-publishes
      expect(await request("/publish", manager, "POST", { ...intent, operationId: randomUUID() }))
        .toMatchObject({ status: 200, data: { applied: true } });
      expect(people()).toEqual([]);
      const fresh = socket(room, "explicit-enter-office");
      await room.onJoin(fresh.client, { ...profile, token: manager });
      room.clock.tick();
      expect(people()).toMatchObject([{ userId: "google:fixture-manager", floorId: "ground", x: 4, y: 3 }]);
    } finally {
      await new Promise<void>(resolve => http.close(() => resolve()));
    }
  });

  it("refuses unsupported publishing clients before creating any office membership", async () => {
    const room = create();
    const auth = vi.spyOn(container.auth, "authenticate");
    const save = vi.spyOn(container.users, "save");
    const seats = vi.spyOn(container.arrivals, "enter");
    const track = vi.spyOn(container.presence, "track");
    const legacy = { name: "Guest", department: "Design", avatarId: "ruby" };
    const inherited = Object.assign(Object.create({ liveLayoutVersion: 1 }), legacy);
    const cases = [legacy, inherited, null, [], ...[undefined, null, false, true, "1", {}, [1],
      -1, 0, 1.1, 2, Infinity, NaN].map(liveLayoutVersion => ({ ...legacy, liveLayoutVersion }))];
    for (const [index, options] of cases.entries()) {
      const rejected = socket(room, "old-" + index);
      await expect(room.onJoin(rejected.client, options)).rejects.toMatchObject({
        code: 4412, message: "Please refresh the office to continue.",
      });
      room.onLeave(rejected.client);
      expect(rejected.send).not.toHaveBeenCalled();
    }
    expect(room["sessionClients"].size).toBe(0);
    for (const spy of [auth, save, seats, track]) expect(spy).not.toHaveBeenCalled();
  });

  it.each(["authentication", "save"])("rechecks the layout declaration after %s", async stage => {
    const room = create();
    const pending = socket(room, "changed");
    const options = { ...profile };
    const entered = signal(), done = signal();
    const authenticate = container.auth.authenticate.bind(container.auth);
    const save = vi.spyOn(container.users, "save");
    const seats = vi.spyOn(container.arrivals, "enter");
    const track = vi.spyOn(container.presence, "track");
    if (stage === "authentication") {
      vi.spyOn(container.auth, "authenticate").mockImplementationOnce(async input => {
        const identity = await authenticate(input);
        entered.release();
        await done.wait;
        return identity;
      });
    } else {
      save.mockImplementationOnce(async user => {
        entered.release();
        await done.wait;
        return user;
      });
    }
    const joining = room.onJoin(pending.client, options);
    await entered.wait;
    options.liveLayoutVersion++;
    done.release();
    await expect(joining).rejects.toMatchObject({ code: 4412 });
    room.clock.tick();
    expect(save).toHaveBeenCalledTimes(stage === "save" ? 1 : 0);
    expect(seats).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(pending.send).not.toHaveBeenCalled();
    expect(room["sessionClients"].has(pending.client.sessionId)).toBe(false);
  });

  it("blocks new and in-flight joins throughout drain and requires every room to detach", async () => {
    const room = create(), other = create();
    await join(room, "here");
    const pending = socket(room, "waiting");
    const entered = signal(), go = signal();
    vi.spyOn(container.users, "save").mockImplementationOnce(async user => {
      entered.release();
      await go.wait;
      return user;
    });
    const joining = room.onJoin(pending.client, profile);
    await entered.wait;
    const stopping = layouts.beginDrain();
    expect(layouts.admitting).toBe(false);
    expect(layouts.paused).toBe(false);
    go.release();
    await expect(joining).rejects.toThrow();
    await stopping;
    room.clock.tick();
    expect(pending.send).not.toHaveBeenCalledWith(S2C.WELCOME, expect.anything());
    await expect(other.onJoin(socket(other, "next").client, profile)).rejects.toThrow();
    other.onDispose();
    await expect(layouts.releaseAfterDrain()).rejects.toBeInstanceOf(LayoutStorageError);
    room.onDispose();
    await layouts.releaseAfterDrain();
  });

  it("checks even the oldest room and detaches it on disposal", async () => {
    const first = create();
    const person = await join(first, "first");
    const last = create();
    expect(container.registry.roster(layouts.active.revision)?.map(row => row.player.sessionId)).toContain(person.client.sessionId);
    const removed = plan.floors.pop()!;
    const middle = plan.floors[1];
    middle.portals = middle.portals.filter(p => p.toFloorId !== removed.id);
    const action = await draft();
    const previous = first["layout"];
    await expect(layouts.publish(action)).rejects.toMatchObject({ reason: "POSITION", floorId: removed.id });
    expect(first["layout"]).toBe(previous);
    expect(person.updates()).toEqual([]);
    expect(layouts.active.revision).toBe(1);

    first.onDispose();
    await layouts.publish(action);
    expect(first["layout"]).toBe(previous);
    expect(last["building"]).toBe(layouts.active.building);
    expect(last["npcByFloor"].has(removed.id)).toBe(false);
    expect(last.listPlayers().some(p => p.floorId === removed.id)).toBe(false);
  });

  it("checks both runtime copies of an active call destination before publishing and removes only the disposed copy", async () => {
    const first = create(), second = create();
    const a = await join(first, "first-caller"), b = await join(first, "first-peer");
    const c = await join(second, "second-caller"), d = await join(second, "second-peer");
    const floor = plan.floors[2], area = floor.areas.find(room => room.name === "Meeting Room A")!;
    const oldName = area.name, key = floor.id + "\u0000" + oldName;
    const firstCall = first["calls"].startRoomCall(a.client.sessionId, key, "audio",
      [a.client.sessionId, b.client.sessionId]).updated[0];
    const secondCall = second["calls"].startRoomCall(c.client.sessionId, key, "video",
      [c.client.sessionId, d.client.sessionId]).updated[0];
    expect(firstCall).toBeTruthy(); expect(secondCall).toBeTruthy();
    expect(firstCall).not.toBe(secondCall);
    first["calls"].join(b.client.sessionId, firstCall);
    second["calls"].join(d.client.sessionId, secondCall);
    expect(container.calls.roomDestinations()).toEqual([
      { floorId: floor.id, areaName: oldName }, { floorId: floor.id, areaName: oldName },
    ]);
    area.name = "Renamed Planning";
    floor.anchors[area.name] = floor.anchors[oldName];
    delete floor.anchors[oldName];
    const action = await draft();
    const rejection = { reason: "CALL", floorId: floor.id, areaName: oldName };
    await expect(layouts.publish(action)).rejects.toMatchObject(rejection);
    first.onDispose();
    expect(container.calls.roomDestinations()).toEqual([{ floorId: floor.id, areaName: oldName }]);
    await expect(layouts.publish(action)).rejects.toMatchObject(rejection);
    second.onDispose();
    expect(container.calls.roomDestinations()).toEqual([]);
    expect(await layouts.publish(action)).toMatchObject({ applied: true });
  });

  it("stops ordinary steps, portals, new dependencies and a late join only during the commit", async () => {
    const room = create();
    const walker = await join(room, "walker");
    const lift = plan.floors[2].portals[0];
    Object.assign(walker.snap, { x: lift.x - 1, y: lift.y });
    const second = create();
    const other = await join(second, "other");
    const event = container.events.createEvent("COFFEE_BREAK", "Test", 1, Date.now());
    const invited = meeting();
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue(invited);
    const pending = socket(room, "in-flight");
    const entered = signal(), done = signal();
    vi.spyOn(container.users, "save").mockImplementationOnce(async user => {
      entered.release();
      await done.wait;
      return user;
    });
    const arriving = room.onJoin(pending.client, profile);
    await entered.wait;

    plan.name = "Changed";
    const action = await draft();
    const delay = store.delay();
    const result = layouts.publish(action);
    await delay.entered;
    try {
      expect(layouts.paused).toBe(true);
      const late = create();
      const newcomer = socket(late, "late");
      await expect(late.onJoin(newcomer.client, profile)).rejects.toThrow(/updating/);
      done.release();
      await expect(arriving).rejects.toThrow(/updating/);
      expect(room["sessionClients"].has("in-flight")).toBe(false);
      expect(late["building"].name).not.toBe(plan.name);
      expect(room["building"].name).not.toBe(plan.name);

      const from = { x: walker.snap.x, y: walker.snap.y, floorId: walker.snap.floorId };
      const step = { x: lift.x, y: lift.y, dir: "right", moving: true } as const;
      walker.send.mockClear();
      room["handleMove"](walker.client, { ...step, x: lift.x - 2, dir: "left" });
      room["handleMove"](walker.client, step);
      expect(walker.snap).toMatchObject(from);
      expect(walker.send.mock.calls).toEqual([0, 1].map(() => [
        S2C.PLAYER_TELEPORTED, { sessionId: "walker", x: from.x, y: from.y },
      ]));

      room["handleJoinEvent"](walker.client, { eventId: event.id });
      room["handleJoinMeeting"](walker.client, { meetingId: invited.id });
      room["handleJoinGame"](walker.client, { gameId: "lounge:pool" });
      room["handleWhiteboardOpen"](walker.client, { board: "Design" });
      room["handleCallStartRoom"](walker.client, { kind: "audio", roomName: "Meeting Room A" });
      // Same text for all five refusals. The board and call already own
      // their feedback, so only the other explicit actions use this status.
      const notices = walker.send.mock.calls.filter(([type]) => type === S2C.TOAST);
      expect(notices.map(([, payload]) => payload.purpose)).toEqual([
        "action-result", "action-result", "action-result", undefined, undefined,
      ]);
      expect(room["layoutDependencies"]()).toMatchObject({ meetings: [], games: [], boards: [] });
      expect(event.participantIds).toEqual([]);
      expect(walker.snap).toMatchObject(from);
      room["handleChat"](walker.client, { text: "Hello" });
      room["handleSetStatus"](walker.client, { state: "FOCUS" });
      expect(walker.send).toHaveBeenCalledWith(S2C.CHAT, expect.objectContaining({ text: "Hello" }));
      expect(other.send).not.toHaveBeenCalledWith(S2C.CHAT, expect.anything());
      expect(walker.updates()).toEqual([]);
    } finally {
      done.release();
      delay.finish();
    }
    await result;
    expect(layouts.paused).toBe(false);
    expect(rooms.every(r => r["building"] === layouts.active.building)).toBe(true);
    for (const person of [walker, other]) {
      expect(person.updates()).toHaveLength(1);
      expect(person.updates()[0]).toMatchObject({
        building: { name: plan.name, revision: 2 },
        floor: { x: person.snap.x, y: person.snap.y, selfFloorId: "floor-2", events: [{ id: event.id }] },
      });
      expect(person.updates()[0].floor!.players.every(p => p.isNpc && p.floorId === "floor-2")).toBe(true);
    }
    room["handleMove"](walker.client, { x: lift.x, y: lift.y, dir: "right", moving: true });
    expect(walker.snap.floorId).toBe(lift.toFloorId);
    expect((await layouts.publish(action)).applied).toBe(false);
    expect(walker.updates()).toHaveLength(1);
    expect((await join(rooms[2], "after")).welcome.building.revision).toBe(2);
  });

  it("rejects delayed steps and stops from a previous publication or floor even when in range", async () => {
    const room = create();
    const { client, send, snap, welcome } = await join(room, "walker");
    const lift = plan.floors[2].portals[0];
    const from = { x: lift.x - 1, y: lift.y, dir: "up" as const, floorId: snap.floorId };
    Object.assign(snap, from);
    const step = { x: lift.x, y: lift.y, dir: "right", moving: true, floorId: from.floorId } as const;
    plan.name = "After the step was sent";
    await layouts.publish(await draft());
    const layoutRevision = layouts.active.revision;
    const old = welcome.building.revision;
    expect(old).toBeLessThan(layoutRevision);
    send.mockClear();
    const activity = vi.spyOn(container.presence, "activity");
    room["handleMove"](client, { ...step, layoutRevision: old });
    room["handleMove"](client, { ...step, layoutRevision: old, x: from.x, moving: false });
    room["handleMove"](client, { ...step, layoutRevision, floorId: lift.toFloorId });
    expect(activity).not.toHaveBeenCalled();
    expect(snap).toMatchObject(from);
    expect(send.mock.calls).toEqual(Array(3).fill([
      S2C.PLAYER_TELEPORTED, { sessionId: "walker", x: from.x, y: from.y,
        supersededBy: { revision: layoutRevision, floorId: from.floorId } },
    ]));
    room["handleMove"](client, { ...step, layoutRevision });
    expect(snap.floorId).toBe(lift.toFloorId);
    expect(send).toHaveBeenCalledWith(S2C.FLOOR_CHANGED, expect.objectContaining({ selfFloorId: lift.toFloorId }));
    const landing = { ...snap };
    // Same revision and numeric coordinates, but the sender was still looking at the old floor.
    room["handleMove"](client, { ...step, layoutRevision, x: landing.x, y: landing.y, dir: "left", moving: false });
    expect(snap).toEqual(landing);
    expect(send).toHaveBeenLastCalledWith(S2C.PLAYER_TELEPORTED, {
      sessionId: "walker", x: landing.x, y: landing.y,
      supersededBy: { revision: layoutRevision, floorId: landing.floorId },
    });
  });

  it("keeps the actual reserved cabin after a walk and a same-ID calendar edit", async () => {
    const room = create();
    const current = meeting();
    const schedule = vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue(current);
    const { client, snap, send } = await join(room, "traveler");
    const home = { floorId: snap.floorId, x: snap.x, y: snap.y };
    room["handleJoinMeeting"](client, { meetingId: current.id });
    const middle = plan.floors[1];
    expect(snap.floorId).toBe(middle.id);
    Object.assign(snap, middle.spawn);
    room["refreshRoom"](client.sessionId);
    schedule.mockReturnValue({ ...current, roomName: "Cabin NE" });
    container.presence.tick(Date.now());
    send.mockClear();

    middle.anchors["Cabin NW"].reverse();
    await expect(layouts.publish(await draft())).rejects.toMatchObject({
      reason: "MEETING", floorId: middle.id, areaName: "Cabin NW",
    });
    expect(send).not.toHaveBeenCalled();
    middle.anchors["Cabin NW"].reverse();
    plan.schemaVersion = 1;
    plan.entryFloorId = plan.floors[0].id;
    plan.arrivalPolicy = "reception-first";
    const action = await draft();
    const delay = store.delay();
    const result = layouts.publish(action);
    await delay.entered;
    room["handleLeaveMeeting"](client, current.id);
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBe(current.id);
    expect(snap.floorId).toBe(middle.id);
    expect(send.mock.calls.map(([t]) => t)).toEqual([S2C.TOAST]);
    delay.finish();
    await result;
    expect(snap).toMatchObject({ ...middle.spawn, floorId: middle.id });
    room["handleLeaveMeeting"](client, current.id);
    expect(snap).toMatchObject(home);
    expect(room["layoutDependencies"]().meetings).toEqual([]);
    expect((await join(room, "new")).snap.floorId).toBe(plan.entryFloorId);
    middle.anchors["Cabin NW"].reverse();
    expect((await layouts.publish(await draft())).applied).toBe(true);
  });

  it("preserves a joined event and Leave when the candidate would redirect it to a namesake", async () => {
    const room = create();
    const { client, snap, send } = await join(room, "guest");
    const event = container.events.createEvent("COFFEE_BREAK", "Coffee", 1, Date.now());
    room["handleJoinEvent"](client, { eventId: event.id });
    expect(event.participantIds).toEqual(["guest"]);
    const before = { ...snap };
    const main = plan.floors[2];
    main.areas = main.areas.filter(a => a.name !== event.areaName);
    delete main.anchors[event.areaName];
    send.mockClear();
    const action = await draft();
    await expect(layouts.publish(action)).rejects.toMatchObject({
      reason: "EVENT", floorId: main.id, areaName: event.areaName,
    });
    expect(layouts.active.revision).toBe(1);
    expect(room["activeEventsOnFloor"](main.id, Date.now())).toEqual([event]);
    expect(snap).toEqual(before);
    expect(event.participantIds).toEqual(["guest"]);
    expect(send).not.toHaveBeenCalled();
    room["handleLeaveEvent"](client, { eventId: event.id });
    expect(event.participantIds).toEqual([]);
    container.events.tick(Date.now() + 120_000);
    await layouts.publish(action);
    expect(room["activeEventsOnFloor"](main.id, Date.now())).toEqual([]);
  });

  it("retires a blocked landing on publication without forgetting the reading", async () => {
    const room = create();
    const { client, send, snap } = await join(room, "sync");
    const sync = new SessionFloorSync(true, new DefaultSsidFloorResolver(""), () => Date.now());
    vi.spyOn(container.floorSync, "open").mockImplementation(sync.open.bind(sync));
    const land = vi.spyOn(container.arrivals, "land").mockReturnValueOnce(null);
    const check = () => {
      send.mockClear();
      room["handleSetLocationSync"](client, { enabled: true, consentId: 1 });
      const ticket = send.mock.calls.find(([t]) => t === S2C.FLOOR_SYNC_CODE)![1].networkTicket;
      expect(sync.claim(ticket, snap.userId)!({ place: "OFFICE", floorId: plan.floors[0].id })).toBe(true);
      return send.mock.calls.filter(([t]) => t === S2C.FLOOR_SYNC_CODE).at(-1)![1];
    };
    const { retryLanding } = check();
    expect(retryLanding).toBeGreaterThan(0);
    send.mockClear();
    plan.name = "Updated";
    await layouts.publish(await draft());
    const notice = send.mock.calls.find(([t]) => t === S2C.FLOOR_SYNC_CODE)![1];
    expect(notice.status).toBe("detected");
    expect(notice).not.toHaveProperty("retryLanding");
    room["handleSetLocationSync"](client, { enabled: true, consentId: 1, retryLanding });
    expect(check()).not.toHaveProperty("retryLanding");
    expect(land).toHaveBeenCalledTimes(1);
    expect(snap).toMatchObject({ place: "OFFICE", floorId: "floor-2" });
  });

  it("keeps a delayed network report from moving anyone, including after rollback", async () => {
    const room = create();
    const { client, send, snap } = await join(room, "sync");
    const sync = new SessionFloorSync(true, new DefaultSsidFloorResolver(""), () => Date.now());
    vi.spyOn(container.floorSync, "open").mockImplementation(sync.open.bind(sync));
    function check() {
      send.mockClear();
      room["handleSetLocationSync"](client, { enabled: true, consentId: 1 });
      const ticket = send.mock.calls.find(([t]) => t === S2C.FLOOR_SYNC_CODE)![1].networkTicket;
      return sync.claim(ticket, snap.userId)!;
    }
    const apply = check();
    const prev = room["layout"];
    const engines = room["npcByFloor"];
    plan.floors[2].desks.reverse();
    const action = await draft();
    const delay = store.delay(true);
    const result = layouts.publish(action);
    await delay.entered;
    const reading = { place: "OFFICE", floorId: plan.floors[0].id } as const;
    expect(apply(reading)).toBe(true);
    expect(send).toHaveBeenCalledWith(S2C.TOAST, expect.objectContaining({ message: expect.stringMatching(/updating/) }));
    expect(snap).toMatchObject({ place: "OFFICE", floorId: "floor-2" });
    delay.finish();
    await expect(result).rejects.toBeInstanceOf(LayoutStorageError);
    expect(layouts.paused).toBe(false);
    expect(room["layout"]).toBe(prev);
    expect(room["npcByFloor"]).toBe(engines);
    expect(snap.floorId).toBe("floor-2");
    expect(send).not.toHaveBeenCalledWith(S2C.BUILDING_UPDATED, expect.anything());
    expect(check()(reading)).toBe(true);
    expect(snap.floorId).toBe(reading.floorId);
  });

  it("refuses wrong-floor, distant, missing and stale joins without touching presence or a seat", async () => {
    const room = create();
    const { client, snap, send } = await join(room, "approach");
    const gameId = "lounge:pool";
    const joinTable = (id = gameId) => room["handleJoinGame"](client, { gameId: id });
    const activity = vi.spyOn(container.presence, "activity");
    const manual = vi.spyOn(container.presence, "setManual");
    joinTable();
    Object.assign(snap, { floorId: "ground", x: 43, y: 20 });
    joinTable();
    Object.assign(snap, { floorId: "floor-2", x: 43, y: 20 });
    joinTable("station:v1:unknown");
    joinTable("lounge:connect-four");
    expect(send.mock.calls.filter(([t]) => t === S2C.TOAST).map(([, p]) => p.purpose))
      .toEqual(Array(4).fill("action-result"));
    expect(room["layoutDependencies"]().games).toEqual([]);
    expect(activity).not.toHaveBeenCalled();
    expect(manual).not.toHaveBeenCalled();
    const main = plan.floors[2];
    main.furniture = main.furniture.filter(f => f.kind !== "pool-table");
    main.solid = deriveCollision(main);
    await layouts.publish(await draft());
    send.mockClear();
    activity.mockClear();
    joinTable();
    expect(send).toHaveBeenCalledWith(S2C.TOAST, expect.objectContaining({ kind: "info" }));
    expect(room["layoutDependencies"]().games).toEqual([]);
    expect(activity).not.toHaveBeenCalled();
    expect(manual).not.toHaveBeenCalled();
  });

  it("keeps a second floor's pool match separate across adoption, leave and exact removal", async () => {
    const main = plan.floors[2], ground = plan.floors[0];
    const copy = { ...main.furniture.find(f => f.kind === "pool-table")!, x: 40, y: 13 };
    ground.furniture = ground.furniture.map(f => f.kind === "chess-table" ? copy : f);
    ground.solid = deriveCollision(ground);
    await layouts.publish(await draft());
    const first = "lounge:pool", second = gameStation(ground.id, copy)!.id;
    // Extend the test directory only. The real layout still has to admit
    // each player from a valid approach on the right floor.
    const lookup = container.poolGames.starter.bind(container.poolGames);
    vi.spyOn(container.poolGames, "starter").mockImplementation(id =>
      id === second ? { id, type: "pool" } : lookup(id));
    const room = create(), a = await join(room, "a"), b = await join(room, "b"), c = await join(room, "c");
    const watcher = await join(room, "d");
    Object.assign(a.snap, { x: 43, y: 20 });
    Object.assign(b.snap, { x: 40, y: 12, floorId: ground.id });
    Object.assign(c.snap, { x: 41, y: 12, floorId: ground.id });
    Object.assign(watcher.snap, { x: 44, y: 20 });
    room["handleJoinGame"](a.client, { gameId: first, mode: "ai" });
    room["handleJoinGame"](b.client, { gameId: second });
    room["handleJoinGame"](c.client, { gameId: second });
    const [solo, group] = room["pools"].occupied();
    expect(solo).toMatchObject({ id: first, status: "playing", vsAi: true });
    expect(group).toMatchObject({ id: second, status: "playing", vsAi: false });
    expect(room["layoutDependencies"]().games).toEqual([room["layout"].findStation(first), room["layout"].findStation(second)]);
    ground.furniture = ground.furniture.filter(f => f !== copy);
    ground.solid = deriveCollision(ground);
    await expect(layouts.publish(await draft())).rejects.toMatchObject({ reason: "GAME", floorId: ground.id });
    ground.furniture.push(copy);
    ground.solid = deriveCollision(ground);
    ground.name = "New lobby";
    const action = await draft();
    const delay = store.delay(), published = layouts.publish(action);
    await delay.entered;
    const shot = { angleRad: Math.PI / 2, power: 0.04 };
    const ticks = vi.spyOn(room.clock, "setTimeout");
    try {
      room["handleGameInput"](a.client, { gameId: first, input: shot });
      const canceled = vi.spyOn(ticks.mock.results.at(-1)!.value, "clear");
      room["handleJoinGame"](watcher.client, { gameId: first });
      expect(solo.vsAi).toBe(true);
      room["handleGameInput"](b.client, { gameId: second, input: shot });
      room["handleLeaveGame"](a.client, { gameId: first });
      expect(canceled).toHaveBeenCalledOnce();
      ticks.mock.calls.at(-1)![0]();
      expect(room["pools"].seat("a")).toBeUndefined();
      expect(room["pools"].seat("d")).toBeUndefined();
    } finally {
      delay.finish();
      await published;
    }
    expect([...room["pools"].occupied()]).toEqual([group]);
    expect([...room["pools"].occupied()][0]).toBe(group);
    expect(group.state).toMatchObject({ currentTurn: "c" });
    expect(group.state).not.toHaveProperty("trajectory");
    const shots = (person: typeof a) => person.send.mock.calls.filter(
      ([t, p]) => t === S2C.GAME_UPDATE && p.game.state?.trajectory).map(([, p]) => p.game.id);
    expect(shots(a)).toEqual([first]);
    expect(shots(b)).toEqual([second]);
    expect(shots(c)).toEqual([second]);
    expect(shots(watcher)).toEqual([]);
    main.furniture = main.furniture.filter(f => f.kind !== "pool-table");
    main.solid = deriveCollision(main);
    await layouts.publish(await draft());
    expect(room["layout"].findStation(first)).toBeUndefined();
    expect([...room["pools"].occupied()][0]).toBe(group);
    ground.furniture = ground.furniture.filter(f => f !== copy);
    ground.solid = deriveCollision(ground);
    const remove = await draft();
    room["handleLeaveGame"](c.client, { gameId: second });
    expect(group.status).toBe("gameover");
    await expect(layouts.publish(remove)).rejects.toMatchObject({ reason: "GAME", floorId: ground.id });
    room["handleLeaveGame"](b.client, { gameId: second });
    await layouts.publish(remove);
    expect([...room["pools"].occupied()]).toEqual([]);
  });


  it("holds only the occupied chess table and keeps the same seats during an unrelated move", async () => {
    const room = create(), a = await join(room, "one"), b = await join(room, "two");
    const gameId = "lounge:tic-tac-toe";
    Object.assign(a.snap, { x: 44, y: 15 });
    Object.assign(b.snap, { x: 46, y: 15 });
    room["handleJoinGame"](a.client, { gameId });
    const game = [...room["tables"].occupied()].find(g => g.id === gameId)!;
    expect(game.status).toBe("waiting");
    const ground = plan.floors[0];
    const other = ground.furniture.find(f => f.kind === "chess-table")!;
    other.x = 40;
    ground.solid = deriveCollision(ground);
    await layouts.publish(await draft());
    expect([...room["tables"].occupied()].find(g => g.id === gameId)).toBe(game);
    expect(game.player1?.sessionId).toBe(a.client.sessionId);
    room["handleJoinGame"](b.client, { gameId });
    expect(game.status).toBe("playing");
    const main = plan.floors[2];
    const active = main.furniture.find(f => f.kind === "chess-table")!;
    main.furniture.reverse();
    main.name = "Renamed";
    await layouts.publish(await draft());
    expect([...room["tables"].occupied()].find(g => g.id === gameId)).toBe(game);
    expect(game.player2?.sessionId).toBe(b.client.sessionId);
    // Change the footprint without erasing the current origin.
    active.h++;
    main.solid = deriveCollision(main);
    const resize = await draft();
    await expect(layouts.publish(resize)).rejects.toMatchObject({ reason: "GAME", floorId: main.id });
    Object.assign(a.snap, { x: 40, y: 15 });
    room["handleLeaveGame"](a.client, { gameId });
    expect(room["layoutDependencies"]().games).toHaveLength(1);
    await expect(layouts.publish(resize)).rejects.toMatchObject({ reason: "GAME" });
    room["handleLeaveGame"](b.client, { gameId });
    await layouts.publish(resize);
    expect(room["layout"].findStation(gameId)).toBeUndefined();
    room["handleJoinGame"](b.client, { gameId });
    expect(room["layoutDependencies"]().games).toEqual([]);
  });

  it("holds the waiter's game and an open department board, then releases them independently", async () => {
    const room = create();
    const { client, snap } = await join(room, "wait");
    Object.assign(snap, { x: 43, y: 20 });
    const gameId = "lounge:pool";
    room["handleJoinGame"](client, { gameId });
    expect([...room["pools"].occupied()]).toMatchObject([{ id: gameId, status: "waiting" }]);
    const main = plan.floors[2];
    main.furniture = main.furniture.filter(f => f.kind !== "pool-table");
    main.solid = deriveCollision(main);
    const pool = await draft();
    await expect(layouts.publish(pool)).rejects.toMatchObject({ reason: "GAME", floorId: main.id });
    room["handleLeaveGame"](client, { gameId });
    room["handleWhiteboardOpen"](client, { board: "Engineering" });
    await layouts.publish(pool);
    main.furniture = main.furniture.filter(f => !(f.kind === "whiteboard" && f.x === 13 && f.y === 11));
    main.solid = deriveCollision(main);
    const board = await draft();
    await expect(layouts.publish(board)).rejects.toMatchObject({ reason: "BOARD", floorId: main.id });
    room["handleWhiteboardClose"](client, { board: "Engineering" });
    await layouts.publish(board);
    expect(layouts.active.revision).toBe(3);
  });

  it("never resurrects a departed human and preserves profiles and unaffected NPCs across a delayed install", async () => {
    const fixed = new OfficePopulation(floor => new NpcService(floor, mulberry32(42), 8));
    vi.spyOn(container.population, "stage").mockImplementation(fixed.stage.bind(fixed));
    const room = create();
    const present = await join(room, "present");
    const leaving = await join(room, "leaving");
    const witness = await join(room, "witness");
    const [ground, middle, main] = plan.floors;
    const previous = room["npcByFloor"];
    const oldNpc = room.listPlayers().find(p => p.isNpc && p.floorId === main.id && p.department === "Design")!;
    // Reverse the desks so that the first two human seats are now preferred
    // by the two ambient designers. Protect both position and home.
    main.desks.reverse();
    ground.name = "Reception";
    // Move the second person off their desk first.
    Object.assign(leaving.snap, main.spawn);
    Object.assign(present.snap, { x: 5, y: 25 });
    const home = room["homeSeat"].get(present.client.sessionId)!;
    const action = await draft();
    const delay = store.delay();
    const result = layouts.publish(action);
    await delay.entered;
    room.onLeave(leaving.client);
    room["handleUpdateProfile"](present.client, { name: "Revised" });
    delay.finish();
    await result;

    expect(room["npcByFloor"].get(ground.id)).toBe(previous.get(ground.id));
    expect(room["npcByFloor"].get(middle.id)).toBe(previous.get(middle.id));
    expect(room["npcByFloor"].get(main.id)).not.toBe(previous.get(main.id));
    expect(room["players"].has(leaving.client.sessionId)).toBe(false);
    expect(leaving.updates()).toEqual([]);
    const roster = witness.updates()[0].floor!.players;
    expect(roster).toContainEqual(expect.objectContaining({ name: "Revised", x: 5, y: 25 }));
    expect(roster.some(p => p.sessionId === leaving.client.sessionId)).toBe(false);
    const npcs = roster.filter(p => p.isNpc);
    expect(npcs.find(p => p.sessionId === oldNpc.sessionId)).toBeDefined();
    expect(npcs.find(p => p.sessionId === oldNpc.sessionId)).not.toEqual(oldNpc);
    for (const p of [home, present.snap]) {
      expect(npcs.some(n => n.x === p.x && n.y === p.y)).toBe(false);
    }
  });

  it("uses one baseline for a pending welcome and tolerates a failed notification in the same room", async () => {
    const constructed = new OfficeRoom();
    constructed.setPatchRate(null);
    const room = create();
    const failed = await join(room, "failed");
    const peer = await join(room, "peer");
    const pending = socket(room, "pending");
    await room.onJoin(pending.client, profile);
    failed.send.mockImplementationOnce(() => { throw new Error("closed"); });
    plan.name = "Published before welcome";
    const action = await draft();
    await layouts.publish(action);
    expect(report).toHaveBeenCalledWith("layout-notification");
    expect(peer.updates()).toHaveLength(1);
    expect(pending.send).not.toHaveBeenCalledWith(S2C.BUILDING_UPDATED, expect.anything());
    room.clock.tick();
    expect(pending.send).toHaveBeenCalledWith(S2C.WELCOME,
      expect.objectContaining({ building: expect.objectContaining({ revision: 2, name: plan.name }) }));
    expect(create(constructed)["building"]).toBe(layouts.active.building);
    expect((await layouts.publish(action)).applied).toBe(false);
    expect(peer.updates()).toHaveLength(1);
  });

  it("holds a scheduled welcome across a partial install until recovery admits one complete baseline", async () => {
    const room = create();
    const peer = await join(room, "peer");
    const pending = socket(room, "pending"), gone = socket(room, "gone");
    await room.onJoin(pending.client, profile);
    await room.onJoin(gone.client, profile);
    let fail = true;
    const detach = layouts.register({
      dependencies: () => ({ people: [], games: [], meetings: [], boards: [] }),
      stage: () => ({
        apply: () => {
          if (fail) throw new Error("second room not installed");
        },
        notify: () => {},
      }),
    });
    const old = layouts.active;
    plan.floors[2].name = "New top";
    plan.name = "New name";
    const action = await draft();
    try {
      await expect(layouts.publish(action)).rejects.toMatchObject({ uncertain: true });
      expect(layouts.active).toBe(old);
      expect(layouts.paused).toBe(true);
      expect(room["building"].name).toBe(plan.name);
      room.clock.tick();
      room.onLeave(gone.client);
      expect(pending.send).not.toHaveBeenCalledWith(S2C.WELCOME, expect.anything());
      expect(peer.updates()).toHaveLength(0);
      expect(room["buildingSummary"]()).toMatchObject({ revision: 2, name: plan.name });
    } finally {
      fail = false;
      await layouts.recover();
      detach();
    }
    await layouts.recover();
    room.clock.tick();
    expect(peer.updates()).toHaveLength(1);
    expect(gone.send).not.toHaveBeenCalledWith(S2C.WELCOME, expect.anything());
    const welcomes = pending.send.mock.calls.filter(([t]) => t === S2C.WELCOME);
    expect(welcomes).toHaveLength(1);
    expect(layouts.publicationStoreId).toBeDefined();
    expect(welcomes[0][1].building.storeId).toBe(layouts.publicationStoreId);
    expect(welcomes[0][1].building).toEqual(peer.updates()[0].building);
    expect(welcomes[0][1].building.floors[2].name).toBe("New top");
    expect(welcomes[0][1].players.some((p: { sessionId: string }) => p.sessionId === "gone")).toBe(false);
    expect(pending.send).not.toHaveBeenCalledWith(S2C.BUILDING_UPDATED, expect.anything());
  });

  it("resumes a scheduled welcome at the original revision after rollback", async () => {
    const room = create();
    const pending = socket(room, "before");
    await room.onJoin(pending.client, profile);
    plan.name = "Discarded";
    const action = await draft();
    const delay = store.delay(true);
    const result = layouts.publish(action);
    await delay.entered;
    room.clock.tick();
    delay.finish();
    const during = pending.send.mock.calls.filter(([t]) => t === S2C.WELCOME);
    await expect(result).rejects.toBeInstanceOf(LayoutStorageError);
    expect(during).toHaveLength(0);
    const messages = pending.send.mock.calls.filter(([t]) => t === S2C.WELCOME);
    expect(messages).toHaveLength(1);
    expect(messages[0][1].building).toMatchObject({ revision: 1, name: layouts.active.building.name });
  });

  it.each(["before", "after"])("retires a failed deferred welcome queued %s its peer", async order => {
    const room = create();
    const bad = socket(room, "closed"), next = socket(room, "next");
    for (const socket of order === "before" ? [bad, next] : [next, bad]) {
      await room.onJoin(socket.client, profile);
    }
    const close = vi.fn(() => { throw new Error("socket already gone"); });
    bad.client.leave = close;
    bad.send.mockImplementation(() => { throw new Error("socket closed"); });
    plan.name = "Opening day";
    const action = await draft();
    const delay = store.delay();
    const result = layouts.publish(action);
    await delay.entered;
    room.clock.tick();
    delay.finish();
    await result;
    expect(close).toHaveBeenCalledOnce();
    expect(room["clientFor"]("closed")).toBeUndefined();
    expect(room["deferredWelcomes"].size).toBe(0);
    const sent = next.send.mock.calls.filter(([type]) => type === S2C.WELCOME);
    expect(sent).toHaveLength(1);
    expect(sent[0][1].building.revision).toBe(2);
    // Timers may run in either order. A peer welcomed first must receive
    // PLAYER_LEFT afterwards. A later baseline must already omit the bad socket.
    const roster = new Set<string>();
    for (const [kind, payload] of next.send.mock.calls) {
      if (kind === S2C.WELCOME) for (const player of payload.players) roster.add(player.sessionId);
      if (kind === S2C.PLAYER_LEFT) roster.delete(payload.sessionId);
    }
    expect(roster.has("closed")).toBe(false);
  });

  it("allows existing pool actions while blocking new seats through commit", async () => {
    const room = create();
    const p = await join(room, "seated");
    Object.assign(p.snap, { x: 43, y: 20 });
    const gameId = "lounge:pool";
    room["handleJoinGame"](p.client, { gameId, mode: "ai" });
    const [game] = room["pools"].occupied();
    game.status = "gameover";
    plan.name = "Tournament";
    const action = await draft();
    const delay = store.delay();
    const result = layouts.publish(action);
    await delay.entered;
    try {
      const schedule = vi.spyOn(room.clock, "setTimeout");
      const before = game.turnId;
      room["handleGameInput"](p.client, { gameId, turnId: before, input: { rematch: true } });
      expect(game.status).toBe("playing");
      expect(game.turnId).not.toBe(before);
      room["handleGameInput"](p.client, {
        gameId, turnId: game.turnId, input: { angleRad: Math.PI / 2, power: 0.04 },
      });
      expect(schedule).toHaveBeenCalledOnce();
      const cleared = vi.spyOn(schedule.mock.results[0].value, "clear");
      room["handleLeaveGame"](p.client, { gameId });
      expect(cleared).toHaveBeenCalledOnce();
      expect([...room["pools"].occupied()]).toEqual([]);
      room["handleJoinGame"](p.client, { gameId });
      expect(game.status).toBe("idle");
    } finally {
      delay.finish();
      await result;
    }
    expect(room["layoutDependencies"]().games).toEqual([]);
  });

  it.each(["waiting", "ai"])("cleans up a %s seat despite a broken peer during commit", async mode => {
    const room = create();
    const leaving = await join(room, "leaving");
    const broken = await join(room, "broken");
    const witness = await join(room, "witness");
    const main = plan.floors[2];
    const id = leaving.client.sessionId;
    const events = ["First", "Second"].map(title => {
      const event = container.events.createEvent("COFFEE_BREAK", title, 1, Date.now());
      container.events.join(event.id, id, Date.now());
      return event;
    });
    const gameId = "lounge:pool";
    Object.assign(leaving.snap, { x: 43, y: 20 });
    const schedule = vi.spyOn(room.clock, "setTimeout");
    room["handleJoinGame"](leaving.client, { gameId, mode: mode === "ai" ? "ai" : "group" });
    const [game] = room["pools"].occupied();
    if (mode === "ai") {
      room["handleGameInput"](leaving.client, {
        gameId, turnId: game.turnId, input: { angleRad: Math.PI / 2, power: 0.04 },
      });
    }
    const turnId = game.turnId;
    const timer = schedule.mock.results.at(-1)?.value;
    const cleared = timer && vi.spyOn(timer, "clear");
    expect(!!timer).toBe(mode === "ai");
    room["handleWhiteboardOpen"](leaving.client, { board: "Engineering" });
    const area = "Meeting Room A";
    room["meetingSlots"].assign("reserved", id, main.id, area);
    const key = main.id + "\u0000" + area;
    for (const person of [leaving, broken, witness]) room["playerRoom"].set(person.client.sessionId, key);
    room["calls"].startRoomCall(id, key, "audio", [id, "broken", "witness"]);
    expect(room["layoutDependencies"]()).toMatchObject({
      games: [{ id: gameId, type: "pool", floorId: main.id, x: 43, y: 21 }], boards: ["Engineering"],
    });
    expect(room["calls"].roomCall(key)).toBeDefined();
    plan.name = "New campus";
    const action = await draft();
    const delay = store.delay();
    const result = layouts.publish(action);
    await delay.entered;
    broken.send.mockImplementation(() => { throw new Error("broken transport"); });
    vi.mocked(room.broadcast).mockImplementation(() => { throw new Error("broken broadcast"); });
    witness.send.mockClear();
    try {
      room["handleJoinGame"](witness.client, { gameId });
      room["handleJoinGame"](leaving.client, { gameId, mode: "ai", turnId });
      expect(game.turnId).toBe(turnId);
      if (cleared) expect(cleared).not.toHaveBeenCalled();
      room.onLeave(leaving.client);
      room.onLeave(leaving.client);
      expect(game.turnId).not.toBe(turnId);
      if (timer) {
        expect(cleared).toHaveBeenCalledOnce();
        schedule.mock.calls.at(-1)![0]();
      }
      expect([...room["pools"].occupied()]).toEqual([]);
      expect(game.status).toBe("idle");
    } finally {
      delay.finish();
      await result;
    }
    const delivered = witness.send.mock.calls.map(([type]) => type);
    expect(delivered.filter(t => t === S2C.EVENT_UPDATED)).toHaveLength(2);
    expect(delivered.filter(t => t === S2C.PLAYER_LEFT)).toHaveLength(1);
    expect(delivered).toContain(S2C.ROOM_CALL);
    expect(delivered).not.toContain(S2C.GAME_UPDATE);
    expect(delivered.filter(t => t === S2C.CALL_ENDED)).toHaveLength(1);
    expect(events.map(e => e.participantIds)).toEqual([[], []]);
    expect(room["calls"].roomCall(key)).toBeUndefined();
    expect(container.presence.getPresence(id)).toBeNull();
    for (const map of ["players", "sessionClients", "homeSeat", "playerRoom", "sessionUser", "actionBuckets"] as const) {
      expect(room[map].has(id)).toBe(false);
    }
    expect(room["layoutDependencies"]()).toEqual({ people: expect.any(Array), meetings: [], games: [], boards: [] });
    expect(room["layoutDependencies"]().people).toHaveLength(2);
    expect(witness.updates()[0].floor!.players.some(p => p.sessionId === id)).toBe(false);
    main.furniture = main.furniture.filter(f => f.kind !== "pool-table" &&
      !(f.kind === "whiteboard" && f.x === 13 && f.y === 11));
    main.solid = deriveCollision(main);
    main.anchors[area].reverse();
    await expect(layouts.publish(await draft())).resolves.toMatchObject({ applied: true });
  });
});
