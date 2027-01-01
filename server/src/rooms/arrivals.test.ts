import { ErrorCode, type Client } from "colyseus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildDefaultBuilding, FloorNavigation, PresenceState, S2C, SOCIAL_EVENT_TYPES,
  type Building, type Floor, type MeetingInfo, type PlayerSnapshot, type TilePos, type WelcomePayload,
} from "@pixeloffice/shared";
import { Store } from "../../../client/src/ui/state";
import { container, initContainer } from "../container";
import { CompositeCalendarAdapter } from "../integrations/calendar/composite-calendar.adapter";
import { MockCalendarAdapter } from "../integrations/calendar/mock-calendar.adapter";
import { indexFloors } from "../maps/office-floors";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

it("retires a local invitation on the existing room interval even with no sessions", () => {
  const room = new OfficeRoom();
  room.setPatchRate(null);
  const intervals = vi.spyOn(room.clock, "setInterval");
  try {
    room.onCreate();
    const now = Date.now();
    const local = container.mockCalendar;
    const invite = local.createMeeting({ title: "Idle", startsInMinutes: 0, durationMinutes: 1 }, now);
    expect(intervals).toHaveBeenCalledOnce();
    const tick = intervals.mock.calls[0][0];
    const clock = vi.spyOn(Date, "now").mockReturnValue(invite.endTime - 1);
    tick();
    expect(local.activeMeetings(now)).toContain(invite);
    clock.mockReturnValue(invite.endTime);
    tick();
    expect(local.activeMeetings(now)).not.toContain(invite);
  } finally {
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
    vi.restoreAllMocks();
  }
});

const profile = { name: "Example", department: "Design", avatarId: "ruby" };
const meeting = (roomName: string): MeetingInfo => ({
  id: "test-meeting", title: "Discussion", startTime: Date.now() - 30_000,
  endTime: Date.now() + 60_000, participantIds: [], roomName,
});

