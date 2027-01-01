import { describe, expect, it, vi } from "vitest";
import type { MeetingInfo } from "@pixeloffice/shared";
import { AdminPanel } from "../../../client/src/admin-session";
import { MockCalendarAdapter } from "../integrations/calendar/mock-calendar.adapter";
import type { GoogleCreateMeetingInput } from "../integrations/calendar/google-calendar.adapter";
import { MeetingRequestError, OfficeMeetingScheduler, recipients } from "./scheduler";

const now = 1_000_000;
const organizer = { sub: "me", email: "Me@example.invalid" };
const selected = { title: "Sync", recipientMode: "selected", participantIds: ["person"] };

function setup(clock?: () => number) {
  const office = new MockCalendarAdapter(clock);
  const create = vi.spyOn(office, "createMeeting");
  const google = vi.fn(async (input: Omit<GoogleCreateMeetingInput, "resolveAttendeeEmails"> & {
    attendeeEmails: readonly string[];
  }): Promise<MeetingInfo> => ({
    id: "external", title: input.title, startTime: input.startTime, endTime: input.endTime,
    roomName: input.roomName, participantIds: [input.organizerUserId], meetLink: "https://test.invalid/meeting",
  }));
  const provider = {
    createMeeting: async ({ resolveAttendeeEmails, ...input }: GoogleCreateMeetingInput) =>
      google({ ...input, attendeeEmails: await resolveAttendeeEmails() }),
  };
  const online = vi.fn((): { userId: string; isNpc?: boolean }[] | null => [
    { userId: "me" }, { userId: "person" }, { userId: "person" }, { userId: "bot", isNpc: true }, { userId: "unavailable" },
  ]);
  const lookup = vi.fn(async (ids: readonly string[]) => {
    const addresses = new Map<string, string>();
    for (const id of ids) {
      if (id === "unavailable" || id === "missing") continue;
      addresses.set(id, id === "alias" ? "PERSON@EXAMPLE.invalid" : id + "@example.invalid");
    }
    return addresses;
  });
  const choose = vi.fn((_name: unknown, _floor: unknown, _count: number) =>
    ({ roomName: "A", roomFloorId: "library" }));
  const report = vi.fn();
  const services = {
    rooms: { choose, list: () => [] }, users: { invitationAddresses: lookup }, office, online, now: clock,
    resourceEmails: () => "A=Room@example.invalid", reportFallback: report,
    calendar: vi.fn((): typeof provider | null => provider),
  };
  return { scheduler: new OfficeMeetingScheduler(services), services, create, office, google, online, lookup, choose, report };
}

