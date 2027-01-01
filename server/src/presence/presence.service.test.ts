import { beforeEach, describe, expect, it } from "vitest";
import { buildDefaultBuilding, PresenceState, type MeetingInfo, type MeetingUpdatedPayload } from "@pixeloffice/shared";
import { PresenceService, type PresenceChange } from "./presence.service";
import type { CalendarAdapter } from "../integrations/calendar/calendar-adapter";
import { CompositeCalendarAdapter } from "../integrations/calendar/composite-calendar.adapter";
import { OfficeMeetingRooms } from "../maps/meeting-rooms";
import type { EventService } from "../events/event.service";

const NOW = 1_000_000;
const AWAY = 90_000;
const rooms = new OfficeMeetingRooms(buildDefaultBuilding);

/** Controllable calendar stub keyed by USER id (the stable identity). */
class FakeCalendar implements CalendarAdapter {
  current: MeetingInfo | null = null;
  throwIt = false;
  getCurrentMeeting(_userId: string, _now: number): MeetingInfo | null {
    if (this.throwIt) throw new Error("calendar down");
    return this.current;
  }
  getUpcomingMeetings(): MeetingInfo[] {
    return [];
  }
}

/** Minimal EventService stand-in (only isInActiveEvent is used by tick). */
class FakeEvents {
  inEvent = false;
  throwIt = false;
  isInActiveEvent(_sessionId: string, _now: number): boolean {
    if (this.throwIt) throw new Error("events down");
    return this.inEvent;
  }
}

function meeting(id: string): MeetingInfo {
  return {
    id,
    title: id,
    startTime: NOW,
    endTime: NOW + 60_000,
    participantIds: [],
    roomName: "Meeting Room C",
  };
}

function combined(personal: FakeCalendar, local: FakeCalendar) {
  const calendar: CalendarAdapter = {
    getCurrentMeeting: () => personal.current,
    getUpcomingMeetings: () => [],
    readCurrentMeeting: () => ({ meeting: personal.current, freshness: "fresh" }),
  };
  return new PresenceService(new CompositeCalendarAdapter(calendar, local, rooms),
    new FakeEvents() as unknown as EventService, AWAY);
}

function setup() {
  const cal = new FakeCalendar();
  const events = new FakeEvents();
  const svc = new PresenceService(cal, events as unknown as EventService, AWAY);
  const changes: PresenceChange[] = [];
  const started: Array<{ sessionId: string; meeting: MeetingInfo }> = [];
  const ended: Array<{ sessionId: string; meetingId: string }> = [];
  svc.on("change", (c: PresenceChange) => changes.push(c));
  svc.on("meeting-started", (e) => started.push(e));
  svc.on("meeting-ended", (e) => ended.push(e));
  return { cal, events, svc, changes, started, ended };
}

describe("PresenceService — initial tracking", () => {
  it("tracks a session as OFFLINE and resolves to AVAILABLE on the first tick", () => {
    const { svc, changes } = setup();
    svc.track("s1", "u1", NOW);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.OFFLINE, source: "SYSTEM" });
    svc.tick(NOW);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.AVAILABLE, source: "SYSTEM" });
    expect(changes).toEqual([{ sessionId: "s1", state: PresenceState.AVAILABLE, source: "SYSTEM" }]);
  });

  it("untrack removes the session", () => {
    const { svc } = setup();
    svc.track("s1", "u1", NOW);
    svc.untrack("s1");
    expect(svc.getPresence("s1")).toBeNull();
  });
});

describe("PresenceService — change dedup", () => {
  it("emits 'change' only on an actual state/source transition", () => {
    const { svc, changes } = setup();
    svc.track("s1", "u1", NOW);
    svc.tick(NOW); // OFFLINE -> AVAILABLE (1 change)
    svc.tick(NOW); // identical inputs -> no change
    svc.tick(NOW);
    expect(changes.length).toBe(1);
  });
});

