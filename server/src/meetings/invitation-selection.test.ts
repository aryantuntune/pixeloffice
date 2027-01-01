import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, type MeetingInfo } from "@pixeloffice/shared";
import { EventService } from "../events/event.service";
import { CompositeCalendarAdapter } from "../integrations/calendar/composite-calendar.adapter";
import { MockCalendarAdapter } from "../integrations/calendar/mock-calendar.adapter";
import { OfficeMeetingRooms } from "../maps/meeting-rooms";
import { PresenceService } from "../presence/presence.service";
import { selectInvitation } from "./invitation-selection";
import { OfficeMeetingScheduler } from "./scheduler";

const now = 100_000;
const room = { roomName: "Cabin NW", roomFloorId: "floor-1" };
const building = buildDefaultBuilding();
const rooms = new OfficeMeetingRooms(() => building);
const local: MeetingInfo = {
  id: "office", title: "Planning", startTime: now, endTime: now + 60_000,
  participantIds: ["A", "organizer"], ...room,
};

// Both the poll mapper and the immediate insert cache currently produce a
// personal copy for this stable identity, potentially with a plausible room.
function copy(userId: string): MeetingInfo {
  return {
    id: "shared", title: "Busy", startTime: now, endTime: now + 120_000,
    participantIds: [userId], meetLink: "https://example.invalid/personal", ...room,
  };
}

describe("office invitation selection", () => {
  it("accepts positive legacy calendar reads while keeping them personal and independent", () => {
    const personal = copy("A");
    const office = new MockCalendarAdapter();
    const calendar = new CompositeCalendarAdapter({
      getCurrentMeeting: () => personal, getUpcomingMeetings: () => [personal],
    }, office, rooms);
    const view = { ...personal, roomName: "" };
    delete view.roomFloorId;
    expect(calendar.readCurrentMeeting("A", now)).toMatchObject({ meeting: view, personalBusy: true });
    expect(calendar.getUpcomingMeetings("A", now - 1)).toEqual([view]);
    const invite = office.createMeeting({
      ...room, title: "Local", startTime: now, durationMinutes: 1, participantIds: ["A", "organizer"],
    }, now);
    expect(calendar.readCurrentMeeting("A", now)).toMatchObject({
      meeting: { ...invite, participantIds: ["A"] }, personalBusy: true,
    });
    expect(calendar.getCurrentMeeting("A", now)?.meetLink).toBeUndefined();
    expect(calendar.getCurrentMeeting("B", now)).toBeNull();
  });

  it("keeps a failed or disconnected snapshot out of both views even with cached details", () => {
    for (const freshness of ["unconnected", "unknown"] as const) {
      const personal = copy("A");
      const calendar = new CompositeCalendarAdapter({
        getCurrentMeeting: () => personal, getUpcomingMeetings: () => [personal],
        readCurrentMeeting: () => ({ freshness, meeting: personal }),
        readUpcomingMeetings: () => ({ freshness, meetings: [personal] }),
      }, new MockCalendarAdapter(), rooms);
      expect(calendar.getCurrentMeeting("A", now)).toBeNull();
      expect(calendar.getUpcomingMeetings("A", now - 1)).toEqual([]);
    }
  });

  it.each([
    ["selected", ["A"], ["A", "organizer"]],
    ["selected", ["a"], ["a", "organizer"]],
    ["selected", ["A", "a"], ["A", "a", "organizer"]],
    [undefined, ["A"], ["A"]],
    [undefined, [], []],
    ["everyone", [], []],
  ] as const)("respects %s recipients %j regardless of shared calendar copies", async (recipientMode, participantIds, audience) => {
    const office = new MockCalendarAdapter();
    const scheduler = new OfficeMeetingScheduler({
      rooms, office, calendar: () => null, online: () => [],
      users: { invitationAddresses: async () => new Map() },
      resourceEmails: () => undefined, reportFallback: () => {},
    });
    const { meeting } = await scheduler.schedule(
      { ...room, title: "Planning", participantIds, recipientMode }, { sub: "organizer" }, now,
    );
    for (const userId of ["A", "a", "organizer", "newcomer"]) {
      const invited = !audience.length || audience.some(id => id === userId);
      const result = selectInvitation({
        rooms, userId, nowMs: now, local: office.getCurrentMeeting(userId, now), imported: copy(userId),
      });
      expect(result?.importedBusy).toBe(true);
      if (invited) {
        expect(result?.source).toBe("local");
        expect(result?.meeting).toEqual({ ...meeting, participantIds: audience.length ? [userId] : [] });
        expect(result?.inviteeCount).toBe(audience.length);
      } else {
        expect(result?.source).toBe("imported");
        expect(result?.meeting.roomName).toBe("");
        expect(result?.meeting).not.toHaveProperty("roomFloorId");
      }
    }
    expect(meeting.participantIds).toEqual(audience);
  });

  it("keeps independent Busy for a newcomer to an already-running all-hands", () => {
    const all = { ...local, participantIds: [] };
    const read = (nowMs: number, imported: MeetingInfo | null) =>
      selectInvitation({ rooms, userId: "late", nowMs, local: all, imported });
    const personal = copy("late");
    expect(read(now + 1, personal)).toMatchObject({ meeting: all, importedBusy: true });
    expect(read(now + 1, null)).toMatchObject({ meeting: all, importedBusy: false });
    expect(read(all.endTime, personal)).toMatchObject({ source: "imported", importedBusy: true });
    expect(read(personal.endTime, personal)).toBeNull();
  });

  it("rejects a stale or differently addressed candidate even when the upstream lookup missed it", () => {
    const read = (userId: string, nowMs: number, imported: MeetingInfo | null = null) =>
      selectInvitation({ rooms, userId, nowMs, local, imported });
    expect(read("a", now, copy("A"))).toBeNull();
    expect(read("a", now, { ...copy("a"), participantIds: [] })).toBeNull();
    expect(read("A", now - 1, copy("A"))).toBeNull();
    expect(read("A", local.endTime)).toBeNull();
    expect(read("A", now, { ...copy("A"), endTime: now })).toMatchObject({ source: "local", importedBusy: false });
  });

  it("never lets a calendar copy grant a room after the office event ends or disappears", () => {
    for (const imported of [
      { ...copy("A"), roomName: "Cabin NE", roomFloorId: undefined },
      { ...copy("A"), title: local.title, id: local.id },
    ]) {
      const result = selectInvitation({
        rooms, userId: "A", nowMs: local.endTime, local, imported,
      });
      expect(result?.meeting).toStrictEqual({
        id: imported.id, title: imported.title, startTime: imported.startTime, endTime: imported.endTime,
        participantIds: ["A"], roomName: "", meetLink: imported.meetLink,
      });
    }
  });

  it("never borrows metadata or a room, even with equal IDs, times, locations and titles", () => {
    const imported = { ...copy("A"), ...local, participantIds: ["A"], providerReceipt: "private" };
    const scheduled = { ...local, correlation: "private" };
    const read = (candidate: MeetingInfo | null) =>
      selectInvitation({ rooms, userId: "A", nowMs: now, local: candidate, imported })!.meeting;
    const first = read(scheduled);
    expect(first).toEqual({ ...local, participantIds: ["A"] });
    scheduled.meetLink = "https://example.invalid/confirmed";
    expect(read(scheduled).meetLink).toBe(scheduled.meetLink);
    expect(first).not.toHaveProperty("meetLink");
    delete scheduled.meetLink;
    expect(read(scheduled)).not.toHaveProperty("meetLink");
    expect(read(null)).toStrictEqual({
      id: local.id, title: local.title, startTime: now, endTime: local.endTime,
      participantIds: ["A"], roomName: "", meetLink: imported.meetLink,
    });
    expect(imported).toMatchObject(room);
  });
});

