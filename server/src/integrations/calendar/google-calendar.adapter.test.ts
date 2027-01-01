// ---------------------------------------------------------------------------
// GoogleCalendarAdapter — filtering rules, windowing, token mint/retry/disconnect,
// meetLink extraction, titles-off. All fetch is mocked; no network.
// ---------------------------------------------------------------------------

import { describe, expect, it, beforeEach, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { InMemoryUserRepository } from "../../repositories/user.repository";
import { OfficeMeetingScheduler } from "../../meetings/scheduler";
import { CompositeCalendarAdapter } from "./composite-calendar.adapter";
import { MockCalendarAdapter } from "./mock-calendar.adapter";
import { EventService } from "../../events/event.service";
import { PresenceService } from "../../presence/presence.service";
import { OfficeMeetingRooms } from "../../maps/meeting-rooms";
import { GoogleCalendarAdapter } from "./google-calendar.adapter";
import {
  InMemoryGoogleTokenStore,
  type GoogleTokenStore,
} from "../../auth/google-token.store";
import type { FetchLike } from "../../auth/oauth-provider";

const NOW = 1_700_000_000_000;
const USER = "google:abc";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** A scripted fetch: token endpoint returns a token, events endpoint returns items. */
interface FetchScript {
  /** Response for the token-mint POST (default: a valid access token). */
  token?: () => { ok: boolean; status: number; body: unknown };
  /** Response for the events.list GET (default: empty list). */
  events?: (callIndex: number) => { ok: boolean; status: number; body: unknown };
}

function makeFetch(script: FetchScript): { fetchImpl: FetchLike; calls: () => { token: number; events: number } } {
  let tokenCalls = 0;
  let eventsCalls = 0;
  const fetchImpl: FetchLike = async (input: string) => {
    if (input.includes("/token")) {
      tokenCalls++;
      const r = script.token
        ? script.token()
        : { ok: true, status: 200, body: { access_token: `AT${tokenCalls}`, expires_in: 3600 } };
      return resp(r);
    }
    // events.list
    const idx = eventsCalls++;
    const r = script.events
      ? script.events(idx)
      : { ok: true, status: 200, body: { items: [] } };
    return resp(r);
  };
  return { fetchImpl, calls: () => ({ token: tokenCalls, events: eventsCalls }) };
}

function resp(r: { ok: boolean; status: number; body: unknown }) {
  return {
    ok: r.ok,
    status: r.status,
    json: async () => r.body,
    text: async () => JSON.stringify(r.body),
  };
}

function adapter(
  fetchImpl: FetchLike,
  tokens: GoogleTokenStore,
  opts: Partial<ConstructorParameters<typeof GoogleCalendarAdapter>[0]> = {},
): GoogleCalendarAdapter {
  return new GoogleCalendarAdapter(
    {
      clientId: "cid",
      clientSecret: "sec",
      tokenBase: "https://token.test",
      apiBase: "https://api.test",
      now: () => NOW,
      warn: () => {},
      ...opts,
    },
    tokens,
    fetchImpl,
  );
}

function connectedStore(): GoogleTokenStore {
  const s = new InMemoryGoogleTokenStore();
  s.save(USER, { refreshToken: "RT" });
  return s;
}

function eventsBody(items: unknown[]) {
  return { ok: true, status: 200, body: { items } };
}

describe("GoogleCalendarAdapter — filtering", () => {
  let tokens: GoogleTokenStore;
  beforeEach(() => {
    tokens = connectedStore();
  });

  async function refreshWith(items: unknown[], opts = {}): Promise<GoogleCalendarAdapter> {
    const { fetchImpl } = makeFetch({ events: () => eventsBody(items) });
    const a = adapter(fetchImpl, tokens, opts);
    await a.refreshUser(USER);
    return a;
  }

  const live = {
    id: "ev1",
    status: "confirmed",
    summary: "Standup",
    start: { dateTime: iso(NOW - 60_000) },
    end: { dateTime: iso(NOW + 60_000) },
  };

  it("keeps a live busy timed meeting (start<=now<end)", async () => {
    const a = await refreshWith([live]);
    const cur = a.getCurrentMeeting(USER, NOW);
    expect(cur?.id).toBe("ev1");
    expect(cur?.title).toBe("Standup");
    expect(cur?.participantIds).toEqual([USER]);
    expect(cur?.roomName).toBe(""); // No office was supplied to this adapter.
  });

  it("labels the personal calendar without collecting external attendees or reporting their number", async () => {
    const attendees = Array.from({ length: 12 }, (_, i) => ({
      self: i === 0, responseStatus: "accepted", email: "person" + i + "@example.invalid",
    }));
    const a = await refreshWith([{ ...live, attendees, audience: { kind: "office-everyone" } }]);
    const meeting = a.getCurrentMeeting(USER, NOW);
    expect(meeting).toEqual({
      id: live.id, title: live.summary, startTime: NOW - 60_000, endTime: NOW + 60_000,
      roomName: "", participantIds: [USER], audience: { kind: "personal-calendar" },
    });
    expect(a.getCurrentMeeting("someone-else", NOW)).toBeNull();
    expect(JSON.stringify(meeting)).not.toContain("example.invalid");
  });

  it("keeps ordinary, named and floor-marked events personal even when they name a real office room", async () => {
    const location = "PixelOffice - Cabin NW";
    const marked = { ...live, location, extendedProperties: { shared: { pixelOfficeFloorId: "floor-1" } } };
    for (const event of [live, { ...live, location }, marked, { ...marked, location: "Home" },
      { ...marked, extendedProperties: { shared: { pixelOfficeFloorId: "absent" } } }]) {
      const calendar = await refreshWith([event]);
      const current = calendar.getCurrentMeeting(USER, NOW);
      expect(current).toMatchObject({ roomName: "", participantIds: [USER], audience: { kind: "personal-calendar" } });
      expect(current).not.toHaveProperty("roomFloorId");
    }
  });

  it("never treats an edited or malformed office marker as a generic invitation", async () => {
    const location = "PixelOffice - Meeting Room C";
    const marker = (pixelOfficeFloorId: unknown) => ({ shared: { pixelOfficeFloorId } });
    const marked = { ...live, extendedProperties: marker("floor-2") };
    let current: unknown = { ...marked, location };
    const a = adapter(makeFetch({ events: () => eventsBody([current]) }).fetchImpl, tokens);
    for (const event of [
      current, marked, { ...marked, location: "Home" }, { ...marked, location: "PixelOffice - " },
      ...[null, undefined, "", 1, ["floor-2"], "absent"].map(value => ({
        ...live, location, extendedProperties: marker(value),
      })),
      { ...marked, location }, { ...live, location }, { ...live, location: "Home" },
    ]) {
      current = event;
      await a.refreshUser(USER);
      const meeting = a.getCurrentMeeting(USER, NOW);
      expect(meeting?.roomName).toBe("");
      expect(meeting?.roomFloorId).toBeUndefined();
    }
  });

  it.each(["HTTP 503", "an overlapping event"])("keeps delayed joins blocked across %s and a floor change", async gap => {
    const name = "Atlas";
    const event = (pixelOfficeFloorId: string) => ({
      ...live, location: "PixelOffice - " + name, extendedProperties: { shared: { pixelOfficeFloorId } },
    });
    const overlap = { ...event("floor-1"), id: "other", start: { dateTime: iso(NOW - 500) } };
    const polls = [
      eventsBody([event("floor-1")]),
      gap === "HTTP 503" ? { ok: false, status: 503, body: {} } : eventsBody([event("floor-1"), overlap]),
      eventsBody([event("floor-2")]),
    ];
    const { fetchImpl } = makeFetch({ events: i => polls[i] });
    const calendar = adapter(fetchImpl, tokens);
    const service = new PresenceService(calendar, new EventService());
    service.track("session", USER, NOW);
    const poll = async () => {
      await calendar.refreshUser(USER);
      service.tick(NOW);
      return calendar.getCurrentMeeting(USER, NOW);
    };
    const legacy = { meetingId: live.id };
    const stale = { ...legacy, roomName: name, roomFloorId: "floor-1" };
    expect((await poll())?.roomName).toBe("");
    expect(service.meetingForJoin("session", legacy, NOW)).toBeNull();
    expect((await poll())?.id).toBe(gap === "HTTP 503" ? undefined : overlap.id);
    expect(service.meetingForJoin("session", legacy, NOW)).toBeNull();
    expect((await poll())?.roomName).toBe("");
    expect(service.meetingForJoin("session", legacy, NOW)).toBeNull();
    expect(service.meetingForJoin("session", stale, NOW)).toBeNull();
    expect(service.meetingForJoin("session", { ...stale, roomFloorId: "floor-2" }, NOW)).toBeNull();
  });

  it("drops status=cancelled", async () => {
    const a = await refreshWith([{ ...live, status: "cancelled" }]);
    expect(a.getCurrentMeeting(USER, NOW)).toBeNull();
  });

  it("drops all-day events (start.date, no dateTime)", async () => {
    const a = await refreshWith([
      { id: "ad", status: "confirmed", summary: "Holiday", start: { date: "2023-11-14" }, end: { date: "2023-11-15" } },
    ]);
    expect(a.getCurrentMeeting(USER, NOW)).toBeNull();
  });

  it("drops transparency=transparent (free, not busy)", async () => {
    const a = await refreshWith([{ ...live, transparency: "transparent" }]);
    expect(a.getCurrentMeeting(USER, NOW)).toBeNull();
  });

  it("drops events where self responseStatus=declined", async () => {
    const a = await refreshWith([
      { ...live, attendees: [{ self: true, responseStatus: "declined" }] },
    ]);
    expect(a.getCurrentMeeting(USER, NOW)).toBeNull();
  });

  it("keeps events where self responseStatus=accepted", async () => {
    const a = await refreshWith([
      { ...live, attendees: [{ self: true, responseStatus: "accepted" }] },
    ]);
    expect(a.getCurrentMeeting(USER, NOW)?.id).toBe("ev1");
  });
});

describe("GoogleCalendarAdapter — current vs upcoming windowing", () => {
  it("separates a live meeting from an upcoming one", async () => {
    const tokens = connectedStore();
    const items = [
      {
        id: "now",
        status: "confirmed",
        summary: "Now",
        start: { dateTime: iso(NOW - 1000) },
        end: { dateTime: iso(NOW + 1000) },
      },
      {
        id: "soon",
        status: "confirmed",
        summary: "Soon",
        start: { dateTime: iso(NOW + 3_600_000) },
        end: { dateTime: iso(NOW + 7_200_000) },
      },
    ];
    const { fetchImpl } = makeFetch({ events: () => eventsBody(items) });
    const a = adapter(fetchImpl, tokens);
    await a.refreshUser(USER);

    expect(a.getCurrentMeeting(USER, NOW)?.id).toBe("now");
    const up = a.getUpcomingMeetings(USER, NOW);
    expect(up.map((m) => m.id)).toEqual(["soon"]);
  });

  it("returns empty cache for an unconnected user", () => {
    const { fetchImpl } = makeFetch({});
    const a = adapter(fetchImpl, new InMemoryGoogleTokenStore());
    expect(a.getCurrentMeeting("nobody", NOW)).toBeNull();
    expect(a.getUpcomingMeetings("nobody", NOW)).toEqual([]);
  });
});

describe("GoogleCalendarAdapter — token mint, 401 retry, invalid_grant", () => {
  const live = {
    id: "ev1",
    status: "confirmed",
    summary: "Standup",
    start: { dateTime: iso(NOW - 60_000) },
    end: { dateTime: iso(NOW + 60_000) },
  };

  it("mints an access token from the refresh token before listing events", async () => {
    const tokens = connectedStore();
    const { fetchImpl, calls } = makeFetch({ events: () => eventsBody([live]) });
    const a = adapter(fetchImpl, tokens);
    await a.refreshUser(USER);
    expect(calls().token).toBe(1);
    expect(a.getCurrentMeeting(USER, NOW)?.id).toBe("ev1");
  });

  it("retries once with a fresh token after a 401", async () => {
    const tokens = connectedStore();
    const { fetchImpl, calls } = makeFetch({
      events: (i) => (i === 0 ? { ok: false, status: 401, body: {} } : eventsBody([live])),
    });
    const a = adapter(fetchImpl, tokens);
    await a.refreshUser(USER);
    expect(calls().token).toBe(2); // initial + forced refresh
    expect(calls().events).toBe(2); // 401 then success
    expect(a.getCurrentMeeting(USER, NOW)?.id).toBe("ev1");
  });

  it("reports distinct failures without recording usernames or provider messages", async () => {
    const warnings: string[] = [];
    const warn = (line: string) => { warnings.push(line); };
    const tokens = connectedStore();
    const failure = async (): Promise<never> => { throw new Error("sensitive-provider-detail"); };
    const a = adapter(failure, tokens, { warn });
    await a.refreshUser(USER);
    tokens.connectedUserIds = failure;
    await a.refreshAll();
    const { fetchImpl } = makeFetch({
      token: () => ({ ok: false, status: 400, body: { error: "invalid_grant" } }),
    });
    await adapter(fetchImpl, tokens, { warn }).refreshUser(USER);
    expect(warnings).toEqual([
      "[google-calendar] refresh unavailable",
      "[google-calendar] connected user lookup unavailable",
      "[google-calendar] invalid_grant, connection removed",
    ]);
  });

  it("disconnects the user on invalid_grant (token mint rejected)", async () => {
    const tokens = connectedStore();
    const { fetchImpl } = makeFetch({
      token: () => ({ ok: false, status: 400, body: { error: "invalid_grant" } }),
    });
    const a = adapter(fetchImpl, tokens);
    await a.refreshUser(USER);
    expect(await tokens.get(USER)).toBeNull(); // grant deleted
    expect(a.getCurrentMeeting(USER, NOW)).toBeNull();
  });

  it("degrades to no meetings (keeps grant) on a transient 5xx", async () => {
    const tokens = connectedStore();
    const { fetchImpl } = makeFetch({
      events: () => ({ ok: false, status: 503, body: {} }),
    });
    const a = adapter(fetchImpl, tokens);
    await a.refreshUser(USER);
    expect(await tokens.get(USER)).not.toBeNull(); // grant preserved
    expect(a.getCurrentMeeting(USER, NOW)).toBeNull();
  });
});

describe("GoogleCalendarAdapter — meetLink extraction", () => {
  const base = {
    id: "ev1",
    status: "confirmed",
    summary: "Sync",
    start: { dateTime: iso(NOW - 1000) },
    end: { dateTime: iso(NOW + 1000) },
  };

  async function linkFor(extra: Record<string, unknown>): Promise<string | undefined> {
    const tokens = connectedStore();
    const { fetchImpl } = makeFetch({ events: () => eventsBody([{ ...base, ...extra }]) });
    const a = adapter(fetchImpl, tokens);
    await a.refreshUser(USER);
    return a.getCurrentMeeting(USER, NOW)?.meetLink;
  }

  it("uses hangoutLink when present", async () => {
    expect(await linkFor({ hangoutLink: "https://meet.google.com/abc-defg-hij" })).toBe(
      "https://meet.google.com/abc-defg-hij",
    );
  });

  it("falls back to a video conferenceData entry point", async () => {
    expect(
      await linkFor({
        conferenceData: {
          entryPoints: [
            { entryPointType: "phone", uri: "tel:+1" },
            { entryPointType: "video", uri: "https://meet.google.com/xyz" },
          ],
        },
      }),
    ).toBe("https://meet.google.com/xyz");
  });

  it("prefers hangoutLink over conferenceData", async () => {
    expect(
      await linkFor({
        hangoutLink: "https://meet.google.com/primary",
        conferenceData: { entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/secondary" }] },
      }),
    ).toBe("https://meet.google.com/primary");
  });

  it("omits meetLink when no link exists", async () => {
    expect(await linkFor({})).toBeUndefined();
  });
});

describe("GoogleCalendarAdapter — titles-off mode", () => {
  it("replaces titles with 'Busy' when includeTitles=false", async () => {
    const tokens = connectedStore();
    const items = [
      {
        id: "ev1",
        status: "confirmed",
        summary: "Confidential 1:1",
        start: { dateTime: iso(NOW - 1000) },
        end: { dateTime: iso(NOW + 1000) },
      },
    ];
    const { fetchImpl } = makeFetch({ events: () => eventsBody(items) });
    const a = adapter(fetchImpl, tokens, { includeTitles: false });
    await a.refreshUser(USER);
    expect(a.getCurrentMeeting(USER, NOW)?.title).toBe("Busy");
  });
});

describe("GoogleCalendarAdapter — create Google Meet-backed events", () => {
  it("offers a room only to the selected identity when two calendar grants see the same copy", async () => {
    const other = "google:other";
    const live = { id: "shared", summary: "Personal event", status: "confirmed",
      start: { dateTime: iso(NOW - 60_000) }, end: { dateTime: iso(NOW + 120_000) } };
    const tokens = new InMemoryGoogleTokenStore();
    for (const userId of [USER, other]) {
      tokens.save(userId, { refreshToken: "grant-" + userId, email: "shared@example.invalid" });
    }
    const rooms = new OfficeMeetingRooms(buildDefaultBuilding);
    const google = adapter(makeFetch({ events: () => eventsBody([{
      ...live, location: "PixelOffice - Cabin NW", hangoutLink: "https://meet.example.invalid/personal",
      extendedProperties: { shared: { pixelOfficeFloorId: "floor-1" } },
    }]) }).fetchImpl, tokens);
    const office = new MockCalendarAdapter();
    const local = office.createMeeting({
      title: "Local planning", startTime: NOW, durationMinutes: 1,
      roomName: "Cabin NW", roomFloorId: "floor-1", participantIds: [USER, "organizer"],
      audience: { kind: "office-selected", count: 2 },
    }, NOW);
    await google.refreshAll();
    const combined = new CompositeCalendarAdapter(google, office, rooms);
    const presence = new PresenceService(combined, new EventService());
    for (const userId of [USER, other]) {
      presence.track(userId, userId, NOW);
      expect(google.getCurrentMeeting(userId, NOW)?.roomName).toBe("");
    }
    const selected = presence.welcomeMeeting(USER, NOW)!;
    const personal = presence.welcomeMeeting(other, NOW)!;
    expect(selected).toEqual({ ...local, id: expect.any(String), participantIds: [USER] });
    expect(personal).toMatchObject({
      title: live.summary, roomName: "", participantIds: [other],
      audience: { kind: "personal-calendar" }, meetLink: "https://meet.example.invalid/personal",
    });
    expect(personal).not.toHaveProperty("roomFloorId");
    expect(personal.id).not.toBe(selected.id);
    const click = { meetingId: selected.id, roomName: selected.roomName, roomFloorId: selected.roomFloorId };
    expect(presence.meetingForJoin(USER, click, NOW)).toEqual(selected);
    expect(presence.meetingForJoin(other, click, NOW)).toBeNull();
    expect(presence.meetingForJoin(other, { ...click, meetingId: personal.id }, NOW)).toBeNull();
    presence.tick(NOW);
    for (const userId of [USER, other]) {
      expect(presence.getPresence(userId)?.state).toBe("IN_MEETING");
    }
    expect(presence.meetingForJoin(USER, click, local.endTime)).toBeNull();
    expect(combined.getCurrentMeeting(USER, local.endTime)?.roomName).toBe("");
  });

  it("keeps organizer, refreshed and selected office views distinct for the same scheduled event", async () => {
    const entry = {
      id: "created", status: "confirmed", summary: "Planning", start: { dateTime: iso(NOW) },
      end: { dateTime: iso(NOW + 30 * 60_000) },
      attendees: [{ self: true }, { email: "guest@example.invalid" }, { email: "other@example.invalid" }],
    };
    let published = false;
    const google = adapter(async (url, init) => {
      if (url.includes("/token")) return resp({ ok: true, status: 200, body: { access_token: "AT", expires_in: 3600 } });
      if (init?.method === "POST") {
        published = true;
        return resp({ ok: true, status: 200, body: entry });
      }
      return resp(eventsBody(published ? [entry] : []));
    }, connectedStore());
    const office = new MockCalendarAdapter();
    const scheduler = new OfficeMeetingScheduler({
      users: new InMemoryUserRepository(), office, online: () => [], calendar: () => google,
      rooms: { choose: () => ({ roomName: "" }), list: () => [] },
      resourceEmails: () => undefined, reportFallback: vi.fn(),
    });
    await google.refreshUser(USER);
    const receipt = await scheduler.schedule({
      title: entry.summary, recipientMode: "selected", participantIds: ["first", "first", "second"],
    }, { sub: USER }, NOW);
    expect(receipt.source).toBe("google");
    expect(receipt.meeting.participantIds).toEqual(["first", "second", USER]);
    expect(receipt.meeting.audience).toEqual({ kind: "office-selected", count: 3 });
    expect(receipt.meeting.id).not.toBe(entry.id);
    expect(receipt.meeting).toEqual(office.getCurrentMeeting(USER, NOW));
    const personal = google.getCurrentMeeting(USER, NOW)!;
    expect(personal.participantIds).toEqual([USER]);
    expect(personal.audience).toEqual({ kind: "personal-calendar" });
    await google.refreshUser(USER);
    expect(google.getCurrentMeeting(USER, NOW)).toEqual(personal);
    expect(JSON.stringify(personal)).not.toContain("example.invalid");
    const calendars = new CompositeCalendarAdapter(google, office, new OfficeMeetingRooms(buildDefaultBuilding));
    expect(calendars.getCurrentMeeting(USER, NOW)).toMatchObject({
      id: office.getCurrentMeeting(USER, NOW)!.id, audience: { kind: "office-selected", count: 3 },
      participantIds: [USER],
    });
    expect(calendars.getCurrentMeeting("second", NOW)?.audience).toEqual({ kind: "office-selected", count: 3 });
    expect(calendars.getCurrentMeeting("unknown", NOW)).toBeNull();
  });

  it.each([true, false])("links only a confirmed occurrence, with calendar titles enabled=%s", async includeTitles => {
    const tokens = connectedStore();
    const rooms = new OfficeMeetingRooms(buildDefaultBuilding);
    const office = new MockCalendarAdapter();
    const startTime = NOW + 10_000;
    const link = "https://meet.example.invalid/initial";
    const issued = {
      id: "provider-event", iCalUID: "uid@example.invalid", status: "confirmed", summary: "Planning",
      start: { dateTime: iso(startTime) }, end: { dateTime: iso(startTime + 30 * 60_000) },
      location: "PixelOffice - Cabin NW", extendedProperties: { shared: { pixelOfficeFloorId: "floor-1", pixelOfficeRef: "" } },
      hangoutLink: link,
    };
    let events: unknown[] = [];
    const google = adapter(async (url, init) => {
      if (url.includes("/token")) return resp({ ok: true, status: 200, body: { access_token: "AT", expires_in: 3600 } });
      if (init?.method !== "POST") return resp(eventsBody(events));
      const body = JSON.parse(init.body!);
      issued.extendedProperties = body.extendedProperties;
      expect(body.extendedProperties.shared.pixelOfficeRef).toMatch(/^[a-f0-9-]{36}$/);
      expect(JSON.stringify(body)).not.toContain("selected-id");
      expect(JSON.stringify(body)).not.toContain("meeting_");
      expect(body).not.toHaveProperty("officeMeeting");
      return resp({ ok: true, status: 200, body: issued });
    }, tokens, { includeTitles });
    await google.refreshUser(USER);
    const scheduler = new OfficeMeetingScheduler({
      users: new InMemoryUserRepository(), office, rooms, online: () => [], calendar: () => google,
      resourceEmails: () => undefined, reportFallback: vi.fn(),
    });
    const result = await scheduler.schedule({
      title: "Planning", startTime, roomName: "Cabin NW", roomFloorId: "floor-1",
      recipientMode: "selected", participantIds: ["selected-id"],
    }, { sub: USER }, NOW);
    const local = office.getCurrentMeeting(USER, startTime)!;
    const combined = new CompositeCalendarAdapter(google, office, rooms);
    expect(result.meeting).toEqual({ ...local, meetLink: link });
    expect(result.meeting.id).not.toBe(issued.id);
    expect(JSON.stringify(result.meeting)).not.toContain(issued.extendedProperties.shared.pixelOfficeRef);
    expect(google.getUpcomingMeetings(USER, NOW)).toMatchObject([{ id: issued.id, roomName: "" }]);
    expect(combined.getUpcomingMeetings(USER, NOW)).toEqual([{ ...local, participantIds: [USER], meetLink: link }]);
    expect(combined.getUpcomingMeetings("selected-id", NOW)).toEqual([{ ...local, participantIds: ["selected-id"], meetLink: link }]);
    expect(combined.getUpcomingMeetings("uninvited", NOW)).toEqual([]);
    const freshOffice = new CompositeCalendarAdapter(google, new MockCalendarAdapter(), rooms);
    expect(freshOffice.getUpcomingMeetings(USER, NOW)).toMatchObject([{ id: issued.id, roomName: "" }]);
    const presence = new PresenceService(combined, new EventService());
    const updated = vi.fn();
    presence.on("meeting-updated", updated);
    presence.track("seat", "selected-id", NOW);
    const first = presence.welcomeMeeting("seat", startTime)!;
    const display = presence.currentMeetingDisplay("seat")!;
    const join = { meetingId: first.id, roomName: first.roomName, roomFloorId: first.roomFloorId };
    expect(first.meetLink).toBe(link);
    const revised = "https://meet.example.invalid/revised";
    events = [{ ...issued, hangoutLink: revised }];
    await google.refreshUser(USER);
    expect(presence.meetingForJoin("seat", join, startTime)?.meetLink).toBe(revised);
    expect(updated).toHaveBeenCalledWith({ sessionId: "seat", display: { ...display, revision: 1, meetLink: revised } });
    events = [{ ...issued, status: "cancelled" }];
    await google.refreshUser(USER);
    presence.tick(startTime);
    const after = presence.currentMeetingDisplay("seat")!;
    expect(after).toMatchObject({ meetingDisplayId: display.meetingDisplayId, revision: 2 });
    expect(after).not.toHaveProperty("meetLink");
    expect(presence.meetingForJoin("seat", join, startTime)?.id).toBe(first.id);

    // Edited, copied, declined or recurring events remain independent.
    for (const changes of [
      { id: "copied" }, { iCalUID: "different" }, { iCalUID: undefined },
      { originalStartTime: { dateTime: iso(startTime - 86_400_000) } }, { recurringEventId: "series" },
      { extendedProperties: undefined }, { extendedProperties: { shared: { pixelOfficeRef: "unconfirmed" } } },
      { location: "Home" }, { start: { dateTime: iso(startTime + 1000) } },
      { end: { dateTime: iso(startTime + 60_000) } },
      { attendees: [{ self: true, responseStatus: "declined" }] },
    ]) {
      events = [{ ...issued, ...changes }];
      await google.refreshUser(USER);
      expect(combined.getCurrentMeeting("selected-id", startTime)).toEqual({ ...local, participantIds: ["selected-id"] });
      const items = combined.getUpcomingMeetings(USER, NOW);
      expect(items).toHaveLength("attendees" in changes ? 1 : 2);
      expect(items.find(item => item.id === local.id)).not.toHaveProperty("meetLink");
    }
    events = [issued];
    await google.refreshUser(USER);
    google.invalidateGrant(USER);
    expect(combined.getCurrentMeeting("selected-id", startTime)).not.toHaveProperty("meetLink");
    expect(combined.getCurrentMeeting("selected-id", startTime)?.roomName).toBe("Cabin NW");
    expect(google.getCurrentMeeting(USER, startTime)).toBeNull();
  });

  it.each(["lookup", "mint", "insert", "response"])("fences a retired organizer grant during %s without replaying the write", async step => {
    const tokens = new InMemoryGoogleTokenStore();
    tokens.save(USER, { refreshToken: "old", connectedAtMs: NOW });
    const dispatched = vi.fn();
    let release!: () => void, reached!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const sent = new Promise<void>(resolve => { reached = resolve; });
    const pause = async (at: string) => {
      if (step === at) { reached(); await hold; }
    };
    const google = adapter(async (url, init) => {
      if (url.includes("/token")) {
        await pause("mint");
        return resp({ ok: true, status: 200, body: { access_token: "AT", expires_in: 3600 } });
      }
      if (init?.method !== "POST") return resp(eventsBody([]));
      dispatched();
      await pause("insert");
      const body = { ...JSON.parse(init.body!), id: "delivered", status: "confirmed", hangoutLink: "https://meet.example.invalid/stale" };
      return { ...resp({ ok: true, status: 200, body }), json: async () => { await pause("response"); return body; } };
    }, tokens);
    if (step !== "mint") await google.refreshUser(USER);
    const office = new MockCalendarAdapter();
    const scheduler = new OfficeMeetingScheduler({
      users: { invitationAddresses: async () => { await pause("lookup"); return new Map(); } },
      office, rooms: new OfficeMeetingRooms(buildDefaultBuilding), online: () => [], calendar: () => google,
      resourceEmails: () => undefined, reportFallback: vi.fn(),
    });
    const pending = scheduler.schedule({ title: "Local", recipientMode: "selected", participantIds: ["selected"] },
      { sub: USER }, NOW);
    await sent;
    const local = office.getCurrentMeeting("selected", NOW)!;
    if (step === "lookup" || step === "insert") tokens.delete(USER);
    else tokens.save(USER, { refreshToken: "replacement", connectedAtMs: NOW + 1 });
    release();
    const result = await pending;
    expect(dispatched).toHaveBeenCalledTimes(step === "insert" || step === "response" ? 1 : 0);
    expect(result).toEqual({ meeting: local, source: "mock", calendar: { status: "unconfirmed" } });
    expect(office.activeMeetings(NOW)).toEqual([local]);
    expect(google.getCurrentMeeting(USER, NOW)).toBeNull();
    expect(tokens.get(USER)?.refreshToken).toBe(step === "lookup" || step === "insert" ? undefined : "replacement");
  });

  it.each(["start", "end"])("does not bind a confirmed insert with an invalid %s to the local occurrence", async field => {
    const insert = vi.fn();
    const google = adapter(async (url, init) => {
      if (url.includes("/token")) return resp({ ok: true, status: 200, body: { access_token: "AT", expires_in: 3600 } });
      if (init?.method !== "POST") return resp(eventsBody([]));
      insert();
      return resp({ ok: true, status: 200, body: {
        ...JSON.parse(init.body!), id: "event", status: "confirmed", [field]: { dateTime: "invalid" },
        hangoutLink: "https://meet.example.invalid/incorrect",
      } });
    }, connectedStore());
    await google.refreshUser(USER);
    const office = new MockCalendarAdapter();
    const rooms = new OfficeMeetingRooms(buildDefaultBuilding);
    const scheduler = new OfficeMeetingScheduler({
      users: new InMemoryUserRepository(), office, rooms, online: () => [], calendar: () => google,
      resourceEmails: () => undefined, reportFallback: vi.fn(),
    });
    const receipt = await scheduler.schedule({
      title: "Review", roomName: "Cabin NW", roomFloorId: "floor-1",
      recipientMode: "selected", participantIds: ["selected"],
    }, { sub: USER }, NOW);
    const local = office.getCurrentMeeting("selected", NOW)!;
    expect(insert).toHaveBeenCalledOnce();
    expect(receipt).toEqual({ meeting: local, source: "mock", calendar: { status: "unconfirmed" } });
    expect(office.activeMeetings(NOW)).toEqual([local]);
    expect(google.getCurrentMeeting(USER, NOW)).toBeNull();
    expect(google.linkedOccurrence(local, USER, NOW)).toBeUndefined();
    expect(new CompositeCalendarAdapter(google, office, rooms).getCurrentMeeting("selected", NOW)?.meetLink)
      .toBeUndefined();
  });

  it("does not synthesize a provider ID or attach a link to an unconfirmed response", async () => {
    const calls = vi.fn();
    const google = adapter(async (url, init) => {
      if (url.includes("/token")) return resp({ ok: true, status: 200, body: { access_token: "AT", expires_in: 3600 } });
      calls();
      return resp({ ok: true, status: 200, body: { ...JSON.parse(init!.body!), hangoutLink: "https://meet.example.invalid/unknown" } });
    }, connectedStore());
    const office = new MockCalendarAdapter();
    const scheduler = new OfficeMeetingScheduler({
      users: new InMemoryUserRepository(), office, rooms: new OfficeMeetingRooms(buildDefaultBuilding),
      online: () => [], calendar: () => google, resourceEmails: () => undefined, reportFallback: vi.fn(),
    });
    const result = await scheduler.schedule({ title: "Review", recipientMode: "selected", participantIds: ["selected"] },
      { sub: USER }, NOW);
    expect(calls).toHaveBeenCalledOnce();
    expect(result.calendar).toEqual({ status: "unconfirmed" });
    expect(result.meeting).toEqual(office.getCurrentMeeting("selected", NOW));
    expect(result.meeting).not.toHaveProperty("meetLink");
  });

  it.each(["retire attendee", "retire organizer", "replace organizer"])(
    "resolves the entire audience after a delayed token refresh (%s)", async change => {
      const users = new InMemoryUserRepository();
      const bind = async (id: string, email: string | null) => users.saveIdentity(
        { id, name: "Synthetic", department: "Engineering", avatarId: "ruby" },
        { revision: await users.beginSignIn(), email },
      );
      await bind(USER, "owner@example.invalid");
      await bind("first", "old@example.invalid");
      await bind("second", "other@example.invalid");
      const snapshot = vi.spyOn(users, "invitationAddresses");
      let release!: () => void, started!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const refreshing = new Promise<void>(resolve => { started = resolve; });
      const insert = vi.fn();
      const google = adapter(async (url, init) => {
        if (url.includes("/token")) {
          started();
          await wait;
          return resp({ ok: true, status: 200, body: { access_token: "AT", expires_in: 3600 } });
        }
        insert(JSON.parse(init!.body!).attendees ?? []);
        // A retirement after the event has been sent cannot retract the request.
        await bind("second", null);
        return resp({ ok: true, status: 200, body: { id: "scheduled" } });
      }, connectedStore());
      const office = new MockCalendarAdapter();
      const scheduler = new OfficeMeetingScheduler({
        users, office, online: () => [], calendar: () => google,
        rooms: { choose: () => ({ roomName: "A", roomFloorId: "library" }), list: () => [] },
        resourceEmails: () => undefined, reportFallback: vi.fn(),
      });
      const pending = scheduler.schedule({
        title: "Review", recipientMode: "selected", participantIds: ["first", "second"],
      }, { sub: USER }, NOW);
      await refreshing;
      expect(snapshot).not.toHaveBeenCalled();
      const firstOffer = office.getCurrentMeeting("first", NOW)!;
      expect(firstOffer).toMatchObject({ title: "Review", roomName: "A", roomFloorId: "library" });
      await bind("second", "new@example.invalid");
      if (change === "retire attendee") await bind("first", null);
      else await bind(USER, change === "retire organizer" ? null : "old@example.invalid");
      release();
      const result = await pending;
      expect(result.meeting.id).toBe(firstOffer.id);
      expect(result.meeting.id).not.toBe("scheduled");
      const skip = change === "retire organizer";
      expect(snapshot.mock.calls).toEqual([[[USER, "first", "second"]]]);
      expect(insert.mock.calls).toEqual([[skip ? [] : [{ email: "new@example.invalid" }]]]);
      expect(result.calendar).toEqual({ status: "created", requestedAddresses: skip ? 0 : 1, omitted: skip ? 2 : 1 });
      expect(office.getCurrentMeeting("first", NOW)?.participantIds).toEqual(["first", "second", USER]);
      expect(office.getCurrentMeeting("unknown", NOW)).toBeNull();
    },
  );

  it("inserts a primary-calendar event with a unique Meet conference request", async () => {
    const tokens = connectedStore();
    const calls: Array<{ url: string; init: { method?: string; headers?: Record<string, string>; body?: string } }> = [];
    const fetchImpl: FetchLike = async (input: string, init?: unknown) => {
      const narrowed = init as { method?: string; headers?: Record<string, string>; body?: string } | undefined;
      calls.push({ url: input, init: narrowed ?? {} });
      if (input.includes("/token")) {
        return resp({ ok: true, status: 200, body: { access_token: "AT", expires_in: 3600 } });
      }
      return resp({
        ok: true,
        status: 200,
        body: {
          id: "gcal-created",
          summary: "Design Review",
          start: { dateTime: iso(NOW + 60_000) },
          end: { dateTime: iso(NOW + 31 * 60_000) },
          hangoutLink: "https://meet.google.com/new-link",
        },
      });
    };
    const a = adapter(fetchImpl, tokens);

    const meeting = await a.createMeeting({
      organizerUserId: USER,
      title: "Design Review",
      startTime: NOW + 60_000,
      endTime: NOW + 31 * 60_000,
      roomName: "Meeting Room B",
      roomFloorId: "floor-2",
      resolveAttendeeEmails: async () => ["a@example.com", "b@example.com", " A@example.com ", "room@example.com"],
      roomEmail: " Room@Example.com ",
    });

    expect(meeting).toMatchObject({
      id: "gcal-created",
      title: "Design Review",
      startTime: NOW + 60_000,
      endTime: NOW + 31 * 60_000,
      participantIds: [USER],
      roomName: "",
      meetLink: "https://meet.google.com/new-link",
    });

    const insert = calls.find((c) => c.url.includes("/calendar/v3/calendars/primary/events"));
    expect(insert?.url).toContain("conferenceDataVersion=1");
    expect(insert?.url).toContain("sendUpdates=all");
    expect(insert?.init.method).toBe("POST");
    expect(insert?.init.headers?.Authorization).toBe("Bearer AT");
    const body = JSON.parse(insert?.init.body ?? "{}");
    expect(body).toMatchObject({
      summary: "Design Review",
      location: "PixelOffice - Meeting Room B",
      extendedProperties: { shared: { pixelOfficeFloorId: "floor-2" } },
      start: { dateTime: iso(NOW + 60_000) },
      end: { dateTime: iso(NOW + 31 * 60_000) },
      attendees: [
        { email: "a@example.com" }, { email: "b@example.com" },
        { email: "room@example.com", resource: true },
      ],
    });
    expect(body.conferenceData.createRequest.requestId).toMatch(/^pixeloffice-/);
  });
});

describe("GoogleCalendarAdapter — refreshAll prunes disconnected users", () => {
  it("drops cache for a user no longer in connectedUserIds", async () => {
    const tokens = connectedStore();
    const live = {
      id: "ev1",
      status: "confirmed",
      summary: "X",
      start: { dateTime: iso(NOW - 1000) },
      end: { dateTime: iso(NOW + 1000) },
    };
    const { fetchImpl } = makeFetch({ events: () => eventsBody([live]) });
    const a = adapter(fetchImpl, tokens);
    await a.refreshAll();
    expect(a.getCurrentMeeting(USER, NOW)?.id).toBe("ev1");

    await tokens.delete(USER);
    await a.refreshAll();
    expect(a.getCurrentMeeting(USER, NOW)).toBeNull();
  });
});

describe("GoogleCalendarAdapter — complete bounded pagination", () => {
  const live = { id: "active", summary: "Known", status: "confirmed",
    start: { dateTime: iso(NOW - 60_000) }, end: { dateTime: iso(NOW + 600_000) } };
  const upcoming = { ...live, id: "future", start: { dateTime: iso(NOW + 5000) },
    end: { dateTime: iso(NOW + 50_000) } };
  const page = (items: unknown[], nextPageToken?: unknown) => resp({
    ok: true, status: 200, body: { items, ...(nextPageToken !== undefined && { nextPageToken }) },
  });
  const minted = (access_token = "AT") => resp({ ok: true, status: 200, body: { access_token, expires_in: 3600 } });

  it.each([true, false])("refreshes a created occurrence only from a complete snapshot (titles %s)", async includeTitles => {
    const rooms = new OfficeMeetingRooms(() => buildDefaultBuilding());
    const destination = rooms.choose(undefined, undefined, 1)!;
    const original = {
      ...live, id: "series_1", location: "PixelOffice - " + destination.roomName,
      extendedProperties: { shared: { pixelOfficeFloorId: destination.roomFloorId } },
      hangoutLink: "https://meet.example.test/original",
    };
    let items: unknown[] = [];
    let partial = false;
    const calendar = adapter(async (url, init) => {
      if (url.includes("/token")) return minted();
      if (init?.method === "POST") return resp({ ok: true, status: 200, body: original });
      if (url.includes("pageToken=")) return resp({ ok: false, status: 503, body: {} });
      return page(items, partial ? "next" : undefined);
    }, connectedStore(), { includeTitles });
    await calendar.refreshUser(USER);
    const created = await calendar.createMeeting({
      organizerUserId: USER, title: original.summary, ...destination, resolveAttendeeEmails: async () => [],
      startTime: NOW - 60_000, endTime: NOW + 600_000,
    });
    const presence = new PresenceService(calendar, new EventService());
    const changed = vi.fn(), started = vi.fn(), ended = vi.fn();
    presence.on("meeting-updated", changed);
    presence.on("meeting-started", started);
    presence.on("meeting-ended", ended);
    presence.track("session", USER, NOW);
    expect(presence.welcomeMeeting("session", NOW)).toEqual(created);
    const initial = presence.currentMeetingDisplay("session")!;
    const refresh = async (...events: unknown[]) => {
      items = events;
      await calendar.refreshUser(USER);
      presence.tick(NOW);
      presence.tick(NOW);
    };
    await refresh(original);
    expect(changed).not.toHaveBeenCalled();
    const edited = { ...original, summary: "Retrospective", start: { dateTime: iso(NOW - 30_000) },
      end: { dateTime: iso(NOW + 900_000) }, hangoutLink: "https://meet.example.test/revised" };
    await refresh(edited);
    await refresh(edited);
    const display = { meetingId: original.id, meetingDisplayId: initial.meetingDisplayId,
      audience: { kind: "personal-calendar" },
      title: includeTitles ? edited.summary : "Busy", startTime: NOW - 30_000, endTime: NOW + 900_000 };
    expect(changed.mock.calls).toEqual([[{ sessionId: "session",
      display: { ...display, revision: 1, meetLink: edited.hangoutLink } }]]);
    const removed = { ...edited, hangoutLink: undefined };
    await refresh(removed);
    expect(changed).toHaveBeenLastCalledWith({ sessionId: "session", display: { ...display, revision: 2 } });
    expect(started).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
    partial = true;
    await refresh({ ...original, summary: "Incomplete" });
    expect(presence.currentMeetingDisplay("session")).toBeUndefined();
    expect(ended.mock.calls).toEqual([[{ sessionId: "session", meetingId: original.id, unconfirmed: true }]]);
    partial = false;
    await refresh(removed);
    expect(presence.currentMeetingDisplay("session")?.meetingDisplayId).not.toBe(initial.meetingDisplayId);
    await refresh({ ...removed, id: "series_2" });
    expect(started.mock.calls.map(([{ meeting }]) => meeting.id)).toEqual(["series_1", "series_2"]);
    await refresh({ ...removed, id: "series_2", status: "cancelled" });
    expect(ended).toHaveBeenLastCalledWith({ sessionId: "session", meetingId: "series_2" });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("follows a filtered first page, freezes the window, deduplicates exact IDs and keeps time-coincident occurrences separate", async () => {
    let wall = NOW;
    const urls: URL[] = [], token = vi.fn();
    const calendar = adapter(async url => {
      if (url.includes("/token")) { token(); wall += 200; return minted(); }
      urls.push(new URL(url));
      wall += 500;
      if (urls.length === 1) return page([{ ...live, id: "ignored", transparency: "transparent" }], "opaque+/=1");
      if (urls.length === 2) return page([live, upcoming], "opaque+/=2");
      return page([upcoming, { ...upcoming, id: "another-occurrence" }]);
    }, connectedStore(), { now: () => wall });
    await calendar.refreshUser(USER);
    expect(urls).toHaveLength(3);
    expect(token).toHaveBeenCalledOnce();
    expect(urls.map(url => url.searchParams.get("timeMin"))).toEqual([iso(NOW), iso(NOW), iso(NOW)]);
    expect(new Set(urls.map(url => url.searchParams.get("timeMax"))).size).toBe(1);
    expect(urls.map(url => url.searchParams.get("pageToken"))).toEqual([null, "opaque+/=1", "opaque+/=2"]);
    expect(calendar.readCurrentMeeting(USER, NOW)).toMatchObject({ freshness: "fresh", meeting: { id: live.id } });
    expect(calendar.getUpcomingMeetings(USER, NOW).map(m => m.id)).toEqual(["future", "another-occurrence"]);
  });

  it("never commits a partial first page or treats a later failure as a complete empty calendar", async () => {
    let calls = 0, release!: (value: ReturnType<typeof resp>) => void, entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<ReturnType<typeof resp>>(resolve => { release = resolve; });
    const calendar = adapter(async url => {
      if (url.includes("/token")) return minted();
      if (++calls === 1) return page([live], "p2");
      entered(); return held;
    }, connectedStore());
    const pending = calendar.refreshUser(USER);
    await waiting;
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
    release(resp({ ok: false, status: 503, body: {} }));
    await pending;
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
    expect(calendar.getUpcomingMeetings(USER, NOW)).toEqual([]);
    expect(calendar.readUpcomingMeetings(USER, NOW)).toEqual({ meetings: [], freshness: "unknown" });
  });

  it("withdraws stale personal details and neutralizes false available until a complete empty sweep succeeds", async () => {
    let calls = 0;
    const calendar = adapter(async url => {
      if (url.includes("/token")) return minted();
      switch (++calls) {
        case 1: return page([live]);
        case 2: return page([{ ...upcoming, transparency: "transparent" }], "p2");
        case 3: return resp({ ok: false, status: 503, body: {} });
        default: return page([]);
      }
    }, connectedStore());
    const presence = new PresenceService(calendar, new EventService());
    presence.track("s", USER, NOW);
    await calendar.refreshUser(USER);
    presence.tick(NOW);
    expect(presence.getPresence("s")).toEqual({ state: "IN_MEETING", source: "CALENDAR" });
    expect(presence.currentMeetingDisplay("s")?.meetingId).toBe(live.id);
    expect(presence.meetingForJoin("s", { meetingId: live.id }, NOW)).toBeNull();
    await calendar.refreshUser(USER);
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
    expect(presence.meetingForJoin("s", { meetingId: live.id }, NOW)).toBeNull();
    presence.tick(NOW);
    expect(presence.getPresence("s")).toEqual({ state: "UNKNOWN", source: "SYSTEM" });
    presence.setManual("s", "FOCUS");
    presence.tick(NOW);
    expect(presence.getPresence("s")).toEqual({ state: "FOCUS", source: "MANUAL" });
    presence.setManual("s", "AVAILABLE");
    await calendar.refreshUser(USER);
    presence.tick(NOW);
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "fresh" });
    expect(presence.getPresence("s")).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
  });

  it("keeps a valid local invitation when external provider freshness is unknown", async () => {
    const google = adapter(async url => url.includes("/token") ? minted() : resp({ ok: false, status: 503, body: {} }),
      connectedStore());
    await google.refreshUser(USER);
    const local: import("./calendar-adapter").CalendarAdapter = {
      getCurrentMeeting: () => ({ id: "local", title: "Office meeting", startTime: NOW - 1,
        endTime: NOW + 1000, participantIds: [USER], roomName: "Cabin NW" }),
      getUpcomingMeetings: () => [{ id: "local-upcoming", title: "Office meeting", startTime: NOW + 1,
        endTime: NOW + 1000, participantIds: [USER], roomName: "Cabin NW" }],
    };
    const cal = new CompositeCalendarAdapter(google, local, new OfficeMeetingRooms(buildDefaultBuilding));
    const presence = new PresenceService(cal, new EventService());
    presence.track("s", USER, NOW);
    presence.tick(NOW);
    expect(cal.readCurrentMeeting(USER, NOW)).toMatchObject({ freshness: "unknown", meeting: { id: "local" } });
    expect(cal.readUpcomingMeetings(USER, NOW)).toMatchObject({ freshness: "unknown", meetings: [{ id: "local-upcoming" }] });
    expect(presence.getPresence("s")).toEqual({ state: "IN_MEETING", source: "CALENDAR" });
    const offered = presence.welcomeMeeting("s", NOW)!;
    expect(offered.id).not.toBe("local");
    expect(presence.meetingForJoin("s", { meetingId: offered.id }, NOW)).toEqual(offered);
  });

  it.each([false, true])(
    "only Google can confirm its own absence while the other calendar is unavailable (interrupted=%s)",
    async interrupted => {
      const end = NOW + 5000;
      let failed = false, otherFailed = false;
      const google = adapter(async url => {
        if (url.includes("/token")) return minted();
        return failed ? resp({ ok: false, status: 503, body: {} })
          : page([{ ...live, end: { dateTime: iso(end) } }]);
      }, connectedStore());
      const calendars = new CompositeCalendarAdapter(google, {
        getCurrentMeeting: () => null,
        getUpcomingMeetings: () => [],
        readCurrentMeeting: () => ({ meeting: null, freshness: otherFailed ? "unknown" : "fresh" }),
      }, new OfficeMeetingRooms(buildDefaultBuilding));
      const presence = new PresenceService(calendars, new EventService());
      const ended = vi.fn();
      presence.on("meeting-ended", ended);
      presence.track("s", USER, NOW);
      await google.refreshUser(USER);
      presence.tick(NOW);
      const { id: meetingId } = presence.welcomeMeeting("s", NOW)!;
      expect(google.getCurrentMeeting(USER, NOW)?.id).toBe(live.id);
      expect(meetingId).not.toBe(live.id);
      const request = { meetingId };
      expect(presence.meetingForJoin("s", request, NOW)).toBeNull();
      const confirmed = { sessionId: "s", meetingId };
      const withdrawal = { ...confirmed, unconfirmed: true };
      if (interrupted) {
        failed = true;
        await google.refreshUser(USER);
        presence.tick(end); // neither the cached end time nor the other source's empty read confirms it
        expect(ended.mock.calls).toEqual([[withdrawal]]);
        expect(presence.meetingForJoin("s", request, end)).toBeNull();
        otherFailed = true;
        presence.tick(end);
        expect(ended.mock.calls).toEqual([[withdrawal]]);
        failed = false;
        await google.refreshUser(USER);
      }
      otherFailed = true;
      presence.tick(end);
      presence.tick(end + 1);
      expect(ended.mock.calls).toEqual(interrupted ? [[withdrawal]] : [[confirmed]]);
      expect(presence.getPresence("s")).toEqual({ state: "UNKNOWN", source: "SYSTEM" });
    },
  );

  it.each([
    { token: null }, { token: "" }, { token: "space token" }, { token: "a".repeat(2049) },
    { token: 7 }, { token: {} },
  ])("rejects malformed nextPageToken without publishing first-page meetings", async ({ token }) => {
    let events = 0;
    const calendar = adapter(async url => {
      if (url.includes("/token")) return minted();
      events++; return page([live], token);
    }, connectedStore());
    await calendar.refreshUser(USER);
    expect(events).toBe(1);
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
  });

  it.each(["repeat", "cap"] as const)("bounds %s pagination and does not retain first-page readiness", async kind => {
    let events = 0;
    const calendar = adapter(async url => {
      if (url.includes("/token")) return minted();
      events++;
      return page([live], kind === "repeat" ? "same" : "token" + events);
    }, connectedStore());
    await calendar.refreshUser(USER);
    expect(events).toBe(kind === "repeat" ? 2 : 10);
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
  });

  it.each([
    {}, { items: null }, { items: { length: 0 } }, { items: [null] },
    { items: [{ ...live, id: undefined }] },
    { items: Array.from({ length: 51 }, () => live) },
  ])("rejects malformed/oversized events pages rather than certifying empty results", async body => {
    const calendar = adapter(async url => url.includes("/token") ? minted() :
      resp({ ok: true, status: 200, body }), connectedStore());
    await calendar.refreshUser(USER);
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
  });

  it("rejects conflicting duplicate occurrence state instead of selecting a potentially stale destination", async () => {
    let requests = 0;
    const calendar = adapter(async url => url.includes("/token") ? minted() :
      ++requests === 1 ? page([live], "second") : page([{ ...live, transparency: "transparent" }]), connectedStore());
    await calendar.refreshUser(USER);
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
  });

  it("refreshes credentials once on a later 401 and retries only that exact page", async () => {
    let tokens = 0;
    const list: Array<{ token: string | null; auth: unknown }> = [];
    const calendar = adapter(async (url, init) => {
      if (url.includes("/token")) return minted("AT" + ++tokens);
      const params = new URL(url).searchParams;
      list.push({ token: params.get("pageToken"), auth: init?.headers?.Authorization });
      if (list.length === 1) return page([], "p2");
      if (list.length === 2) return resp({ ok: false, status: 401, body: {} });
      return page([live]);
    }, connectedStore());
    await calendar.refreshUser(USER);
    expect(tokens).toBe(2);
    expect(list).toEqual([{ token: null, auth: "Bearer AT1" },
      { token: "p2", auth: "Bearer AT1" }, { token: "p2", auth: "Bearer AT2" }]);
    expect(calendar.readCurrentMeeting(USER, NOW)).toMatchObject({ freshness: "fresh", meeting: { id: "active" } });
  });

  it("does not refresh a second time or falsely certify partial results after repeated 401", async () => {
    let tokens = 0, events = 0;
    const calendar = adapter(async url => {
      if (url.includes("/token")) return minted("AT" + ++tokens);
      if (++events === 1) return page([live], "p2");
      return resp({ ok: false, status: 401, body: {} });
    }, connectedStore());
    await calendar.refreshUser(USER);
    expect({ tokens, events }).toEqual({ tokens: 2, events: 3 });
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
  });

  it("times out a hanging JSON body, aborts the request, and never commits its late result", async () => {
    vi.useFakeTimers();
    try {
      let events = 0, signal: AbortSignal | undefined;
      let entered!: () => void, release!: (value: unknown) => void;
      const reading = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<unknown>(resolve => { release = resolve; });
      const calendar = adapter(async (url, init) => {
        if (url.includes("/token")) return minted();
        if (++events === 1) return page([live], "p2");
        signal = (init as { signal?: AbortSignal } | undefined)?.signal;
        return { ...page([]), json: () => { entered(); return held; } };
      }, connectedStore());
      const pending = calendar.refreshUser(USER);
      await reading;
      await vi.advanceTimersByTimeAsync(5000);
      await pending;
      expect(signal?.aborted).toBe(true);
      expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
      release({ items: [live] });
      await Promise.resolve();
      expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
    } finally { vi.useRealTimers(); }
  });

  it("uses a total sweep deadline even if every individual network operation stays below its timeout", async () => {
    vi.useFakeTimers();
    try {
      let events = 0;
      const calendar = adapter(async url => {
        if (url.includes("/token")) return minted();
        const index = ++events;
        return { ...page([live]), json: async () => {
          await new Promise<void>(resolve => setTimeout(resolve, 4000));
          return { items: [live], nextPageToken: "p" + index };
        } };
      }, connectedStore());
      const pending = calendar.refreshUser(USER);
      await vi.advanceTimersByTimeAsync(15_001);
      await pending;
      expect(events).toBe(4);
      expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
    } finally { vi.useRealTimers(); }
  });

  it("coalesces overlapping polls and cancels late body completion on stop without a stale commit", async () => {
    let events = 0, entered!: () => void, release!: (value: unknown) => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<unknown>(resolve => { release = resolve; });
    const calendar = adapter(async url => {
      if (url.includes("/token")) return minted();
      if (++events === 1) return { ...page([live]), json: () => { entered(); return held; } };
      return page([]);
    }, connectedStore());
    const first = calendar.refreshAll();
    expect(calendar.refreshAll()).toBe(first);
    await reading;
    const user = calendar.refreshUser(USER);
    expect(calendar.refreshUser(USER)).toBe(user);
    calendar.stop();
    await first;
    await user;
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
    await calendar.refreshUser(USER);
    release({ items: [live] });
    await Promise.resolve();
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "fresh" });
    expect(events).toBe(2);
  });

  it("never fetches a later page with a visibly replaced grant and uses the new grant on the next sweep", async () => {
    const store = connectedStore();
    let events = 0;
    const refreshTokens: string[] = [];
    const calendar = adapter(async (url, init) => {
      if (url.includes("/token")) {
        refreshTokens.push(new URLSearchParams(init?.body).get("refresh_token")!);
        return minted("AT" + refreshTokens.length);
      }
      if (++events === 1) {
        await store.save(USER, { refreshToken: "RT-new", connectedAtMs: NOW + 1 });
        return page([live], "p2");
      }
      return page([]);
    }, store);
    await calendar.refreshUser(USER);
    expect(events).toBe(1);
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
    await calendar.refreshUser(USER);
    expect(refreshTokens).toEqual(["RT", "RT-new"]);
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "fresh" });
  });

  it("does not delete a replacement grant when the older credential reports invalid_grant", async () => {
    const store = connectedStore();
    const calendar = adapter(async () => {
      await store.save(USER, { refreshToken: "RT-new", connectedAtMs: NOW + 1 });
      return resp({ ok: false, status: 400, body: { error: "invalid_grant" } });
    }, store);
    await calendar.refreshUser(USER);
    expect((await store.get(USER))?.refreshToken).toBe("RT-new");
    expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
  });

  it("does not invent availability before the initial grant census succeeds or after its failure", async () => {
    const store = connectedStore();
    const normal = store.connectedUserIds.bind(store);
    let release!: (ids: string[]) => void;
    const held = new Promise<string[]>(resolve => { release = resolve; });
    store.connectedUserIds = () => held;
    const calendar = adapter(async url => url.includes("/token") ? minted() : page([live]), store);
    const presence = new PresenceService(calendar, new EventService());
    presence.track("busy", USER, NOW);
    presence.track("other", "unconnected", NOW);

    vi.useFakeTimers();
    try {
      const first = calendar.refreshAll();
      presence.tick(NOW);
      expect(presence.getPresence("busy")).toEqual({ state: "UNKNOWN", source: "SYSTEM" });
      expect(presence.getPresence("other")).toEqual({ state: "UNKNOWN", source: "SYSTEM" });
      expect(calendar.readUpcomingMeetings(USER, NOW)).toEqual({ meetings: [], freshness: "unknown" });
      presence.setManual("busy", "FOCUS");
      presence.tick(NOW);
      expect(presence.getPresence("busy")).toEqual({ state: "FOCUS", source: "MANUAL" });
      presence.setManual("busy", "AVAILABLE");
      await vi.advanceTimersByTimeAsync(5000);
      await first;
      release([USER]); // late completion of the abandoned census cannot certify absence
      await Promise.resolve();
      presence.tick(NOW);
      expect(presence.getPresence("busy")).toEqual({ state: "UNKNOWN", source: "SYSTEM" });
      expect(presence.getPresence("other")).toEqual({ state: "UNKNOWN", source: "SYSTEM" });

      store.connectedUserIds = async () => { throw Error("store unavailable"); };
      await calendar.refreshAll();
      expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unknown" });
      expect(calendar.readCurrentMeeting("unconnected", NOW)).toEqual({ meeting: null, freshness: "unknown" });

      store.connectedUserIds = normal;
      await calendar.refreshAll();
      presence.tick(NOW);
      expect(presence.getPresence("busy")).toEqual({ state: "IN_MEETING", source: "CALENDAR" });
      expect(presence.getPresence("other")).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
      expect(calendar.readCurrentMeeting("unconnected", NOW)).toEqual({ meeting: null, freshness: "unconnected" });

      store.connectedUserIds = async () => { throw Error("store unavailable"); };
      await calendar.refreshAll();
      presence.tick(NOW);
      expect(presence.getPresence("busy")).toEqual({ state: "UNKNOWN", source: "SYSTEM" });
      expect(presence.getPresence("other")).toEqual({ state: "UNKNOWN", source: "SYSTEM" });
      await store.delete(USER);
      store.connectedUserIds = normal;
      await calendar.refreshAll();
      presence.tick(NOW);
      expect(presence.getPresence("busy")).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
      expect(calendar.readCurrentMeeting(USER, NOW)).toEqual({ meeting: null, freshness: "unconnected" });
    } finally { vi.useRealTimers(); }
  });

  it("expires absence evidence and invalidates it on stop, without relying on wall-clock progress", async () => {
    let monotonic = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    try {
      const calendar = adapter(async url => url.includes("/token") ? minted() : page([]), connectedStore());
      await calendar.refreshAll();
      expect(calendar.calendarFreshness("unconnected", NOW)).toBe("unconnected");
      monotonic += 90_000;
      expect(calendar.calendarFreshness("unconnected", NOW)).toBe("unknown");
      await calendar.refreshAll();
      expect(calendar.calendarFreshness("unconnected", NOW)).toBe("unconnected");
      calendar.stop();
      expect(calendar.calendarFreshness("unconnected", NOW)).toBe("unknown");
    } finally { clock.mockRestore(); }
  });

  it("expires a complete snapshot without mislabeling stale absence, and leaves census-confirmed unconnected users unchanged", async () => {
    const calendar = adapter(async url => url.includes("/token") ? minted() : page([live]), connectedStore(),
      { pollIntervalMs: 45_000 });
    await calendar.refreshAll();
    expect(calendar.readCurrentMeeting(USER, NOW).freshness).toBe("fresh");
    expect(calendar.readCurrentMeeting(USER, NOW + 90_000)).toEqual({ meeting: null, freshness: "unknown" });
    expect(calendar.readCurrentMeeting("unconnected", NOW)).toEqual({ meeting: null, freshness: "unconnected" });
    const presence = new PresenceService(calendar, new EventService());
    presence.track("other", "unconnected", NOW);
    presence.tick(NOW);
    expect(presence.getPresence("other")).toEqual({ state: "AVAILABLE", source: "SYSTEM" });
  });
});
