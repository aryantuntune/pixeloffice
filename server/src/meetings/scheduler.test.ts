import { describe, expect, it, vi } from "vitest";
import type { MeetingInfo } from "@pixeloffice/shared";
import { MockCalendarAdapter } from "../integrations/calendar/mock-calendar.adapter";
import type { GoogleCreateMeetingInput } from "../integrations/calendar/google-calendar.adapter";
import { MeetingRequestError, OfficeMeetingScheduler, recipients } from "./scheduler";

const now = 1_000_000;
const organizer = { sub: "me", email: "Me@example.invalid" };
const selected = { title: "Sync", recipientMode: "selected", participantIds: ["person"] };

function setup() {
  const office = new MockCalendarAdapter();
  const create = vi.spyOn(office, "createMeeting");
  const google = vi.fn(async (input: GoogleCreateMeetingInput): Promise<MeetingInfo> => ({
    ...input, id: "external", participantIds: [input.organizerUserId], meetLink: "https://test.invalid/meeting",
  }));
  const online = vi.fn(() => [
    { userId: "me" }, { userId: "person" }, { userId: "person" }, { userId: "bot", isNpc: true }, { userId: "unavailable" },
  ]);
  const lookup = vi.fn(async (id: string) => {
    if (id === "unavailable") throw new Error("unavailable");
    if (id === "missing") return null;
    const email = id === "alias" ? "PERSON@EXAMPLE.invalid" : id + "@example.invalid";
    return { email, id, name: "Person", avatarId: "ruby" as const, department: "Engineering" as const };
  });
  const choose = vi.fn((_name: unknown, _floor: unknown, _count: number) =>
    ({ roomName: "A", roomFloorId: "library" }));
  const report = vi.fn();
  const services = {
    rooms: { choose, list: () => [] }, users: { findById: lookup }, office, online,
    resourceEmails: () => "A=Room@example.invalid", reportFallback: report,
    calendar: vi.fn((): { createMeeting: typeof google } | null => ({ createMeeting: google })),
  };
  return { scheduler: new OfficeMeetingScheduler(services), services, create, office, google, online, lookup, choose, report };
}

describe("meeting audience", () => {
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
    expect(lookup).toHaveBeenCalledTimes(6);
    expect(google).toHaveBeenCalledOnce();
    expect(google).toHaveBeenCalledWith(expect.objectContaining({
      attendeeEmails: ["person@example.invalid"], roomEmail: "room@example.invalid", roomFloorId: "library",
    }));
    expect(create).toHaveBeenCalledOnce();
    expect(result.calendar).toEqual({ status: "created", requestedAddresses: 1, omitted: 4 });
    expect(result.meeting.participantIds).toEqual(["person", "alias", "me", "unavailable", "missing", "room"]);
    for (const id of result.meeting.participantIds) {
      expect(office.getCurrentMeeting(id, now)).toMatchObject({ title: "Sync", roomFloorId: "library" });
    }
    expect(office.getCurrentMeeting("stranger", now)).toBeNull();
  });

  it("keeps the explicit whole-office scope distinct from the online address list", async () => {
    const { scheduler, office, google, lookup, choose } = setup();
    const result = await scheduler.schedule({ ...selected, participantIds: [], recipientMode: "everyone" }, organizer, now);
    expect(choose).toHaveBeenCalledWith(undefined, undefined, 0);
    expect(result.meeting.participantIds).toEqual([]);
    expect(office.getCurrentMeeting("arrives-later", now)?.title).toBe("Sync");
    expect(lookup.mock.calls).toEqual([["me"], ["person"], ["unavailable"]]);
    expect(google.mock.calls[0][0].attendeeEmails).toEqual(["person@example.invalid"]);
    expect(result.calendar).toEqual({ status: "created", requestedAddresses: 1, omitted: 1 });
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
    lookup.mockResolvedValueOnce(null);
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

  it("limits concurrent lookups while keeping the original recipient order", async () => {
    const { scheduler, lookup, google } = setup();
    const participantIds = Array.from({ length: 27 }, (_, i) => String(i));
    let running = 0, peak = 0;
    const lookupOne = lookup.getMockImplementation()!;
    lookup.mockImplementation(async id => {
      peak = Math.max(peak, ++running);
      const result = await lookupOne(id);
      running--;
      return result;
    });
    await scheduler.schedule({ ...selected, participantIds }, organizer, now);
    expect(peak).toBe(8);
    expect(google.mock.calls[0][0].attendeeEmails).toEqual(participantIds.map(id => id + "@example.invalid"));
  });
});