describe("meeting audience", () => {
  it("describes only a validated office selection without changing delivery or looking up attendees", async () => {
    const { scheduler, office, google, lookup, online } = setup();
    const input = {
      ...selected, participantIds: ["first", "first", "FIRST", "offline"], audience: { kind: "office-everyone" },
    };
    const chosen = await scheduler.schedule(input, null, now);
    expect(chosen.meeting.participantIds).toEqual(["first", "FIRST", "offline"]);
    expect(chosen.meeting.audience).toEqual({ kind: "office-selected", count: 3 });
    expect(office.getCurrentMeeting("offline", now)).toBe(chosen.meeting);
    expect(office.getCurrentMeeting("unknown", now)).toBeNull();
    const only = await scheduler.schedule({ ...selected, participantIds: ["self", "self"] }, null, now);
    expect(only.meeting.audience).toEqual({ kind: "office-selected", count: 1 });
    const everyone = await scheduler.schedule({ title: "All", recipientMode: "everyone" }, null, now);
    expect(everyone.meeting.audience).toEqual({ kind: "office-everyone" });
    expect(office.getCurrentMeeting("later", now)).toBe(everyone.meeting);
    for (const participantIds of [undefined, [], ["legacy"]]) {
      const legacy = await scheduler.schedule({ title: "Legacy", participantIds }, null, now);
      expect(legacy.meeting).not.toHaveProperty("audience");
      expect(legacy.meeting.participantIds).toEqual(participantIds ?? []);
    }
    for (const effect of [google, lookup, online]) expect(effect).not.toHaveBeenCalled();
  });

  it("keeps the same active invitation and Meet link when the provider returns before the end", async () => {
    let time = now;
    const { scheduler, google, office } = setup(() => time);
    google.mockImplementationOnce(async input => {
      time = input.endTime - 1;
      return { ...input, id: "external", participantIds: [], meetLink: "https://test.invalid/meeting" };
    });
    const result = await scheduler.schedule({ ...selected, durationMinutes: 1 }, organizer, now);
    expect(result.meeting.id).not.toBe("external");
    const local = office.getCurrentMeeting("person", time);
    expect(local).toMatchObject({ id: result.meeting.id, startTime: now, endTime: time + 1 });
    expect(result.meeting.meetLink).toBe("https://test.invalid/meeting");
    expect(office.getCurrentMeeting("me", time)).toBe(local);
    office.expire(time + 1);
    expect(office.getCurrentMeeting("person", time)).toBeNull();
  });

  it.each(["created", "unconfirmed"])("allocates one local invitation before the provider returns (%s)", async status => {
    const { scheduler, google, office, create } = setup();
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    google.mockImplementationOnce(async input => {
      await wait;
      if (status === "unconfirmed") throw Error("unknown outcome");
      return { ...input, id: "provider-id", title: "Changed", startTime: now + 1, endTime: now + 2,
        roomName: "Other", participantIds: ["stranger"], meetLink: "https://test.invalid/meeting" };
    });
    const pending = scheduler.schedule(selected, organizer, now);
    const first = office.getCurrentMeeting("person", now)!;
    expect(first).toMatchObject({ title: selected.title, roomName: "A", roomFloorId: "library" });
    expect(office.getCurrentMeeting("stranger", now)).toBeNull();
    finish();
    const result = await pending;
    expect(result.calendar?.status).toBe(status);
    expect(result.meeting).toEqual(status === "created" ? { ...first, meetLink: "https://test.invalid/meeting" } : first);
    expect(result.meeting.id).not.toBe("provider-id");
    expect(create).toHaveBeenCalledOnce();
    expect(google).toHaveBeenCalledOnce();
    expect(office.getCurrentMeeting("person", now)).toBe(first);
  });

  it.each(["created", "unconfirmed"] as const)(
    "returns the original %s receipt without keeping an already-ended meeting after an external wait",
    async status => {
      let time = now;
      const { scheduler, google, create, office } = setup(() => time);
      google.mockImplementationOnce(async input => {
        time = input.endTime;
        if (status === "unconfirmed") throw new Error("lost response");
        return { ...input, id: "external", participantIds: [], meetLink: "https://test.invalid/meeting" };
      });
      const result = await scheduler.schedule({ ...selected, durationMinutes: 1 }, organizer, now);
      expect(google).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledOnce();
      expect(result.calendar?.status).toBe(status);
      expect(result.source).toBe(status === "created" ? "google" : "mock");
      expect(result.meeting).toMatchObject({
        title: "Sync", startTime: now, endTime: now + 60_000, participantIds: ["person", "me"],
      });
      expect(office.activeMeetings(now)).toEqual([]);
    },
  );

  it("preserves legacy semantics and exact opaque identity while deduplicating", () => {
    for (const ids of [undefined, []]) expect(recipients(ids, undefined, "me").participantIds).toEqual([]);
    const ids = ["SSO:A", "SSO:A", "sso:a", " sso:a ", "é", "__proto__"];
    expect(recipients(ids, undefined, "me").participantIds).toEqual(ids.slice(1));
    expect(recipients(ids, "selected", "me").participantIds).toEqual([...ids.slice(1), "me"]);
    expect(recipients(["me", "me"], "selected", "me").participantIds).toEqual(["me"]);
    expect(recipients(["dev"], "selected").participantIds).toEqual(["dev"]);
  });

  it("rejects malformed and inconsistent inputs before any side effect", async () => {
    const { choose, create, google, lookup, scheduler, online } = setup();
    for (const input of [
      ...[null, "person", {}, false, [null], ["person", null], [], [" "], ["a\nb"], [5], [["nested"]]]
        .map(participantIds => ({ participantIds })),
      { participantIds: undefined }, { recipientMode: "" }, { recipientMode: "everyone" },
      { recipientMode: true }, { recipientMode: null }, { recipientMode: "all" },
      { recipientMode: undefined, participantIds: null }, { recipientMode: undefined, participantIds: [1, "ok"] },
      { recipientMode: "everyone", participantIds: null },
    ]) {
      await expect(scheduler.schedule({ ...selected, ...input }, organizer, now)).rejects.toThrow(MeetingRequestError);
    }
    for (const call of [choose, create, google, lookup, online]) expect(call).not.toHaveBeenCalled();
  });

  it("counts the organizer once, preserves floor choice and reports unavailable calendar addresses", async () => {
    const { scheduler, office, create, google, online, choose, lookup } = setup();
    const input = {
      ...selected, roomName: "A", roomFloorId: "library", participantIds: [
        "person", "person", "alias", "me", "unavailable", "missing", "room",
      ],
    };
    const result = await scheduler.schedule(input, organizer, now);
    expect(choose).toHaveBeenNthCalledWith(1, "A", "library", 6);
    expect(online).not.toHaveBeenCalled();
    expect(lookup.mock.calls).toEqual([[["me", "person", "alias", "unavailable", "missing", "room"]]]);
    expect(google).toHaveBeenCalledOnce();
    expect(google).toHaveBeenCalledWith(expect.objectContaining({
      attendeeEmails: ["person@example.invalid"], roomEmail: "room@example.invalid", roomFloorId: "library",
    }));
    expect(create).toHaveBeenCalledOnce();
    expect(result.calendar).toEqual({ status: "created", requestedAddresses: 1, omitted: 4 });
    expect(result.meeting.participantIds).toEqual(["person", "alias", "me", "unavailable", "missing", "room"]);
    for (const id of result.meeting.participantIds) {
      expect(office.getCurrentMeeting(id, now)).toMatchObject({
        title: "Sync", roomFloorId: "library", audience: { kind: "office-selected", count: 6 },
      });
    }
    expect(office.getCurrentMeeting("stranger", now)).toBeNull();
  });

  it("keeps the explicit whole-office scope distinct from the online address list", async () => {
    const { scheduler, office, google, lookup, choose } = setup();
    const result = await scheduler.schedule({ ...selected, participantIds: [], recipientMode: "everyone" }, organizer, now);
    expect(choose).toHaveBeenCalledWith(undefined, undefined, 0);
    expect(result.meeting.participantIds).toEqual([]);
    expect(office.getCurrentMeeting("arrives-later", now)?.title).toBe("Sync");
    expect(office.getCurrentMeeting("arrives-later", now)?.audience).toEqual({ kind: "office-everyone" });
    expect(lookup.mock.calls).toEqual([[["me", "person", "unavailable"]]]);
    expect(google.mock.calls[0][0].attendeeEmails).toEqual(["person@example.invalid"]);
    expect(result.calendar).toEqual({ status: "created", requestedAddresses: 1, omitted: 1 });
  });

  it("does not request a partial external whole-office invitation when the directory is incomplete", async () => {
    const { scheduler, office, google, lookup, online, report } = setup();
    online.mockReturnValue(null);
    const result = await scheduler.schedule({ ...selected, participantIds: [], recipientMode: "everyone" }, organizer, now);
    expect(result.calendar).toEqual({ status: "office-only" });
    expect(result.meeting.participantIds).toEqual([]);
    expect(google).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledOnce();
    expect(office.getCurrentMeeting("arrives-later", now)?.title).toBe("Sync");
    // Explicit selected/offline participants are independent of the failed
    // directory and must not become an everyone request or be silently dropped.
    const explicit = await scheduler.schedule({ ...selected, participantIds: ["person"] }, organizer, now);
    expect(explicit.meeting.participantIds).toEqual(["person", "me"]);
    expect(online).toHaveBeenCalledOnce();
    expect(google).toHaveBeenCalledOnce();
  });

  it("excludes the current organizer even when the signed session carries a different address", async () => {
    const { scheduler, google } = setup();
    const stale = { sub: "me", email: "person@example.invalid" };
    const result = await scheduler.schedule({ ...selected, participantIds: ["person", "ME", "alias"] }, stale, now);
    expect(google.mock.calls[0][0].attendeeEmails).toEqual(["person@example.invalid"]);
    expect(result.calendar).toMatchObject({ requestedAddresses: 1, omitted: 2 });
    expect(result.meeting.participantIds).toEqual(["person", "ME", "alias", "me"]);
  });

  it("keeps the selected audience narrow without trusted organizer or attendee mail", async () => {
    const { scheduler, google, online, lookup } = setup();
    lookup.mockResolvedValueOnce(new Map([["person", "person@example.invalid"]]));
    const result = await scheduler.schedule(selected, organizer, now);
    expect(google.mock.calls[0][0].attendeeEmails).toEqual([]);
    expect(result.calendar).toMatchObject({ requestedAddresses: 0, omitted: 1 });
    expect(result.meeting.participantIds).toEqual(["person", "me"]);
    await scheduler.schedule({ ...selected, participantIds: ["missing", "unavailable"] }, organizer, now);
    expect(google.mock.calls[1][0].attendeeEmails).toEqual([]);
    expect(online).not.toHaveBeenCalled();
  });

  it("makes one office entry and no provider retry after an ambiguous external outcome", async () => {
    const { scheduler, google, create, office, report } = setup();
    google.mockRejectedValueOnce(new Error("reply lost"));
    const result = await scheduler.schedule(selected, organizer, now);
    expect(result).toMatchObject({ source: "mock", calendar: { status: "unconfirmed" } });
    expect(google).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    expect(office.getCurrentMeeting("me", now)).not.toBeNull();
    expect(office.getCurrentMeeting("somebody-else", now)).toBeNull();
  });

  it("keeps the single office invitation when the panel times out before the provider returns", async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, create, office, google } = setup();
      const draft = { ...selected, participantIds: ["me", "person"] };
      let release!: () => void;
      google.mockImplementationOnce(input => new Promise(resolve => {
        release = () => resolve({
          id: "external", title: input.title, startTime: input.startTime, endTime: input.endTime,
          roomName: input.roomName, roomFloorId: input.roomFloorId, participantIds: ["me"],
        });
      }));
      const send = vi.fn<typeof fetch>(async (_url, options) => {
        const result = await scheduler.schedule(JSON.parse(String(options?.body)), organizer, now);
        return Response.json(result, { status: 201 });
      });
      const panel = new AdminPanel({ base: "", token: null, isCurrent: () => true }, send);
      const request = panel.write("/api/meetings", draft);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await request).toMatchObject({ ok: false, uncertain: true });
      expect(send.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(google).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledOnce();
      const local = office.getCurrentMeeting("person", now)!;
      expect(local.title).toBe(draft.title);
      release();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(create).toHaveBeenCalledOnce();
      expect(office.getCurrentMeeting("person", now)).toBe(local);
      expect(office.getCurrentMeeting("stranger", now)).toBeNull();
      expect(await panel.write("/api/meetings", draft)).toBeUndefined();
      expect(send).toHaveBeenCalledOnce();
      expect(google).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("requires no provider for development and keeps named invitations narrow", async () => {
    const { scheduler, services, google, lookup, office } = setup();
    const guest = await scheduler.schedule(selected, null, now);
    expect(guest).toMatchObject({ source: "mock", calendar: { status: "office-only" } });
    expect(guest.meeting.participantIds).toEqual(["person"]);
    services.calendar.mockReturnValue(null);
    const named = await scheduler.schedule(selected, organizer, now);
    expect(named.meeting.participantIds).toEqual(["person", "me"]);
    expect(named.calendar).toEqual({ status: "office-only" });
    expect(google).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(office.getCurrentMeeting("other", now)).toBeNull();
  });

  it("preserves local IDs and does not dispatch on an unavailable snapshot", async () => {
    const { scheduler, lookup, google, office } = setup();
    lookup.mockRejectedValueOnce(new Error("unavailable"));
    const result = await scheduler.schedule(selected, organizer, now);
    expect(result.calendar).toEqual({ status: "unconfirmed" });
    expect(google).not.toHaveBeenCalled();
    expect(office.getCurrentMeeting("person", now)?.participantIds).toEqual(["person", "me"]);
    expect(office.getCurrentMeeting("other", now)).toBeNull();
  });

  it("takes one snapshot and preserves requested order regardless of database result order", async () => {
    const { scheduler, lookup, google } = setup();
    const participantIds = Array.from({ length: 27 }, (_, i) => String(i));
    const read = lookup.getMockImplementation()!;
    lookup.mockImplementationOnce(ids => read([...ids].reverse()));
    await scheduler.schedule({ ...selected, participantIds }, organizer, now);
    expect(lookup.mock.calls).toEqual([[["me", ...participantIds]]]);
    expect(google.mock.calls[0][0].attendeeEmails).toEqual(participantIds.map(id => id + "@example.invalid"));
  });
});