describe("PresenceService — meeting start/end detection", () => {
  it("emits 'meeting-started' once when the meeting begins and 'meeting-ended' once when it ends", () => {
    const { cal, svc, started, ended } = setup();
    svc.track("s1", "u1", NOW);

    cal.current = meeting("m1");
    svc.tick(NOW);
    svc.tick(NOW); // still in m1 -> no duplicate start
    expect(started).toEqual([{ sessionId: "s1", meeting: cal.current }]);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.IN_MEETING, source: "CALENDAR" });

    cal.current = null;
    svc.tick(NOW);
    svc.tick(NOW);
    expect(ended).toEqual([{ sessionId: "s1", meetingId: "m1" }]);
  });
});

describe("PresenceService — current invitation", () => {
  it("copies visible fields separately and accepts a click across a display-only edit", () => {
    const { cal, svc, started, ended, changes } = setup();
    const updates: MeetingUpdatedPayload[] = [];
    svc.on("meeting-updated", ({ display }) => updates.push(display));
    svc.track("s", "user", NOW);
    const current = cal.current = { ...meeting("occurrence"), participantIds: ["user"],
      roomFloorId: "north", meetLink: "https://meet.example.test/one" };
    svc.welcomeMeeting("s", NOW);
    const first = svc.currentMeetingDisplay("s")!;
    expect(Object.isFrozen(first)).toBe(true);
    svc.tick(NOW);
    current.participantIds.push("other");
    svc.tick(NOW);
    expect(updates).toEqual([]);

    // The adapter may mutate its object while Join is in flight. This must
    // neither replace the offer checked by meetingForJoin nor leak invitees.
    current.title = "Planning";
    const request = { meetingId: current.id, roomName: current.roomName, roomFloorId: current.roomFloorId };
    expect(svc.meetingForJoin("s", request, NOW)).toBe(current);
    expect(first.title).toBe("occurrence");
    expect(updates).toEqual([{ ...first, title: "Planning", revision: 1 }]);
    svc.markMeetingJoined("s", current.id);
    current.startTime -= 60_000;
    svc.tick(NOW);
    current.endTime += 60_000;
    svc.tick(NOW);
    current.meetLink = "https://meet.example.test/two";
    svc.tick(NOW);
    const { meetLink, ...removed } = current;
    cal.current = removed;
    svc.tick(NOW);
    svc.tick(NOW);
    expect(updates.map(u => [u.revision, u.meetLink])).toEqual([
      [1, first.meetLink], [2, first.meetLink], [3, first.meetLink], [4, meetLink], [5, undefined],
    ]);
    expect(updates.at(-1)).toEqual({
      meetingId: current.id, meetingDisplayId: first.meetingDisplayId, revision: 5,
      title: "Planning", startTime: NOW - 60_000, endTime: NOW + 120_000,
    });
    expect(updates.at(-1)).not.toHaveProperty("meetLink");
    expect(svc.meetingForJoin("s", { meetingId: current.id }, NOW)).toBe(removed);
    expect(changes).toHaveLength(1);
    expect(started).toEqual([]);
    expect(ended).toEqual([]);
    cal.current = { ...removed, roomFloorId: "other" };
    expect(svc.meetingForJoin("s", request, NOW)).toBeNull();
    expect(started).toHaveLength(1);
    expect(svc.currentMeetingDisplay("s")?.meetingDisplayId).not.toBe(first.meetingDisplayId);
    expect(updates).toHaveLength(5);
    svc.untrack("s");
    expect(svc.currentMeetingDisplay("s")).toBeUndefined();
  });

  it("updates only the audience label without retaining or forwarding an adapter's extra fields", () => {
    const { cal, svc, started, ended } = setup();
    const updates: MeetingUpdatedPayload[] = [];
    svc.on("meeting-updated", ({ display }) => updates.push(display));
    svc.track("s", "user", NOW);
    const audience = { kind: "office-selected" as const, count: 2, extra: ["private"] };
    const current: MeetingInfo = { ...meeting("briefing"), participantIds: ["user"], audience };
    cal.current = current;
    svc.welcomeMeeting("s", NOW);
    const first = svc.currentMeetingDisplay("s")!;
    expect(first.audience).toEqual({ kind: "office-selected", count: 2 });
    expect(Object.isFrozen(first.audience)).toBe(true);
    audience.count = 3;
    svc.tick(NOW);
    current.audience = { kind: "office-selected", count: 3 };
    svc.tick(NOW);
    delete current.audience;
    svc.tick(NOW);
    expect(updates).toEqual([
      { ...first, revision: 1, audience: { kind: "office-selected", count: 3 } },
      { meetingId: current.id, meetingDisplayId: first.meetingDisplayId, revision: 2,
        title: current.title, startTime: current.startTime, endTime: current.endTime },
    ]);
    expect(first.audience).toEqual({ kind: "office-selected", count: 2 });
    expect(started).toEqual([]);
    expect(ended).toEqual([]);
  });

  it("isolates displays across overlapping sources, a returning occurrence and a replacement connection", () => {
    const primary = new FakeCalendar(), local = new FakeCalendar();
    primary.current = { ...meeting("shared"), participantIds: ["user"] };
    const svc = combined(primary, local);
    const updates: MeetingUpdatedPayload[] = [];
    svc.on("meeting-updated", ({ display }) => updates.push(display));
    const current = () => svc.currentMeetingDisplay("s")!;
    svc.track("s", "user", NOW);
    svc.welcomeMeeting("s", NOW);
    const external = current();
    local.current = meeting("shared");
    svc.tick(NOW);
    const office = current();
    expect(office.meetingId).not.toBe(external.meetingId);
    local.current.title = "Local edit";
    svc.tick(NOW);
    local.current = null;
    svc.tick(NOW);
    const returned = current();
    expect(returned.meetingId).toBe(external.meetingId);
    primary.current.title = "External edit";
    svc.tick(NOW);
    expect(updates).toEqual([
      { ...office, title: "Local edit", revision: 1 },
      { ...returned, title: "External edit", revision: 1 },
    ]);
    svc.untrack("s");
    svc.track("s", "user", NOW);
    svc.welcomeMeeting("s", NOW);
    expect(new Set([external, office, returned, current()].map(d => d.meetingDisplayId)).size).toBe(4);
    expect(current().revision).toBe(0);
  });

  it("does not transfer a Join when overlapping sources use the same meeting ID and room", () => {
    const primary = new FakeCalendar(), local = new FakeCalendar();
    local.current = { ...meeting("same"), startTime: NOW - 1 };
    primary.current = { ...local.current, title: "Other invitation", participantIds: ["u1"] };
    const svc = combined(primary, local);
    const started: MeetingInfo[] = [];
    svc.on("meeting-started", event => started.push(event.meeting));
    svc.track("s1", "u1", NOW);
    const first = svc.welcomeMeeting("s1", NOW)!;
    expect(first).toEqual({ ...local.current, roomFloorId: "floor-2", id: expect.any(String) });
    expect(first.id).not.toBe("same");
    // The same invitation must allocate seats together across members.
    svc.track("s2", "u2", NOW);
    expect(svc.welcomeMeeting("s2", NOW)).toEqual(first);
    svc.untrack("s2");
    const request = { meetingId: first.id };
    expect(svc.meetingForJoin("s1", request, NOW)).toEqual(first);
    svc.markMeetingJoined("s1", first.id);
    svc.tick(NOW);
    expect(svc.getPresence("s1")?.state).toBe(PresenceState.IN_MEETING);
    local.current = null;
    svc.tick(NOW);
    svc.tick(NOW);
    expect(started).toEqual([{ ...primary.current, roomName: "", id: expect.any(String) }]);
    const second = started[0];
    expect(second.id).not.toBe(first.id);
    expect(second.id).not.toBe("same");
    expect(primary.current.id).toBe("same");
    expect(svc.getPresence("s1")?.state).toBe(PresenceState.IN_MEETING);
    expect(svc.meetingForJoin("s1", request, NOW)).toBeNull();
    expect(svc.meetingForJoin("s1", { ...request, roomName: first.roomName }, NOW)).toBeNull();
    expect(svc.meetingForJoin("s1", { meetingId: second.id, roomName: first.roomName }, NOW)).toBeNull();
    local.current = { ...meeting("same"), startTime: NOW - 1 };
    svc.tick(NOW);
    expect(started[1]).toEqual(first);
    expect(svc.meetingForJoin("s1", request, NOW)).toBeNull(); // retired ID-only click
    expect(svc.meetingForJoin("s1", { ...request, roomName: first.roomName, roomFloorId: first.roomFloorId }, NOW))
      .toEqual(first);
  });

  it("keeps a newcomer's personal Busy independent of a running all-hands and its Join action", () => {
    const primary = new FakeCalendar(), local = new FakeCalendar();
    local.current = { ...meeting("everyone"), startTime: NOW - 1 };
    primary.current = { ...meeting("private"), participantIds: ["late"] };
    const svc = combined(primary, local);
    svc.track("s", "late", NOW);
    const offer = svc.welcomeMeeting("s", NOW)!;
    expect(offer.title).toBe("everyone");
    svc.tick(NOW);
    expect(svc.getPresence("s")).toEqual({ state: PresenceState.IN_MEETING, source: "CALENDAR" });
    primary.current = null;
    svc.tick(NOW);
    expect(svc.getPresence("s")?.state).toBe(PresenceState.AVAILABLE);
    expect(svc.meetingForJoin("s", { meetingId: offer.id }, NOW)).toEqual(offer);
    svc.markMeetingJoined("s", offer.id);
    svc.tick(NOW);
    expect(svc.getPresence("s")?.state).toBe(PresenceState.IN_MEETING);
  });

  it("keeps full provider IDs distinct and refuses stale ID-only clicks on a fresh connection", () => {
    const primary = new FakeCalendar(), local = new FakeCalendar();
    const raw = "x".repeat(1023) + "a";
    primary.current = { ...meeting(raw), title: "Shared room", participantIds: ["u"] };
    const svc = combined(primary, local);
    svc.track("before", "u", NOW);
    const first = svc.welcomeMeeting("before", NOW)!;
    expect(svc.meetingForJoin("before", { meetingId: first.id }, NOW)).toBeNull();
    svc.untrack("before");

    primary.current = null;
    local.current = { ...meeting(raw), title: "Shared room" };
    svc.track("after", "u", NOW);
    const join = (meetingId: string) => svc.meetingForJoin("after", { meetingId }, NOW);
    expect(join(first.id)).toBeNull();
    const second = svc.welcomeMeeting("after", NOW)!;
    for (const id of [first.id, second.id]) expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(svc.canLeaveWithoutId("after", first.id)).toBe(false);
    expect(join(raw)).toBeNull();
    expect(join(first.id)).toBeNull();
    expect(join(second.id)).toEqual(second);

    // Distinguish occurrences that differ only at the last allowed character.
    local.current = { ...local.current, id: "x".repeat(1023) + "b" };
    expect(join(second.id)).toBeNull();
    svc.tick(NOW);
    expect(join(second.id)).toBeNull();
  });

  it("requires an advertised offer, refreshes edited rooms once and never joins calendar-only offers", () => {
    const { cal, svc, started, ended } = setup();
    svc.track("s1", "u1", NOW);
    const request = { meetingId: "m1" };
    const first = meeting(request.meetingId);
    cal.current = first;
    const join = (roomName?: string) => svc.meetingForJoin("s1", { ...request, roomName }, NOW);
    expect(join()).toBeNull(); // nothing advertised
    svc.tick(NOW);
    expect(join()).toBe(first); // legacy clients can act on an unchanged offer
    const old = first.roomName;
    first.roomName = "Renamed"; // adapter mutates the same object
    svc.tick(NOW);
    svc.tick(NOW);
    expect(started).toHaveLength(2);
    expect(join(old)).toBeNull();
    expect(join()).toBeNull();
    expect(join(first.roomName)).toBe(first);
    cal.current = { ...first, roomName: "" };
    svc.tick(NOW);
    expect(started).toHaveLength(3);
    expect(join(first.roomName)).toBeNull();
    expect(join("")).toBeNull();
    expect(ended).toEqual([]);
    cal.current = first;
    svc.tick(NOW);
    expect(started).toHaveLength(4);
    expect(join()).toBeNull();
    expect(join(first.roomName)).toBe(first);
    cal.throwIt = true;
    expect(join(first.roomName)).toBeNull();
    svc.tick(NOW);
    expect(ended).toEqual([{ sessionId: "s1", meetingId: "m1" }]);
    svc.untrack("s1");
    expect(svc.welcomeMeeting("s1", NOW)).toBeNull();
    expect(join(first.roomName)).toBeNull();
  });

  it("disables ID-only clicks after many interruptions without forgetting earlier IDs", () => {
    const { svc, cal } = setup();
    svc.track("first", "u1", NOW);
    for (let i = 0; i < 80; i++) {
      cal.current = meeting("m" + i);
      svc.tick(NOW);
    }
    // Both a previously seen ID and a brand new one require an echo.
    for (const id of ["m0", "new"]) {
      cal.current = meeting(id);
      svc.tick(NOW);
      const legacy = { meetingId: id };
      expect(svc.meetingForJoin("first", legacy, NOW)).toBeNull();
      expect(svc.meetingForJoin("first", { ...legacy, roomName: cal.current.roomName }, NOW)).toEqual(cal.current);
    }
    svc.untrack("first");
    svc.track("first", "u1", NOW);
    svc.tick(NOW);
    expect(svc.meetingForJoin("first", { meetingId: "new" }, NOW)).toEqual(cal.current);
  });

  it("requires an echo rather than retaining oversized calendar IDs after a gap", () => {
    const { svc, cal } = setup();
    svc.track("session", "user", NOW);
    const id = "x".repeat(513);
    cal.current = meeting(id);
    svc.tick(NOW);
    cal.current = null;
    svc.tick(NOW);
    cal.current = meeting(id);
    svc.tick(NOW);
    expect(svc.meetingForJoin("session", { meetingId: id }, NOW)).toBeNull();
    expect(svc.meetingForJoin("session", { meetingId: id, roomName: cal.current.roomName }, NOW)).toEqual(cal.current);
  });

  it("refreshes a running all-hands sent in WELCOME only for sessions offered it", () => {
    const { cal, svc, started, ended } = setup();
    cal.current = { ...meeting("live"), startTime: NOW - 5000, roomFloorId: "a" };
    svc.track("s1", "u1", NOW);
    svc.track("s2", "u2", NOW);
    expect(svc.welcomeMeeting("s1", NOW)).toEqual(cal.current);
    svc.tick(NOW);
    expect(started).toEqual([]);
    cal.current = { ...cal.current, roomFloorId: "b" };
    svc.tick(NOW);
    expect(started).toEqual([{ sessionId: "s1", meeting: cal.current }]);
    expect(svc.getPresence("s1")?.state).toBe(PresenceState.AVAILABLE);
    expect(svc.getPresence("s2")?.state).toBe(PresenceState.AVAILABLE);
    cal.current = null;
    svc.tick(NOW);
    expect(ended).toEqual([{ sessionId: "s1", meetingId: "live" }]);
    cal.current = { ...meeting("live"), startTime: NOW - 5000, roomFloorId: "c" };
    svc.tick(NOW);
    expect(started.slice(1)).toEqual([{ sessionId: "s1", meeting: cal.current }]);
    expect(svc.meetingForJoin("s1", { meetingId: "live" }, NOW)).toBeNull();
    expect(svc.getPresence("s1")?.state).toBe(PresenceState.AVAILABLE);
  });
});

