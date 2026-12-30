import { describe, expect, it, vi } from "vitest";
import { AdminPanel } from "./admin-session";
import { isEventReceipt, isMeetingReceipt } from "./scheduling-receipt";

const startTime = Date.UTC(2030, 8, 15, 12);
const common = { id: "activity", title: "Weekly review", startTime, endTime: startTime + 60_000 };
const event = { ...common, participantIds: [], type: "TEAM_GATHERING", areaName: "Lounge" };
const meeting = { ...common, participantIds: ["me", "Guest ", "guest"], roomName: "Library", roomFloorId: "first" };
const local = { meeting, source: "mock", calendar: { status: "office-only" } };
const google = { meeting, source: "google", calendar: { status: "created", requestedAddresses: 1, omitted: 1 } };
const title = { title: common.title, durationMinutes: 1 };
const selected = { ...title, startTime: new Date(startTime).toISOString(),
  roomName: "Library", roomFloorId: "first", recipientMode: "selected", participantIds: meeting.participantIds };

describe("creation receipts", () => {
  it.each([1, 15, 30])("matches a blank duration only to each endpoint's default (%i minutes)", minutes => {
    const draft = { durationMinutes: 0 };
    const endTime = startTime + minutes * 60_000;
    expect(isEventReceipt({ event: { ...event, endTime } }, draft)).toBe(minutes === 15);
    expect(isMeetingReceipt({ ...local, meeting: { ...meeting, endTime } }, draft)).toBe(minutes === 30);
  });

  it.each([
    { id: "" }, { id: " " }, { id: 3 }, { id: "bad\nitem" }, { title: "" }, { title: "   " },
    { startTime: "1" }, { startTime: undefined }, { startTime: NaN }, { endTime: Infinity },
    { endTime: startTime }, { endTime: startTime - 1 }, { endTime: Number.MAX_SAFE_INTEGER },
    { participantIds: null }, { participantIds: "" }, { participantIds: [null] },
    { participantIds: [""] }, { participantIds: ["bad\nname"] }, { participantIds: ["me", "me"] },
  ])("rejects partial or invalid resources (%j)", fields => {
    expect(isEventReceipt({ event: { ...event, ...fields } }, {})).toBe(false);
    expect(isMeetingReceipt({ ...local, meeting: { ...meeting, ...fields } })).toBe(false);
  });

  it("requires a matching new event and the canonical type and area", () => {
    const draft = { ...title, type: event.type };
    expect(isEventReceipt({ event }, draft)).toBe(true);
    for (const variant of [
      { type: "COFFEE_BREAK", areaName: "Coffee Area" }, { type: "UNKNOWN" }, { type: "toString" },
      { areaName: "Coffee Area" }, { title: "Other" }, { participantIds: ["x"] }, { endTime: event.endTime + 1 },
    ]) expect(isEventReceipt({ event: { ...event, ...variant } }, draft)).toBe(false);
    for (const value of [{ event, meeting }, { event, ok: false }, { event, error: "failed" }]) {
      expect(isEventReceipt(value, draft)).toBe(false);
    }
  });

  it("binds a named receipt to the submitted time, room and exact people", () => {
    for (const variant of [
      { title: "Other" }, { title: "Busy" }, { startTime: startTime + 1, endTime: meeting.endTime + 1 },
      { endTime: meeting.endTime + 1 }, { roomName: null }, { roomName: " " }, { roomName: "Elsewhere" },
      { roomFloorId: "" }, { roomFloorId: "second" }, { roomFloorId: undefined }, { meetLink: 7 },
      { meetLink: "data:text/html,invalid" }, { meetLink: "https://@" }, { meetLink: "https://guest@office.invalid" },
      { participantIds: [] }, { participantIds: ["me", "Guest", "guest"] },
    ]) expect(isMeetingReceipt({ ...local, meeting: { ...meeting, ...variant } }, selected)).toBe(false);
    expect(isMeetingReceipt({ ...local, meeting: { ...meeting, participantIds: [...meeting.participantIds].reverse() } }, selected)).toBe(true);
    expect(isMeetingReceipt({ ...google, meeting: { ...meeting, title: "Busy", meetLink: "https://test.invalid/call" } }, selected)).toBe(true);
  });

  it("accepts core legacy evidence, automatic rooms and a roomless whole-office meeting", () => {
    expect(isMeetingReceipt({ meeting, source: "mock" }, selected)).toBe(true);
    expect(isMeetingReceipt({ meeting, source: "google" }, selected)).toBe(true);
    const everyone = { ...title, recipientMode: "everyone", participantIds: [] };
    expect(isMeetingReceipt(local, everyone)).toBe(false);
    const roomless = { ...common, roomName: "", participantIds: [] };
    expect(isMeetingReceipt({ ...google, meeting: roomless }, everyone)).toBe(true);
    expect(isMeetingReceipt({ ...local, meeting: { ...roomless, roomFloorId: "one" } }, everyone)).toBe(false);
    expect(isMeetingReceipt({ ...local, meeting: { ...common, participantIds: [] } }, everyone)).toBe(false);
    expect(isMeetingReceipt({ ...local, meeting: { ...meeting, roomFloorId: undefined } })).toBe(false);
    expect(isMeetingReceipt({ ...local, meeting: { ...common, participantIds: [], roomName: "Older" } }, everyone)).toBe(true);
  });

  it("allows only consistent source and provider information, including safe counts", () => {
    expect(isMeetingReceipt(local, selected)).toBe(true);
    expect(isMeetingReceipt(google, selected)).toBe(true);
    expect(isMeetingReceipt({ ...local, calendar: { status: "unconfirmed" } }, selected)).toBe(true);
    for (const other of [
      { meeting }, { ...local, error: "failed" }, { ...local, ok: false }, { ...local, event },
      { ...local, source: "other" }, { ...google, calendar: null }, { ...google, calendar: [] },
      { ...local, calendar: google.calendar }, { ...google, calendar: local.calendar },
      { ...local, calendar: { status: "office-only", omitted: 1 } },
      { ...google, calendar: { status: "unconfirmed" } }, { ...local, calendar: { status: "sent" } },
      { ...google, calendar: { status: "created" } },
    ]) expect(isMeetingReceipt(other)).toBe(false);
    for (const bad of [-1, 0.25, NaN, Infinity, "1", {}, null, Number.MAX_SAFE_INTEGER + 1, 3]) {
      for (const field of ["requestedAddresses", "omitted"]) {
        expect(isMeetingReceipt({ ...google, calendar: { ...google.calendar, [field]: bad } }, selected)).toBe(false);
      }
    }
  });

  it("uses the submitted recipients and calendar counts independently of optional audience labels", () => {
    const labeled = { ...meeting, audience: { kind: "office-selected", count: 3 } };
    expect(isMeetingReceipt({ ...google, meeting: labeled }, selected)).toBe(true);
    expect(isMeetingReceipt({ ...local, meeting: { ...labeled, participantIds: ["me"] } }, selected)).toBe(false);
    expect(isMeetingReceipt({ ...google, meeting: labeled, calendar: { ...google.calendar, omitted: 2 } }, selected)).toBe(false);
    const everyone = { ...title, recipientMode: "everyone", participantIds: [] };
    const open = { ...meeting, participantIds: [], audience: { kind: "office-everyone" } };
    expect(isMeetingReceipt({ ...local, meeting: open }, everyone)).toBe(true);
    expect(isMeetingReceipt({ ...local, meeting: open }, selected)).toBe(false);
    expect(isMeetingReceipt({ ...google, meeting: { ...meeting, audience: { kind: "personal-calendar" } } }, selected)).toBe(true);
    expect(isMeetingReceipt(google, selected)).toBe(true);
  });

  it.each(["/api/events", "/api/meetings"] as const)("requires the matching receipt on HTTP 201 for %s", async path => {
    const [good, other] = path === "/api/events" ? [{ event }, local] : [local, { event }];
    for (const [status, data] of [
      [200, good], [202, good], [201, {}], [201, null], [201, []], [201, { ok: true }], [201, other],
      [201, { ...good, error: "failed" }], [201, { ...good, ok: "false" }], [500, good], [503, { error: "private failure" }],
    ] as const) {
      const send = vi.fn(async () => Response.json(data, { status }));
      const owner = new AdminPanel({ base: "", token: null, isCurrent: () => true }, send);
      expect(await owner.write(path, title)).toEqual({
        ok: false, uncertain: true, error: expect.stringMatching(/(confirmation|unconfirmed).*duplicate/),
      });
      expect(owner.writable).toBe(false);
      expect(await owner.write(path, title)).toBeUndefined();
      expect(send).toHaveBeenCalledOnce();
    }
    const owner = new AdminPanel({ base: "", token: null, isCurrent: () => true },
      async () => Response.json(good, { status: 201 }));
    expect(await owner.write(path, title)).toEqual({ ok: true, data: good });
    expect(owner.writable).toBe(false);
  });
});