describe("office admission, crossings and explicit seating", () => {
  let room: OfficeRoom;
  let plan: Building;
  let lobby: Floor;
  let middle: Floor;
  let main: Floor;

  beforeEach(() => {
    room = new OfficeRoom();
    room.autoDispose = false;
    room.setPatchRate(null);
    room["wireServiceListeners"]();
    // Skip only Colyseus frame encoding for repository notifications.
    vi.spyOn(room, "broadcast").mockImplementation(() => {});
    plan = structuredClone(buildDefaultBuilding());
    [lobby, middle, main] = plan.floors;
  });

  afterEach(() => {
    for (const client of room.clients) room.onLeave(client);
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
    container.events.tick(Date.now() + 120_000);
    vi.restoreAllMocks();
  });

  function activate(building: Building) {
    const active = { ...container.layouts.active, building };
    vi.spyOn(container.layouts, "active", "get").mockReturnValue(active);
    room["layout"] = { ...indexFloors(building), revision: active.revision };
    room["refreshEventFloors"](Date.now());
  }

  function socket(sessionId: string) {
    const send = vi.fn();
    const client = { sessionId, send } as unknown as Client;
    room.clients.push(client);
    return { client, send };
  }

  async function join(id = "player") {
    const { client, send } = socket(id);
    await room.onJoin(client, profile);
    room.clock.tick();
    expect(send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({ confirmsMeetingSeats: true }));
    const welcome: WelcomePayload = send.mock.calls.find(([type]) => type === S2C.WELCOME)![1];
    send.mockClear();
    return { client, send, welcome, snap: room["players"].get(id)! };
  }

  function occupy(floor: Floor, pos: TilePos, id = "ambient") {
    const other: PlayerSnapshot = {
      sessionId: id, userId: id, name: "NPC", avatarId: "ruby", department: "Design",
      dir: "up", presence: PresenceState.AVAILABLE, source: "SYSTEM", isNpc: true,
      floorId: floor.id, x: pos.x, y: pos.y,
    };
    room["players"].set(id, other);
  }

  /** Leave only the spawn component and a tempting empty tile behind a wall. */
  function singleTile(floor: Floor, tile: TilePos) {
    floor.solid = floor.solid.map(row => row.map(() => true));
    floor.spawn = { ...tile };
    floor.solid[tile.y][tile.x] = false;
    floor.solid[tile.y][tile.x + 2] = false;
  }

  it("uses the latest entrance after async profile storage, without reseating existing users", async () => {
    const first = await join("first");
    const initial = { ...first.snap };
    const next = socket("second");
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const save = vi.spyOn(container.users, "save").mockImplementationOnce(async user => {
      await wait;
      return user;
    });
    const pending = room.onJoin(next.client, profile);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    activate({ ...plan, entryFloorId: middle.id, arrivalPolicy: "reception-first" });
    release();
    await pending;
    room.clock.tick();
    expect(first.snap).toEqual(initial);
    expect(room["players"].get("second")).toMatchObject({ floorId: middle.id, ...middle.spawn });
    expect(next.send).toHaveBeenCalledWith(S2C.WELCOME, expect.objectContaining({ players: [] }));
    expect(first.send).not.toHaveBeenCalledWith(S2C.PLAYER_JOINED, expect.anything());
  });

  it("rejects a full entrance with no registration, false departure or welcome", async () => {
    singleTile(lobby, lobby.spawn);
    activate({ ...plan, entryFloorId: lobby.id });
    const observer = await join();
    const next = socket("next");
    await expect(room.onJoin(next.client, profile)).rejects.toMatchObject({
      code: ErrorCode.APPLICATION_ERROR, message: expect.stringContaining("entrance"),
    });
    room.onLeave(next.client);
    room.clock.tick();
    expect(room["players"].has("next")).toBe(false);
    expect(room["homeSeat"].has("next")).toBe(false);
    expect(container.presence.getPresence("next")).toBeFalsy();
    expect(next.send).not.toHaveBeenCalled();
    expect(observer.send).not.toHaveBeenCalled();
  });

  it.each(["full", "missing", "invalid"])("corrects a predicted step when the landing is %s", async mode => {
    const lift = main.portals[0];
    const target = { x: lift.toX, y: lift.toY };
    if (mode === "full") {
      singleTile(middle, target);
      occupy(middle, target);
    } else if (mode === "missing") {
      lift.toFloorId = "gone";
    } else {
      middle.solid[target.y][target.x] = true;
    }
    activate(plan);
    const observer = await join("observer");
    const rider = await join();
    observer.send.mockClear();
    const start = { x: lift.x - 1, y: lift.y };
    Object.assign(rider.snap, start);
    const before = { ...rider.snap };
    room["handleMove"](rider.client, { x: lift.x, y: lift.y, dir: "right", moving: true });
    expect(rider.snap).toEqual(before);
    expect(rider.send).toHaveBeenCalledWith(S2C.PLAYER_TELEPORTED, { sessionId: "player", ...start });
    expect(rider.send).toHaveBeenCalledWith(S2C.TOAST, {
      kind: "info", purpose: "action-result", message: "That landing is full or unavailable. Please try again.",
    });
    expect(rider.send).not.toHaveBeenCalledWith(S2C.FLOOR_CHANGED, expect.anything());
    expect(observer.send).not.toHaveBeenCalled();
    if (mode === "full") {
      room["players"].delete("ambient");
      room["handleMove"](rider.client, { x: lift.x, y: lift.y, dir: "right", moving: true });
      expect(rider.snap).toMatchObject({ floorId: middle.id, ...target });
      expect(observer.send).toHaveBeenCalledWith(S2C.PLAYER_LEFT, { sessionId: "player" });
    }
  });

  it("routes around an occupied landing by path and performs just one floor change", async () => {
    activate(plan);
    const lift = main.portals[0];
    const target = { x: lift.toX, y: lift.toY };
    occupy(middle, target);
    const { client, snap, send } = await join();
    Object.assign(snap, { x: lift.x - 1, y: lift.y });
    room["handleMove"](client, { x: lift.x, y: lift.y, dir: "right", moving: true });
    expect(snap.floorId).toBe(middle.id);
    expect(Math.abs(snap.x - target.x) + Math.abs(snap.y - target.y)).toBe(1);
    expect(new FloorNavigation(middle).canStand(snap.x, snap.y)).toBe(true);
    expect(send.mock.calls.filter(([type]) => type === S2C.FLOOR_CHANGED)).toHaveLength(1);
  });

  it.each(["leave", "same", "empty", "replacement"] as const)(
    "keeps an accepted seat through a calendar outage, then reconciles %s without automatic movement",
    async result => {
      activate(plan);
      const invite = meeting("Cabin NW");
      const request = { meetingId: invite.id, roomName: invite.roomName };
      const prior = container.calendar.readCurrentMeeting;
      let available = true;
      let current: MeetingInfo | null = invite;
      container.calendar.readCurrentMeeting = () => available
        ? { meeting: current, freshness: "fresh" }
        : { meeting: null, freshness: "unknown" };
      try {
        const { client, snap, send } = await join();
        const home = { floorId: snap.floorId, x: snap.x, y: snap.y };
        room["handleJoinMeeting"](client, request);
        const seat = { floorId: snap.floorId, x: snap.x, y: snap.y };
        const held = () => room["meetingSlots"].spaceFor(client.sessionId);
        expect(held()).toBe(invite.id);
        expect(seat.floorId).toBe(middle.id);
        send.mockClear();

        available = false;
        const tick = () => container.presence.tick(Date.now());
        tick();
        tick();
        const messages = (kind: string) => send.mock.calls.filter(([key]) => key === kind).map(([, data]) => data);
        const uncertain = { meetingId: invite.id, unconfirmed: true };
        expect(messages(S2C.MEETING_ENDED)).toEqual([uncertain]);
        expect(held()).toBe(invite.id);
        expect(snap).toMatchObject(seat);
        expect(container.presence.meetingForJoin(client.sessionId, request, Date.now())).toBeNull();
        expect(messages(S2C.FLOOR_CHANGED)).toHaveLength(0);
        if (result === "leave") {
          room["handleLeaveMeeting"](client, invite.id);
          expect(messages(S2C.MEETING_SEAT)).toEqual([{ meetingId: invite.id, joined: false }]);
          expect(held()).toBeUndefined();
          expect(snap).toMatchObject(home);
          send.mockClear();
          room["handleJoinMeeting"](client, request);
          expect(held()).toBeUndefined();
        }
        if (result === "empty") current = null;
        if (result === "replacement") current = { ...invite, id: "next", roomName: "Meeting Room A" };
        available = true;
        tick();
        tick();
        if (result === "empty") {
          expect(messages(S2C.MEETING_ENDED)).toEqual([uncertain, { meetingId: invite.id }]);
          expect(messages(S2C.MEETING_STARTED)).toHaveLength(0);
        } else {
          expect(messages(S2C.MEETING_STARTED)).toEqual([{ meeting: current }]);
        }
        expect(held()).toBe(result === "same" ? invite.id : undefined);
        expect(snap).toMatchObject(result === "leave" ? home : seat);
        expect(messages(S2C.MEETING_SEAT)).toHaveLength(0);
        expect(messages(S2C.PLAYER_TELEPORTED)).toHaveLength(0);
        expect(messages(S2C.FLOOR_CHANGED)).toHaveLength(0);
      } finally {
        if (prior) container.calendar.readCurrentMeeting = prior;
        else delete container.calendar.readCurrentMeeting;
      }
    },
  );

  it("projects only the invited reader and rechecks the room even without a connected calendar", async () => {
    activate(plan);
    const userId = "selected";
    vi.spyOn(container.auth, "authenticate").mockResolvedValueOnce({
      userId, name: "Selected", department: "Design", avatarId: "ruby",
    });
    const now = Date.now();
    const destination = { roomName: "Cabin NW", roomFloorId: middle.id };
    const invite = container.mockCalendar.createMeeting({
      ...destination, title: "Local planning", startTime: now, durationMinutes: 1,
      participantIds: [userId, "organizer"], audience: { kind: "office-selected", count: 2 },
    }, now);
    try {
      const { client, welcome, send, snap } = await join();
      const view = { ...invite, participantIds: [userId] };
      expect(welcome.meeting).toEqual(view);
      expect(container.calendar.getUpcomingMeetings(userId, now - 1)).toContainEqual(view);
      expect(container.mockCalendar.getCurrentMeeting(userId, now)?.participantIds).toEqual([userId, "organizer"]);
      const initial = { ...snap };
      const changed = structuredClone(plan);
      changed.floors[1].anchors[destination.roomName] = [];
      activate(changed);
      room["handleJoinMeeting"](client, { ...destination, meetingId: invite.id });
      expect(snap).toEqual(initial);
      expect(send).not.toHaveBeenCalledWith(S2C.MEETING_SEAT, expect.anything());
      expect(send).toHaveBeenCalledWith(S2C.MEETING_STARTED, {
        meeting: { ...view, roomName: "", roomFloorId: undefined },
      });
    } finally {
      container.mockCalendar.expire(invite.endTime);
    }
  });

  it("seats only the selected identity when a personal invitation is visible to both", async () => {
    activate(plan);
    const local = new MockCalendarAdapter();
    const destination = { roomName: "Cabin NW", roomFloorId: middle.id };
    const invite = local.createMeeting({
      ...destination, title: "Office planning", startsInMinutes: 0, durationMinutes: 1,
      participantIds: ["A", "organizer"],
      audience: { kind: "office-selected", count: 2 },
    }, Date.now());
    const personal = (userId: string): MeetingInfo => ({
      ...meeting(destination.roomName), ...destination, title: "Personal event",
      participantIds: [userId], audience: { kind: "personal-calendar" },
      meetLink: "https://example.invalid/meet",
    });
    const combined = new CompositeCalendarAdapter({
      getCurrentMeeting: personal,
      getUpcomingMeetings: () => [],
      readCurrentMeeting: id => ({ meeting: personal(id), freshness: "fresh" }),
    }, local, container.meetingRooms);
    const prior = container.calendar.readCurrentMeeting;
    container.calendar.readCurrentMeeting = combined.readCurrentMeeting.bind(combined);
    const auth = vi.spyOn(container.auth, "authenticate");
    const connect = (userId: string) => {
      auth.mockResolvedValueOnce({ userId, name: userId, department: "Design", avatarId: "ruby" });
      return join("session-" + userId);
    };
    try {
      const a = await connect("A");
      const b = await connect("B");
      const selected = a.welcome.meeting!;
      const imported = b.welcome.meeting!;
      expect(selected).toEqual({ ...invite, id: expect.any(String), participantIds: ["A"] });
      expect(imported).toMatchObject({ participantIds: ["B"], roomName: "", title: "Personal event" });
      expect(imported).not.toHaveProperty("roomFloorId");
      expect(imported.id).not.toBe(selected.id);
      const home = { floorId: b.snap.floorId, x: b.snap.x, y: b.snap.y };
      container.presence.tick(Date.now());
      for (const { client, send } of [a, b]) {
        expect(container.presence.getPresence(client.sessionId)?.state).toBe(PresenceState.IN_MEETING);
        expect(send).not.toHaveBeenCalledWith(S2C.MEETING_SEAT, expect.anything());
        expect(send).not.toHaveBeenCalledWith(S2C.FLOOR_CHANGED, expect.anything());
      }

      const click = { ...destination, meetingId: selected.id };
      room["handleJoinMeeting"](b.client, click);
      room["handleJoinMeeting"](b.client, { ...click, meetingId: imported.id });
      expect(b.snap).toMatchObject(home);
      expect(b.send).not.toHaveBeenCalledWith(S2C.MEETING_SEAT, expect.anything());
      room["handleJoinMeeting"](a.client, click);
      expect(a.snap.floorId).toBe(middle.id);
      expect(a.send).toHaveBeenCalledWith(S2C.MEETING_SEAT, { meetingId: selected.id, joined: true });
      expect(room["meetingSlots"].spaceFor(b.client.sessionId)).toBeUndefined();
    } finally {
      if (prior) container.calendar.readCurrentMeeting = prior;
      else delete container.calendar.readCurrentMeeting;
    }
  });

  it.each([true, false])(
    "confirms a local meeting end during a Google outage without moving the player (joined=%s)",
    async joined => {
      activate(plan);
      const local = new MockCalendarAdapter();
      const invite = local.createMeeting({
        title: "Local planning", startsInMinutes: 0, durationMinutes: 1, roomName: "Cabin NW",
      }, Date.now() - 1000);
      let outage = false;
      const combined = new CompositeCalendarAdapter({
        getCurrentMeeting: () => null,
        getUpcomingMeetings: () => [],
        readCurrentMeeting: () => ({ meeting: null, freshness: outage ? "unknown" : "fresh" }),
      }, local, container.meetingRooms);
      const prior = container.calendar.readCurrentMeeting;
      container.calendar.readCurrentMeeting = combined.readCurrentMeeting.bind(combined);
      try {
        const { client, snap, send, welcome } = await join();
        const request = { meetingId: welcome.meeting!.id, roomName: invite.roomName, roomFloorId: middle.id };
        if (joined) room["handleJoinMeeting"](client, request);
        const position = { floorId: snap.floorId, x: snap.x, y: snap.y };
        const held = () => room["meetingSlots"].spaceFor(client.sessionId);
        send.mockClear();
        outage = true;
        container.presence.tick(invite.endTime - 1);
        expect(held()).toBe(joined ? request.meetingId : undefined);
        expect(container.presence.meetingForJoin(client.sessionId, request, invite.endTime - 1)).toEqual(welcome.meeting);
        expect(send).not.toHaveBeenCalledWith(S2C.MEETING_ENDED, expect.anything());

        local.expire(invite.endTime);
        container.presence.tick(invite.endTime);
        local.expire(invite.endTime + 1);
        container.presence.tick(invite.endTime + 1);
        container.presence.tick(invite.endTime - 1);
        expect(send.mock.calls.filter(([kind]) => kind === S2C.MEETING_ENDED)).toEqual([
          [S2C.MEETING_ENDED, { meetingId: request.meetingId }],
        ]);
        expect(held()).toBeUndefined();
        expect(container.presence.meetingForJoin(client.sessionId, request, invite.endTime)).toBeNull();
        expect(snap).toMatchObject({ ...position, presence: PresenceState.UNKNOWN, source: "SYSTEM" });
        for (const message of [S2C.MEETING_STARTED, S2C.MEETING_SEAT, S2C.PLAYER_TELEPORTED, S2C.FLOOR_CHANGED]) {
          expect(send).not.toHaveBeenCalledWith(message, expect.anything());
        }
      } finally {
        if (prior) container.calendar.readCurrentMeeting = prior;
        else delete container.calendar.readCurrentMeeting;
      }
    },
  );

  it.each(["Join", "Leave", "ID-less Leave"] as const)(
    "rejects a delayed %s when another calendar reuses the same ID, room and floor",
    async delayed => {
      activate(plan);
      const local = new MockCalendarAdapter();
      const second = local.createMeeting({
        title: "Second", startsInMinutes: 0, durationMinutes: 2, roomName: "Cabin NW", roomFloorId: middle.id,
      }, Date.now() - 1000);
      const first = { ...second, title: "First" };
      // Two successive trusted office sources can still overlap during a
      // handoff. A personal calendar is never allowed to supply either room.
      let current: MeetingInfo | null = first;
      const firstOrigin = Symbol(), secondOrigin = Symbol();
      const combined = new CompositeCalendarAdapter(null, {
        getCurrentMeeting: () => current ?? second,
        getUpcomingMeetings: () => [],
        readCurrentMeeting: () => ({
          meeting: current ?? second, freshness: current ? "fresh" : "unknown",
          origin: current ? firstOrigin : secondOrigin,
        }),
      }, container.meetingRooms);
      const prior = container.calendar.readCurrentMeeting;
      container.calendar.readCurrentMeeting = combined.readCurrentMeeting.bind(combined);
      try {
        const { client, snap, send, welcome } = await join();
        const store = new Store(client.sessionId);
        store.welcome(welcome);
        const position = () => ({ floorId: snap.floorId, x: snap.x, y: snap.y });
        const home = position();
        const held = () => room["meetingSlots"].spaceFor(client.sessionId);
        const mark = vi.spyOn(container.presence, "markMeetingJoined");
        const click = () => {
          const { id: meetingId, roomName, roomFloorId } = store.get().myMeeting!;
          return { meetingId, roomName, roomFloorId };
        };
        // Hold just the private server-to-client messages until delivery.
        const deliver = () => {
          for (const [type, data] of send.mock.calls) {
            if (type === S2C.MEETING_STARTED) store.setMeeting(data.meeting);
            if (type === S2C.MEETING_ENDED) store.clearMeeting(data.meetingId, data.unconfirmed);
            if (type === S2C.MEETING_SEAT) store.setMeetingSeat(data.meetingId, data.joined);
          }
          send.mockClear();
        };
        const old = click();
        if (delayed !== "Join") {
          room["handleJoinMeeting"](client, old);
          deliver();
          expect(store.get().joinedMeetingId).toBe(old.meetingId);
        }
        current = null;
        container.presence.tick(Date.now());
        expect(held()).toBeUndefined();
        expect(store.get().myMeeting?.title).toBe("First");
        const leave = store.get().joinedMeetingId;
        if (delayed === "Join") {
          room["handleJoinMeeting"](client, click());
          expect(position()).toEqual(home);
          expect(mark).not.toHaveBeenCalled();
          expect(held()).toBeUndefined();
          expect(snap.presence).toBe(PresenceState.UNKNOWN);
        }
        deliver();
        expect(store.get().myMeeting?.title).toBe("Second");
        expect(store.get().joinedMeeting).toBe(false);
        const next = click();
        room["handleJoinMeeting"](client, next);
        deliver();
        expect(store.get().joinedMeetingId).toBe(next.meetingId);
        const seated = position();
        expect(seated.floorId).toBe(middle.id);
        if (delayed !== "Join") {
          room["handleLeaveMeeting"](client, delayed === "Leave" ? leave! : undefined);
          expect(held()).toBe(next.meetingId);
          expect(position()).toEqual(seated);
          expect(send).not.toHaveBeenCalled();
        }
        expect(next.meetingId).not.toBe(old.meetingId);
        room["handleLeaveMeeting"](client, next.meetingId);
        deliver();
        expect(position()).toEqual(home);
        expect(store.get().joinedMeeting).toBe(false);
      } finally {
        if (prior) container.calendar.readCurrentMeeting = prior;
        else delete container.calendar.readCurrentMeeting;
      }
    },
  );

  it("confirms the seat before a same-tick calendar failure withdraws the offer", async () => {
    activate(plan);
    const current = meeting("Cabin NW");
    const prior = container.calendar.readCurrentMeeting;
    container.calendar.readCurrentMeeting = () => room["meetingSlots"].spaceFor("player")
      ? { meeting: null, freshness: "unknown" }
      : { meeting: current, freshness: "fresh" };
    try {
      const { client, send } = await join();
      room["handleJoinMeeting"](client, { meetingId: current.id, roomName: current.roomName });
      expect(send.mock.calls.filter(([kind]) => kind === S2C.MEETING_SEAT || kind === S2C.MEETING_ENDED)).toEqual([
        [S2C.MEETING_SEAT, { meetingId: current.id, joined: true }],
        [S2C.MEETING_ENDED, { meetingId: current.id, unconfirmed: true }],
      ]);
      expect(room["meetingSlots"].spaceFor(client.sessionId)).toBe(current.id);
    } finally {
      if (prior) container.calendar.readCurrentMeeting = prior;
      else delete container.calendar.readCurrentMeeting;
    }
  });

  it("keeps the original home floor, rechecks a claimed seat and ignores a stale Leave", async () => {
    activate(plan);
    const current = meeting("Cabin NW");
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue(current);
    const { client, snap, send } = await join();
    const original = { x: snap.x, y: snap.y };
    room["handleJoinMeeting"](client, { meetingId: current.id });
    expect(snap.floorId).toBe(middle.id);
    expect(send).toHaveBeenCalledWith(S2C.MEETING_SEAT, { meetingId: current.id, joined: true });
    activate({ ...plan, entryFloorId: lobby.id });
    occupy(main, original);
    room["handleLeaveMeeting"](client, "previous");
    expect(snap.floorId).toBe(middle.id);
    room["handleLeaveMeeting"](client, current.id);
    expect(send).toHaveBeenCalledWith(S2C.MEETING_SEAT, { meetingId: current.id, joined: false });
    expect(snap.floorId).toBe(main.id);
    expect(snap).not.toMatchObject(original);
    expect(new FloorNavigation(main).canStand(snap.x, snap.y)).toBe(true);
    expect(room["homeSeat"].get(client.sessionId)).toEqual({ floorId: main.id, ...original });
  });

  it("rejects delayed Join across same-ID floor changes and keeps a confirmed seat until Leave", async () => {
    const roomName = "Atlas";
    for (const [floor, old] of [[middle, "Cabin NW"], [main, "Meeting Room A"]] as const) {
      floor.areas.find(a => a.name === old)!.name = roomName;
      floor.anchors[roomName] = floor.anchors[old];
      delete floor.anchors[old];
    }
    activate(plan);
    let current: MeetingInfo = { ...meeting(roomName), roomFloorId: middle.id };
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockImplementation(() => current);
    const { client, snap, send } = await join();
    const original = { ...snap };
    const meetingId = current.id;
    const before = { meetingId, roomName, roomFloorId: middle.id };
    const after = { ...before, roomFloorId: main.id };
    const mark = vi.spyOn(container.presence, "markMeetingJoined");

    // The old location was offered at WELCOME. The adapter changed just
    // before the click, while the next presence tick is still pending.
    current = { ...current, roomFloorId: main.id };
    room["handleJoinMeeting"](client, before);
    expect(send).toHaveBeenCalledWith(S2C.MEETING_STARTED, { meeting: current });
    expect(send).toHaveBeenCalledWith(S2C.TOAST, expect.objectContaining({ purpose: "action-result" }));
    container.presence.tick(Date.now());
    for (const stale of [before, { meetingId }, { meetingId, roomName }, { ...after, roomName: "Old" }]) {
      room["handleJoinMeeting"](client, stale);
    }
    expect(send.mock.calls.filter(([type]) => type === S2C.MEETING_STARTED)).toHaveLength(1);
    expect(send).not.toHaveBeenCalledWith(S2C.MEETING_SEAT, expect.anything());
    expect(send).not.toHaveBeenCalledWith(S2C.PLAYER_TELEPORTED, expect.anything());
    expect(snap).toEqual(original);
    expect(snap.presence).toBe(PresenceState.AVAILABLE);
    expect(mark).not.toHaveBeenCalled();
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBeUndefined();

    room["handleJoinMeeting"](client, after);
    expect(mark).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(S2C.MEETING_SEAT, { meetingId, joined: true });
    expect(snap).toMatchObject({ floorId: main.id, ...main.anchors[roomName][0] });
    const seated = { ...snap };
    send.mockClear();
    current = { ...current, roomFloorId: middle.id };
    container.presence.tick(Date.now());
    room["handleJoinMeeting"](client, before); // duplicate, already seated
    expect(send.mock.calls).toEqual([[S2C.MEETING_STARTED, { meeting: current }]]);
    send.mockClear();
    current = { ...current, roomName: "", roomFloorId: undefined };
    container.presence.tick(Date.now());
    expect(send.mock.calls).toEqual([[S2C.MEETING_STARTED, { meeting: current }]]);
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBe(meetingId);
    expect(snap).toEqual(seated);
    room["handleLeaveMeeting"](client, meetingId);
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBeUndefined();
    expect(send).toHaveBeenCalledWith(S2C.MEETING_SEAT, { meetingId, joined: false });
    expect(snap).toMatchObject({ floorId: main.id, x: original.x, y: original.y });
  });

  it.each(["gap", "overlap"])("leaves the avatar in place when a retired ID returns after a %s", async mode => {
    const first = { ...meeting("Cabin NW"), roomFloorId: middle.id };
    const later = { ...first, roomName: "Meeting Room A", roomFloorId: main.id };
    let current: MeetingInfo | null = first;
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockImplementation(() => current);
    const { client, snap, send } = await join();
    const initial = { ...snap };
    const legacy = { meetingId: first.id };
    const stale = { ...legacy, roomName: first.roomName, roomFloorId: first.roomFloorId };
    current = mode === "gap" ? null : { ...first, id: "intervening", startTime: Date.now() };
    container.presence.tick(Date.now());
    current = later;
    container.presence.tick(Date.now());
    expect(send).toHaveBeenCalledWith(S2C.MEETING_STARTED, { meeting: current });
    send.mockClear();
    for (const request of [legacy, stale]) room["handleJoinMeeting"](client, request);
    expect(send.mock.calls.map(([type]) => type)).toEqual([S2C.TOAST, S2C.TOAST]);
    expect(snap).toEqual(initial);
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBeUndefined();

    room["handleJoinMeeting"](client, { ...legacy, roomName: later.roomName, roomFloorId: later.roomFloorId });
    expect(send).toHaveBeenCalledWith(S2C.MEETING_SEAT, { meetingId: later.id, joined: true });
    const held = { ...snap };
    send.mockClear();
    for (const request of [legacy, stale]) room["handleJoinMeeting"](client, request);
    expect(snap).toEqual(held);
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBe(later.id);
    expect(send).not.toHaveBeenCalled();
  });

  it("retires A on a direct A to B calendar transition and ignores delayed Leave(A)", async () => {
    const a = meeting("Cabin NW");
    const b = { ...meeting("Meeting Room A"), roomFloorId: main.id, id: "next", startTime: a.endTime, endTime: a.endTime + 60_000 };
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockImplementation((_user, now) =>
      now < b.startTime ? a : b,
    );
    const { client, snap, send } = await join();
    room["handleJoinMeeting"](client, { meetingId: a.id });
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBe(a.id);
    expect(snap.floorId).toBe(middle.id);
    const seated = { ...snap };
    send.mockClear();
    container.presence.tick(b.startTime);
    expect(send).toHaveBeenCalledWith(S2C.MEETING_STARTED, { meeting: b });
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBeUndefined();
    expect(snap).toEqual(seated);
    send.mockClear();
    room["handleLeaveMeeting"](client, a.id);
    expect(snap).toEqual(seated);
    expect(send).not.toHaveBeenCalled();
  });

  it("releases a meeting seat even if the former home floor has gone", async () => {
    const current = meeting("Cabin NW");
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue(current);
    const { client, snap, send } = await join();
    room["handleJoinMeeting"](client, { meetingId: current.id });
    activate({ ...plan, floors: [lobby, middle], entryFloorId: lobby.id });
    const before = { ...snap };
    send.mockClear();
    room["handleLeaveMeeting"](client); // legacy payload
    expect(snap).toEqual(before);
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBeUndefined();
    expect(send).toHaveBeenCalledWith(S2C.TOAST, expect.anything());
    expect(send).not.toHaveBeenCalledWith(S2C.FLOOR_CHANGED, expect.anything());
  });

  it.each([
    ["Cabin NW", "floor-2"], ["Cabin NW", "removed"], ["Coffee Area", "floor-2"],
  ])("never seats an invitation for %s on the wrong floor or in another kind of area (%s)", async (name, roomFloorId) => {
    const current = { ...meeting(name), roomFloorId };
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue(current);
    const { client, snap, send } = await join();
    const before = { ...snap };
    room["handleJoinMeeting"](client, { meetingId: current.id });
    expect(snap).toEqual(before);
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBeUndefined();
    expect(send.mock.calls.map(([type]) => type)).toEqual([S2C.TOAST]);
  });

  it.each(["Meeting Room A", "removed room"])("does not join an unavailable meeting in %s", async name => {
    const current = meeting(name);
    vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue(current);
    const { client, snap, send } = await join();
    const mark = vi.spyOn(container.presence, "markMeetingJoined");
    main.anchors["Meeting Room A"].forEach((p, i) => occupy(main, p, "chair" + i));
    const before = { ...snap };
    room["handleJoinMeeting"](client, { meetingId: current.id });
    expect(snap).toEqual(before);
    expect(mark).not.toHaveBeenCalled();
    expect(room["meetingSlots"].spaceFor(client.sessionId)).toBeUndefined();
    expect(send.mock.calls.map(([type]) => type)).toEqual([S2C.TOAST]);
  });

  it.each(SOCIAL_EVENT_TYPES)("announces %s once on the event floor and preserves title text", async type => {
    const local = await join("local");
    activate({ ...plan, entryFloorId: middle.id });
    const other = await join("other");
    expect(local.snap.floorId).toBe(main.id);
    expect(other.snap.floorId).toBe(middle.id);
    const before = [{ ...local.snap }, { ...other.snap }];
    local.send.mockClear();
    other.send.mockClear();

    const title = "☕ Design <team> & guests!";
    const event = container.events.createEvent(type, title, 1, Date.now());
    expect(local.send.mock.calls).toEqual([
      [S2C.EVENT_CREATED, { event }],
      [S2C.TOAST, { kind: "event", eventType: type, message: `${title} started — join in the ${event.areaName}!` }],
    ]);
    expect(other.send).not.toHaveBeenCalled();
    expect([local.snap, other.snap]).toEqual(before);
    expect(event.participantIds).toEqual([]);
  });

  it("does not join a full or off-floor event, then accepts the first newly vacant seat", async () => {
    const { client, snap, send } = await join();
    const seats = main.anchors["Coffee Area"];
    seats.forEach((p, i) => occupy(main, p, "chair" + i));
    const event = container.events.createEvent("COFFEE_BREAK", "Test", 1, Date.now());
    const payload = { eventId: event.id };
    send.mockClear();
    const before = { ...snap };
    room["handleJoinEvent"](client, payload);
    expect(snap).toEqual(before);
    expect(event.participantIds).toEqual([]);
    expect(send.mock.calls).toEqual([[S2C.TOAST, {
      kind: "info", purpose: "action-result", eventId: event.id, message: "This event has no free seats. Please try again.",
    }]]);
    room["players"].delete("chair1");
    snap.floorId = middle.id;
    const otherFloor = { ...snap };
    room["handleJoinEvent"](client, payload);
    expect(snap).toEqual(otherFloor);
    expect(event.participantIds).toEqual([]);
    snap.floorId = main.id;
    room["handleJoinEvent"](client, payload);
    expect(event.participantIds).toEqual([client.sessionId]);
    expect(snap).toMatchObject(seats[1]);
    expect(snap.presence).toBe(PresenceState.BREAK);
    expect(send.mock.calls.filter(([type]) => type === S2C.TOAST)).toHaveLength(1);
  });

  it.each(["ordinary", "focus", "calendar"])("leaves exactly once after a lift crossing with %s precedence", async mode => {
    const home = await join("home");
    const member = await join("member");
    activate({ ...plan, entryFloorId: middle.id });
    const away = await join("away");
    const event = container.events.createEvent("COFFEE_BREAK", "Coffee", 1, Date.now());
    const payload = { eventId: event.id };
    room["handleJoinEvent"](member.client, payload);
    expect(member.snap.source).toBe("EVENT");
    if (mode === "focus") room["handleSetStatus"](member.client, { state: "FOCUS" });
    if (mode === "calendar") {
      vi.spyOn(container.mockCalendar, "getCurrentMeeting").mockReturnValue({
        ...meeting("Cabin NW"), participantIds: [member.snap.userId],
      });
      container.presence.tick(Date.now());
    }
    const lift = main.portals[0];
    Object.assign(member.snap, { x: lift.x - 1, y: lift.y });
    room["handleMove"](member.client, { x: lift.x, y: lift.y, dir: "right", moving: true });
    const crossing = member.send.mock.calls.find(([type]) => type === S2C.FLOOR_CHANGED)![1];
    expect(crossing).toMatchObject({ selfFloorId: middle.id, events: [] });
    expect(crossing.joinedEvents).toEqual([{ id: event.id, title: event.title }]);
    expect(event.participantIds).toEqual(["member"]);
    const position = { floorId: member.snap.floorId, x: member.snap.x, y: member.snap.y };
    const before = { ...member.snap };
    home.send.mockClear();
    member.send.mockClear();
    const activity = vi.spyOn(container.presence, "activity");
    room["handleLeaveEvent"](away.client, payload);
    room["handleLeaveEvent"](member.client, payload);
    room["handleLeaveEvent"](member.client, payload);
    expect(activity).toHaveBeenCalledTimes(1);
    expect(event.participantIds).toEqual([]);
    expect(home.send.mock.calls).toEqual([[S2C.EVENT_UPDATED, { event }]]);
    expect(member.send.mock.calls.filter(([type]) => type === S2C.JOINED_EVENTS))
      .toEqual([[S2C.JOINED_EVENTS, { sessionId: "member", joinedEvents: [] }]]);
    expect(away.send.mock.calls.some(([type]) => [S2C.EVENT_CREATED, S2C.EVENT_UPDATED, S2C.EVENT_ENDED,
      S2C.JOINED_EVENTS, S2C.TOAST].includes(type))).toBe(false);
    expect(member.snap).toMatchObject(position);
    if (mode === "ordinary") {
      expect(member.snap).toMatchObject({ presence: PresenceState.AVAILABLE, source: "SYSTEM" });
      expect(member.send.mock.calls.filter(([type]) => type === S2C.PRESENCE)).toHaveLength(1);
    } else {
      expect(before.source).toBe(mode === "calendar" ? "CALENDAR" : "MANUAL");
      expect(member.snap).toEqual(before);
      expect(member.send).not.toHaveBeenCalledWith(S2C.PRESENCE, expect.anything());
    }
  });

  it("keeps a private Leave through a routing withdrawal and clears it on real off-floor expiry", async () => {
    const member = await join("member");
    const peer = await join("peer");
    const first = container.events.createEvent("TEAM_GATHERING", "First", 1, Date.now());
    const second = container.events.createEvent("TEAM_GATHERING", "Second", 2, Date.now());
    for (const e of [first, second]) room["handleJoinEvent"](member.client, { eventId: e.id });
    const next = { ...main, anchors: { ...main.anchors } };
    delete next.anchors.Lounge;
    const position = { ...member.snap };
    member.send.mockClear();
    peer.send.mockClear();
    activate({ ...plan, floors: [lobby, middle, next] });
    const privateViews = () => member.send.mock.calls.filter(([type]) => type === S2C.JOINED_EVENTS)
      .map(([, payload]) => payload.joinedEvents);
    const cards = [first, second].map(({ id, title }) => ({ id, title }));
    expect(privateViews()).toEqual([cards]);
    expect(member.send.mock.calls.filter(([type]) => type === S2C.EVENT_ENDED)).toHaveLength(2);
    expect(member.snap).toEqual(position);
    expect(container.events.isInActiveEvent("member", Date.now())).toBe(true);
    container.events.tick(first.endTime);
    expect(privateViews()).toEqual([cards, [cards[1]]]);
    expect(member.snap.source).toBe("EVENT");
    container.events.tick(second.endTime);
    expect(privateViews()).toEqual([cards, [cards[1]], []]);
    expect(member.snap.source).toBe("SYSTEM");
    expect(peer.send).not.toHaveBeenCalledWith(S2C.JOINED_EVENTS, expect.anything());
    expect(member.send).not.toHaveBeenCalledWith(S2C.PLAYER_TELEPORTED, expect.anything());
  });

  it("refreshes active event routes when an area moves or its floor disappears", async () => {
    const old = await join("old");
    activate({ ...plan, entryFloorId: middle.id });
    const next = await join("next");
    const event = container.events.createEvent("COFFEE_BREAK", "Test", 1, Date.now());
    const before = room.listPlayers();
    expect(room["eventFloor"].get(event.id)).toBe(main.id);
    old.send.mockClear();
    next.send.mockClear();

    const withoutCoffee = {
      ...main, areas: main.areas.filter(a => a.name !== event.areaName), anchors: { ...main.anchors },
    };
    delete withoutCoffee.anchors[event.areaName];
    activate({ ...plan, floors: [lobby, middle, withoutCoffee] });
    expect(old.send.mock.calls).toEqual([[S2C.EVENT_ENDED, { eventId: event.id }]]);
    expect(next.send.mock.calls).toEqual([[S2C.EVENT_CREATED, { event }]]);
    expect(room["eventFloor"].get(event.id)).toBe(middle.id);
    expect(event.participantIds).toEqual([]);
    expect(room.listPlayers()).toEqual(before);

    // Same assignment should not re-announce. Restoring the room and then
    // dropping its floor must invalidate the cache a second time.
    activate({ ...plan, floors: [lobby, middle, withoutCoffee] });
    expect(next.send).toHaveBeenCalledTimes(1);
    activate(plan);
    expect(room["eventFloor"].get(event.id)).toBe(main.id);
    room.onLeave(old.client);
    next.send.mockClear();
    activate({ ...plan, floors: [lobby, middle] });
    expect(next.send.mock.calls).toEqual([[S2C.EVENT_CREATED, { event }]]);
    expect(room["activeEventsOnFloor"](middle.id, Date.now())).toEqual([event]);
    room["handleJoinEvent"](next.client, { eventId: event.id });
    expect(event.participantIds).toEqual([next.client.sessionId]);
    expect(middle.anchors[event.areaName]).toContainEqual({ x: next.snap.x, y: next.snap.y });
  });

  it("drops unresolved invitations and restores them when a destination returns", async () => {
    const player = await join();
    const event = container.events.createEvent("TEAM_GATHERING", "Test", 1, Date.now());
    const empty = { ...main, anchors: { ...main.anchors } };
    delete empty.anchors[event.areaName];
    player.send.mockClear();
    activate({ ...plan, floors: [lobby, middle, empty] });
    expect(room["eventFloor"].has(event.id)).toBe(false);
    expect(player.send.mock.calls).toEqual([[S2C.EVENT_ENDED, { eventId: event.id }]]);
    room["handleJoinEvent"](player.client, { eventId: event.id });
    expect(event.participantIds).toEqual([]);
    activate(plan);
    expect(player.send).toHaveBeenCalledWith(S2C.EVENT_CREATED, { event });
  });

  it("keeps an opted-in player in place when the detected floor is full", async () => {
    singleTile(middle, middle.spawn);
    activate(plan);
    occupy(middle, middle.spawn);
    const { client, snap, send } = await join();
    const before = { ...snap };
    room["landOnDetectedFloor"](client, snap, middle);
    expect(snap).toEqual(before);
    expect(send.mock.calls).toEqual([[S2C.TOAST, { kind: "info", message: expect.stringContaining("detected floor") }]]);
  });
});