describe("PresenceService — 'everyone' meeting does not auto-catch a newcomer (human agency)", () => {
  function everyoneMeeting(id: string, startTime: number): MeetingInfo {
    return { id, title: id, startTime, endTime: startTime + 60_000, participantIds: [], roomName: "Meeting Room C" };
  }

  it("an all-hands meeting already in progress when the user joins does NOT flip them to IN_MEETING", () => {
    const { cal, svc, started } = setup();
    // Meeting started BEFORE this session joined the office.
    cal.current = everyoneMeeting("m1", NOW - 10_000);
    svc.track("s1", "u1", NOW);
    svc.tick(NOW);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.AVAILABLE, source: "SYSTEM" });
    expect(started).toEqual([]); // no silent meeting-started either
  });

  it("flips to IN_MEETING after the user EXPLICITLY joins that meeting", () => {
    const { cal, svc } = setup();
    cal.current = everyoneMeeting("m1", NOW - 10_000);
    svc.track("s1", "u1", NOW);
    svc.tick(NOW);
    expect(svc.getPresence("s1")?.state).toBe(PresenceState.AVAILABLE);
    svc.markMeetingJoined("s1", "m1"); // explicit Join click
    svc.tick(NOW);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.IN_MEETING, source: "CALENDAR" });
  });

  it("an all-hands meeting that STARTS while the user is present still applies (no explicit join needed)", () => {
    const { cal, svc } = setup();
    svc.track("s1", "u1", NOW);
    svc.tick(NOW);
    cal.current = everyoneMeeting("m2", NOW + 5_000); // begins after join
    svc.tick(NOW + 5_000);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.IN_MEETING, source: "CALENDAR" });
  });

  it("a SPECIFIC invite (the user is named) always applies regardless of join time", () => {
    const { cal, svc } = setup();
    cal.current = { id: "m3", title: "m3", startTime: NOW - 10_000, endTime: NOW + 60_000, participantIds: ["u1"], roomName: "Meeting Room A" };
    svc.track("s1", "u1", NOW);
    svc.tick(NOW);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.IN_MEETING, source: "CALENDAR" });
  });
});

