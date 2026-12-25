// ---------------------------------------------------------------------------
// GoogleCalendarAdapter — filtering rules, windowing, token mint/retry/disconnect,
// meetLink extraction, titles-off. All fetch is mocked; no network.
// ---------------------------------------------------------------------------

import { describe, expect, it, beforeEach, vi } from "vitest";
import { buildDefaultBuilding } from "@pixeloffice/shared";
import { InMemoryUserRepository } from "../../repositories/user.repository";
import { OfficeMeetingScheduler } from "../../meetings/scheduler";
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

  it("honors a selected virtual floor after a poll and never substitutes another for a stale destination", async () => {
    const plan = buildDefaultBuilding();
    const meetingRooms = new OfficeMeetingRooms(() => plan);
    const event = { ...live, location: "PixelOffice - Cabin NW" };
    for (const [floor, name] of [["floor-1", "Cabin NW"], ["floor-2", ""], ["absent", ""]]) {
      const a = await refreshWith([{
        ...event, extendedProperties: { shared: { pixelOfficeFloorId: floor } },
      }], { meetingRooms });
      const current = a.getCurrentMeeting(USER, NOW);
      expect(current?.roomName).toBe(name);
      expect(current?.roomFloorId).toBe(name ? floor : undefined);
    }
    const imported = await refreshWith([live], { meetingRooms });
    expect(imported.getCurrentMeeting(USER, NOW)).toMatchObject({ roomName: "Cabin NW", roomFloorId: "floor-1" });
  });

  it("never treats an edited or malformed office marker as a generic invitation", async () => {
    const plan = buildDefaultBuilding();
    const meetingRooms = new OfficeMeetingRooms(() => plan);
    const floorId = "floor-2";
    const location = "PixelOffice - Meeting Room C";
    const marker = (pixelOfficeFloorId: unknown) => ({ shared: { pixelOfficeFloorId } });
    const marked = { ...live, extendedProperties: marker(floorId) };
    let current: unknown = { ...marked, location };
    const a = adapter(makeFetch({ events: () => eventsBody([current]) }).fetchImpl, tokens, { meetingRooms });
    const poll = async (event: unknown) => {
      current = event;
      await a.refreshUser(USER);
      return a.getCurrentMeeting(USER, NOW);
    };
    const exact = { roomName: "Meeting Room C", roomFloorId: floorId };
    expect(await poll(current)).toMatchObject(exact);
    for (const event of [
      marked, { ...marked, location: "Home" }, { ...marked, location: "PixelOffice - " },
      ...[null, undefined, "", 1, ["floor-2"], "absent"].map(value => ({
        ...live, location, extendedProperties: marker(value),
      })),
    ]) {
      const meeting = await poll(event);
      expect(meeting?.roomName).toBe("");
      expect(meeting?.roomFloorId).toBeUndefined();
    }
    expect(await poll({ ...marked, location })).toMatchObject(exact);
    expect(await poll({ ...live, location })).toMatchObject(exact); // legacy, unique name
    expect(await poll({ ...live, location: "Home" })).toMatchObject({ roomName: "Cabin NW", roomFloorId: "floor-1" });
  });

  it.each(["HTTP 503", "an overlapping event"])("keeps delayed joins blocked across %s and a floor change", async gap => {
    const plan = structuredClone(buildDefaultBuilding());
    const [, middle, top] = plan.floors;
    const name = "Atlas";
    for (const [floor, old] of [[middle, "Cabin NW"], [top, "Meeting Room A"]] as const) {
      floor.areas.find(a => a.name === old)!.name = name;
      floor.anchors[name] = floor.anchors[old];
      delete floor.anchors[old];
    }
    const event = (pixelOfficeFloorId: string) => ({
      ...live, location: "PixelOffice - " + name, extendedProperties: { shared: { pixelOfficeFloorId } },
    });
    const overlap = { ...event(middle.id), id: "other", start: { dateTime: iso(NOW - 500) } };
    const polls = [
      eventsBody([event(middle.id)]),
      gap === "HTTP 503" ? { ok: false, status: 503, body: {} } : eventsBody([event(middle.id), overlap]),
      eventsBody([event(top.id)]),
    ];
    const { fetchImpl } = makeFetch({ events: i => polls[i] });
    const calendar = adapter(fetchImpl, tokens, { meetingRooms: new OfficeMeetingRooms(() => plan) });
    const service = new PresenceService(calendar, new EventService());
    service.track("session", USER, NOW);
    const poll = async () => {
      await calendar.refreshUser(USER);
      service.tick(NOW);
      return calendar.getCurrentMeeting(USER, NOW);
    };
    const legacy = { meetingId: live.id };
    const stale = { ...legacy, roomName: name, roomFloorId: middle.id };
    expect((await poll())?.roomFloorId).toBe(middle.id);
    expect(service.meetingForJoin("session", legacy, NOW)?.roomFloorId).toBe(middle.id);
    expect((await poll())?.id).toBe(gap === "HTTP 503" ? undefined : overlap.id);
    expect(service.meetingForJoin("session", legacy, NOW)).toBeNull();
    expect((await poll())?.roomFloorId).toBe(top.id);
    expect(service.meetingForJoin("session", legacy, NOW)).toBeNull();
    expect(service.meetingForJoin("session", stale, NOW)).toBeNull();
    expect(service.meetingForJoin("session", { ...stale, roomFloorId: top.id }, NOW)?.roomFloorId).toBe(top.id);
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
      await bind("second", "new@example.invalid");
      if (change === "retire attendee") await bind("first", null);
      else await bind(USER, change === "retire organizer" ? null : "old@example.invalid");
      release();
      const result = await pending;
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
      roomName: "Meeting Room B",
      roomFloorId: "floor-2",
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
