import { ClientState, type Client } from "colyseus";
import { beforeAll, expect, it, vi } from "vitest";
import {
  PresenceState, S2C, floorFromWire, playerFromWire, presenceFromWire, welcomeFromWire,
  type BuildingUpdatedPayload, type FloorChangedPayload, type PlayerJoinedPayload,
  type MeetingEndedPayload, type MeetingStartedPayload, type PresencePayload, type WelcomePayload,
} from "@pixeloffice/shared";
import { container, initContainer } from "../container";
import { OfficeRoom } from "./office.room";

beforeAll(() => initContainer({}));

it("keeps unavailable presence neutral internally and readable across all legacy roster and delta messages", async () => {
  const prior = container.calendar.readCurrentMeeting;
  let unavailable = true;
  container.calendar.readCurrentMeeting = () => ({ meeting: null, freshness: unavailable ? "unknown" : "fresh" });
  const room = new OfficeRoom();
  room.setPatchRate(null);
  const join = async (sessionId: string) => {
    const send = vi.fn();
    const client = { sessionId, state: ClientState.JOINING, send } as unknown as Client;
    room.clients.push(client);
    await room.onJoin(client, { name: sessionId, department: "Engineering", avatarId: "ruby" });
    room.clock.tick();
    const latest = <T>(type: string): T => send.mock.calls.filter(([key]) => key === type).at(-1)![1];
    const count = (type: string) => send.mock.calls.filter(([key]) => key === type).length;
    return { client, latest, count, player: room["players"].get(sessionId)! };
  };
  const legacy = { presence: "AWAY", source: "SYSTEM", presenceUnavailable: true };
  try {
    room.onCreate();
    const a = await join("Example-A");
    const b = await join("Example-B");
    const welcome = b.latest<WelcomePayload>(S2C.WELCOME);
    expect(welcome.self).toMatchObject(legacy);
    expect(welcome.players.find(p => p.sessionId === a.client.sessionId)).toMatchObject(legacy);
    expect(welcomeFromWire(welcome).self.presence).toBe(PresenceState.UNKNOWN);
    expect(welcomeFromWire(welcome).players.find(p => !p.isNpc)?.presence).toBe(PresenceState.UNKNOWN);
    const joined = a.latest<PlayerJoinedPayload>(S2C.PLAYER_JOINED);
    expect(joined.player).toMatchObject(legacy);
    expect(playerFromWire(joined.player)).toEqual(b.player);
    expect(b.player).not.toHaveProperty("presenceUnavailable");
    expect(b.player.presence).toBe(PresenceState.UNKNOWN);

    room["notifyLayout"]();
    const publication = a.latest<BuildingUpdatedPayload>(S2C.BUILDING_UPDATED);
    expect(publication.floor?.players.find(p => !p.isNpc)).toMatchObject(legacy);
    expect(floorFromWire(publication.floor!).players.find(p => !p.isNpc)?.presence).toBe(PresenceState.UNKNOWN);

    const floor = a.player.floorId!;
    const other = container.layouts.active.building.floors.find(f => f.id !== floor)!;
    const { x, y } = a.player;
    room["changeFloor"](a.client, a.player, floor, other.id, 0, 0, "down");
    room["changeFloor"](a.client, a.player, other.id, floor, x, y, "down");
    expect(a.latest<FloorChangedPayload>(S2C.FLOOR_CHANGED).players.find(p => !p.isNpc)).toMatchObject(legacy);
    expect(b.latest<PlayerJoinedPayload>(S2C.PLAYER_JOINED).player).toMatchObject(legacy);

    const now = Date.now();
    unavailable = false;
    container.presence.tick(now);
    expect(a.latest<PresencePayload>(S2C.PRESENCE)).toEqual({
      sessionId: b.client.sessionId, state: "AVAILABLE", source: "SYSTEM",
    });
    unavailable = true;
    container.presence.tick(now);
    const delta = a.latest<PresencePayload>(S2C.PRESENCE);
    expect(delta).toEqual({ sessionId: b.client.sessionId, state: "AWAY", source: "SYSTEM", presenceUnavailable: true });
    expect(presenceFromWire({ ...delta, presence: delta.state })).toBe(PresenceState.UNKNOWN);
    container.presence.setManual(b.client.sessionId, "AWAY");
    container.presence.tick(now);
    expect(a.latest<PresencePayload>(S2C.PRESENCE)).toEqual({
      sessionId: b.client.sessionId, state: "AWAY", source: "MANUAL",
    });

    // A confirmed invite disappears on an incomplete refresh. Keep the
    // withdrawal private, reject stale clicks, then re-offer on recovery.
    const invite = {
      id: "fixture", title: "Synthetic planning", participantIds: [b.player.userId],
      roomName: "Meeting Room A", startTime: now - 1, endTime: now + 60_000,
    };
    let ended = false;
    unavailable = false;
    container.calendar.readCurrentMeeting = userId => ({
      meeting: userId === b.player.userId && !unavailable && !ended ? invite : null,
      freshness: unavailable ? "unknown" : "fresh",
    });
    container.presence.tick(now);
    expect(b.latest<MeetingStartedPayload>(S2C.MEETING_STARTED).meeting).toEqual(invite);
    unavailable = true;
    container.presence.tick(now);
    container.presence.tick(now);
    expect(b.latest<MeetingEndedPayload>(S2C.MEETING_ENDED)).toEqual({ meetingId: invite.id, unconfirmed: true });
    expect(b.count(S2C.MEETING_ENDED)).toBe(1);
    expect(a.count(S2C.MEETING_ENDED)).toBe(0);
    expect(container.presence.meetingForJoin(b.client.sessionId, { meetingId: invite.id }, now)).toBeNull();
    expect(b.player.presence).toBe(PresenceState.AWAY);
    expect(b.player.source).toBe("MANUAL");
    unavailable = false;
    container.presence.tick(now);
    expect(b.count(S2C.MEETING_STARTED)).toBe(2);
    expect(a.count(S2C.MEETING_STARTED)).toBe(0);
    // A previously retired ID-only legacy click must not claim a new seat.
    expect(container.presence.meetingForJoin(b.client.sessionId, { meetingId: invite.id }, now)).toBeNull();
    expect(container.presence.meetingForJoin(b.client.sessionId, {
      meetingId: invite.id, roomName: invite.roomName,
    }, now)).toBe(invite);
    ended = true;
    container.presence.tick(now);
    expect(b.latest<MeetingEndedPayload>(S2C.MEETING_ENDED)).toEqual({ meetingId: invite.id });
    expect(b.count(S2C.MEETING_ENDED)).toBe(2);
  } finally {
    if (prior) container.calendar.readCurrentMeeting = prior;
    else delete container.calendar.readCurrentMeeting;
    room.onDispose();
    room.clock.clear();
    room.clock.stop();
  }
});
