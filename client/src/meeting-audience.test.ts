import { describe, expect, it } from "vitest";
import { buildDefaultBuilding, PresenceState, type PlayerSnapshot } from "@pixeloffice/shared";
import { floorInvitees, MeetingAudience, meetingConfirmation } from "./meeting-audience";

const [floor, upstairs] = buildDefaultBuilding().floors;
function player(id: string, tab = id, floorId = floor.id): PlayerSnapshot {
  return {
    sessionId: tab, userId: id, name: id, department: "Design", avatarId: "ruby",
    floorId, dir: "up", x: 3, y: 4, presence: PresenceState.AVAILABLE, source: "SYSTEM",
  };
}
const self = player("you");
const people = [self, player("you", "other"), player("Pat", "p1"), player("Pat", "p2"), player("Pat", "p3"),
  player("Sam", "s1", upstairs.id), { ...player("Robot"), isNpc: true }];
const state = () => ({ selfId: self.sessionId, floor, players: new Map(people.map(p => [p.sessionId, { ...p }])) });
const selected = (...participantIds: string[]) => ({ ok: true, recipients: { recipientMode: "selected", participantIds } });

describe("meeting audience", () => {
  it("only uses people on accepted geometry, deduplicates tabs and ignores movement", () => {
    const office = state();
    const audience = new MeetingAudience(self);
    expect(audience.refresh(floorInvitees(office))).toBe(true);
    expect(audience.rows()).toEqual([{ id: "Pat", label: "Pat · Design", checked: false, unavailable: false }]);
    office.players.get("p3")!.x++;
    office.players.delete("p1");
    expect(audience.refresh(floorInvitees(office))).toBe(false);
    office.players.get("p2")!.name = "<b>name</b>";
    expect(audience.refresh(floorInvitees(office))).toBe(true);
    expect(audience.rows()[0].label).toBe("<b>name</b> · Design");
  });

  it("keeps a visible blocking selection across pending floors, absence and return", () => {
    const office = state();
    const audience = new MeetingAudience(self);
    audience.refresh(floorInvitees(office));
    audience.toggle("Pat", true);
    const invite = () => audience.invitation("people");
    expect(invite()).toEqual(selected("you", "Pat"));
    office.players.delete("p2");
    office.players.delete("p3");
    audience.refresh(floorInvitees(office));
    expect(invite()).toEqual(selected("you", "Pat"));
    office.players.get(self.sessionId)!.floorId = upstairs.id;
    expect(floorInvitees(office)).toBeNull();
    audience.refresh(floorInvitees({ ...office, floor: null }));
    expect(invite().ok).toBe(false);
    audience.refresh(floorInvitees({ ...office, floor: upstairs }));
    expect(audience.rows()).toContainEqual(expect.objectContaining({ id: "Pat", checked: true, unavailable: true }));
    expect(invite().ok).toBe(false);
    office.players.get("p1")!.floorId = upstairs.id;
    audience.refresh(floorInvitees({ ...office, floor: upstairs }));
    expect(invite()).toEqual(selected("you", "Pat"));
    office.players.delete("p1");
    audience.refresh(floorInvitees({ ...office, floor: upstairs }));
    audience.toggle("Pat", false);
    expect(audience.rows().map(p => p.id)).toEqual(["Sam"]);
    expect(invite().ok).toBe(false);
    audience.toggle("Sam", true);
    expect(invite()).toEqual(selected("you", "Sam"));
  });

  it("separates organizer-only and office-wide intent from an empty or invalid selection", () => {
    const audience = new MeetingAudience(self);
    audience.refresh([{ userId: "" }, { userId: " " }, {}, { userId: "bot", isNpc: true }, self]);
    expect(audience.rows()).toEqual([]);
    for (const id of ["you", " ", "bot", "unknown"]) audience.toggle(id, true);
    expect(audience.invitation("people").ok).toBe(false);
    expect(audience.invitation("self")).toEqual(selected("you"));
    expect(audience.invitation("everyone")).toEqual({ ok: true, recipients: { recipientMode: "everyone", participantIds: [] } });
    expect(new MeetingAudience().invitation("everyone").ok).toBe(false);
    expect(new MeetingAudience({ userId: "" }).invitation("self").ok).toBe(false);
  });

  it("uses exact opaque IDs and does not silently alter the selection across mode changes", () => {
    const audience = new MeetingAudience(self);
    audience.refresh(["a", "A", "a ", "a"].map(userId => ({ userId })));
    for (const p of audience.rows()) audience.toggle(p.id, true);
    expect(audience.invitation("people")).toEqual(selected("you", "a", "A", "a "));
    expect(audience.invitation("self")).toEqual(selected("you"));
    expect(audience.invitation("people")).toEqual(selected("you", "a", "A", "a "));
  });

  it("reports calendar creation, known omissions and uncertainty without claiming delivery", () => {
    const meeting = { id: "m", title: "Team", roomName: "", participantIds: [], startTime: 1, endTime: 2 };
    const local = { meeting, source: "mock" as const };
    expect(meetingConfirmation({})).not.toContain("Scheduled");
    expect(meetingConfirmation({ calendar: { status: "office-only" } })).not.toContain("Scheduled");
    expect(meetingConfirmation({ ...local, calendar: { status: "office-only" } })).toMatch(/office only/);
    expect(meetingConfirmation({ meeting, source: "google", calendar: { status: "created", requestedAddresses: 3, omitted: 2 } }))
      .toMatch(/3 guest addresses.*2 people.*unconfirmed/);
    expect(meetingConfirmation({ ...local, calendar: { status: "unconfirmed" } })).toMatch(/before retrying/);
    expect(meetingConfirmation(local)).toMatch(/before retrying/);
  });
});