describe("PresenceService — graceful degradation", () => {
  it("a throwing calendar does NOT throw out of tick and degrades to no-meeting", () => {
    const { cal, svc } = setup();
    svc.track("s1", "u1", NOW);
    cal.throwIt = true;
    expect(() => svc.tick(NOW)).not.toThrow();
    expect(svc.getPresence("s1")?.state).toBe(PresenceState.AVAILABLE);
  });

  it("a throwing event service does NOT throw out of tick and degrades to no-event", () => {
    const { events, svc } = setup();
    svc.track("s1", "u1", NOW);
    events.throwIt = true;
    expect(() => svc.tick(NOW)).not.toThrow();
    expect(svc.getPresence("s1")?.state).toBe(PresenceState.AVAILABLE);
  });
});

describe("PresenceService — manual override + activity", () => {
  it("setManual('FOCUS') wins, and setManual('AVAILABLE') clears it on the next tick", () => {
    const { svc } = setup();
    svc.track("s1", "u1", NOW);
    svc.setManual("s1", "FOCUS");
    svc.tick(NOW);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.FOCUS, source: "MANUAL" });
    svc.setManual("s1", "AVAILABLE"); // clears override
    svc.tick(NOW);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.AVAILABLE, source: "SYSTEM" });
  });

  it("auto-AWAY after inactivity, and activity() clears it on the next tick", () => {
    const { svc } = setup();
    svc.track("s1", "u1", NOW);
    svc.tick(NOW + AWAY); // inactive for the full timeout -> AWAY/AUTO
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.AWAY, source: "AUTO" });
    svc.activity("s1", NOW + AWAY);
    svc.tick(NOW + AWAY);
    expect(svc.getPresence("s1")).toEqual({ state: PresenceState.AVAILABLE, source: "SYSTEM" });
  });
});