describe("rechecking the live destination", () => {
  it("never chooses an automatic room and only qualifies unique legacy names with seats", () => {
    let active = building;
    const live = new OfficeMeetingRooms(() => active);
    const read = (meeting: MeetingInfo) =>
      selectInvitation({ rooms: live, local: meeting, imported: null, userId: "A", nowMs: now })!.meeting;
    const legacy = { ...local, roomFloorId: undefined };
    expect(read({ ...legacy, roomName: "" }).roomName).toBe("");
    expect(read(legacy)).toMatchObject(room);
    const floor = building.floors.find(f => f.id === room.roomFloorId)!;
    const other = { ...floor, id: "other" };
    active = { ...building, floors: [floor, other] };
    expect(read(legacy).roomName).toBe("");
    expect(read(local)).toMatchObject(room);
    active = { ...building, floors: [other] };
    expect(read(local).roomName).toBe("");
    active = { ...building, floors: [{ ...floor, anchors: { ...floor.anchors, [room.roomName]: [] } }] };
    expect(read(local).roomName).toBe("");
    expect(read(local)).not.toHaveProperty("roomFloorId");
  });

  it("rejects a substitute or unqualified destination supplied by a directory", () => {
    for (const destination of [
      { ...room, roomName: "Cabin NE" }, { ...room, roomFloorId: "other" }, { roomName: room.roomName },
    ]) {
      const result = selectInvitation({
        userId: "A", nowMs: now, local, imported: null, rooms: { choose: () => destination },
      });
      expect(result?.meeting.roomName).toBe("");
      expect(result?.meeting).not.toHaveProperty("roomFloorId");
    }
  });

  it("lets PresenceService check the last offered destination against a new selection at click time", () => {
    let candidate = local;
    const presence = new PresenceService({
      getCurrentMeeting: (userId, nowMs) => selectInvitation({
        rooms, userId, nowMs, local: candidate, imported: { ...copy(userId), id: local.id },
      })?.meeting ?? null,
      getUpcomingMeetings: () => [],
    }, new EventService());
    const click = { meetingId: local.id, ...room };
    presence.track("session", "A", now);
    expect(presence.welcomeMeeting("session", now)).toMatchObject(room);
    expect(presence.meetingForJoin("session", click, now)).toMatchObject(room);
    candidate = { ...local, id: "replacement" };
    expect(presence.meetingForJoin("session", click, now)).toBeNull();
    candidate = { ...local, roomName: "Cabin NE" };
    expect(presence.meetingForJoin("session", click, now)).toBeNull();
    expect(presence.meetingForJoin("session", { meetingId: local.id }, now)).toBeNull();
    candidate = { ...local, participantIds: ["a"] };
    expect(presence.meetingForJoin("session", { ...click, roomName: "Cabin NE" }, now)).toBeNull();
    candidate = local;
    presence.track("reconnected", "A", now);
    expect(presence.meetingForJoin("reconnected", click, now)).toBeNull();
    presence.welcomeMeeting("reconnected", now);
    expect(presence.meetingForJoin("reconnected", click, local.endTime)).toBeNull();
  });
});
