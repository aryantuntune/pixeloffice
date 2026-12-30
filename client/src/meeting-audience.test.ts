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

  it("uses only office areas to distinguish equivalent labels after deduplicating live tabs", () => {
    const audience = new MeetingAudience(self);
    const a = { userId: "A", name: "Alex Chen", department: "Design", area: "Studio" };
    const b = { ...a, userId: "B", name: "  ＡLEX\u200b   Chen ", department: "design", area: "Library" };
    const c = { ...a, userId: "C", department: "Engineering" };
    audience.refresh([a, { ...a }, b, c, { ...a, userId: "robot", isNpc: true }]);
    expect(audience.rows()).toMatchObject([
      { id: "A", context: "Studio" }, { id: "B", context: "Library" }, { id: "C", label: "Alex Chen · Engineering" },
    ]);
    expect(audience.rows()[2]).not.toHaveProperty("context");
    audience.toggle("A", true);
    expect(audience.refresh([b, a, c])).toBe(false);
    expect(audience.invitation("people")).toEqual(selected("you", "A"));
  });

  it("uses verified office floor names when areas match, never a fallback floor ID or device location", () => {
    const audience = new MeetingAudience(self);
    const a = { userId: "A", name: "Alex", floorId: "internal-a", floor: "Garden", area: "Studio", place: "REMOTE" };
    const b = { ...a, userId: "B", floorId: "internal-b", floor: "Annex", place: "OFFICE" };
    const floors = [{ id: a.floorId, name: a.floor, index: 0 }, { id: b.floorId, name: b.floor, index: 1 }];
    audience.refresh([a, b], floors);
    expect(audience.rows().map(r => r.context)).toEqual(["Garden", "Annex"]);
    audience.toggle("B", true);
    expect(audience.invitation("people")).toEqual(selected("you", "B"));
    audience.refresh([a, { ...b, floor: b.floorId }], floors);
    expect(JSON.stringify(audience.rows())).not.toMatch(/internal-|OFFICE|REMOTE/);
    expect(audience.rows().every(r => r.ambiguous)).toBe(true);
    expect(audience.invitation("people").ok).toBe(false);
  });

  it("uses a floor and area together only when needed, leaving exact ties blocked", () => {
    const floors = [{ id: "g", name: "Ground", index: 0 }, { id: "a", name: "Annex", index: 1 }];
    const a = { userId: "A", name: "Pat", floor: "Ground", floorId: "g", area: "Studio" };
    const b = { ...a, userId: "B", area: "Library" };
    const c = { ...a, userId: "C", floorId: "a", floor: "Annex" };
    const audience = new MeetingAudience(self);
    audience.refresh([a, b, c], floors);
    expect(audience.rows().map(row => row.context)).toEqual(["Ground · Studio", "Ground · Library", "Annex · Studio"]);
    audience.refresh([a, b, c, { ...c, userId: "D" }], floors);
    expect(audience.rows().filter(row => row.ambiguous).map(row => row.id)).toEqual(["C", "D"]);
    audience.toggle("C", true);
    audience.toggle("A", true);
    expect(audience.invitation("people")).toEqual(selected("you", "A"));
  });

  it("blocks indistinguishable people without guessing between IDs, sessions or matching rooms", () => {
    const a = { userId: "A", name: "Pat", department: "Product", area: "Studio" };
    const b = { ...a, userId: "B", area: "Library" };
    for (const roster of [
      [a, { ...b, area: "ＳＴＵＤＩＯ " }],
      [a, { ...b, area: undefined }],
      [a, { ...a, area: "Atrium" }, b],
      [a, b, { ...b, floorId: "other" }],
      [{ userId: "A" }, { userId: "B" }],
    ]) {
      const audience = new MeetingAudience(self);
      audience.refresh(roster);
      expect(audience.rows()).toHaveLength(2);
      expect(audience.rows().every(p => p.ambiguous)).toBe(true);
      for (const row of audience.rows()) audience.toggle(row.id, true);
      expect(audience.count).toBe(0);
      expect(audience.invitation("people").ok).toBe(false);
      expect(audience.invitation("self")).toEqual(selected("you"));
      expect(audience.invitation("everyone")).toEqual({ ok: true, recipients: { recipientMode: "everyone", participantIds: [] } });
    }
  });

  it("requires an explicit new selection when an identifying detail changes, disappears or returns", () => {
    const a = { userId: "A", name: "Pat", area: "Studio" };
    const b = { ...a, userId: "B", area: "Library" };
    for (const changed of [[{ ...a, area: "Lobby" }, b], [a], [b], [a, { ...b, area: "Studio" }], [{ ...a, name: "Lee" }, b]]) {
      const audience = new MeetingAudience(self);
      audience.refresh([a, b]);
      audience.toggle("A", true);
      audience.refresh(changed);
      expect(audience.invitation("people").ok).toBe(false);
      expect(audience.rows().find(row => row.id === "A")?.checked).toBe(true);
      audience.refresh([a, b]);
      audience.toggle("A", true); // An already checked box cannot reconfirm itself.
      expect(audience.invitation("people").ok).toBe(false);
      audience.toggle("A", false);
      audience.toggle("A", true);
      expect(audience.invitation("people")).toEqual(selected("you", "A"));
    }
  });

  it("keeps a unique name stable through ordinary movement and rechecks a new collision", () => {
    const a = { userId: "A", name: "Pat", area: "Hallway" };
    const audience = new MeetingAudience(self);
    audience.refresh([a]);
    audience.toggle("A", true);
    expect(audience.refresh([{ ...a, area: "Studio" }])).toBe(false);
    expect(audience.invitation("people")).toEqual(selected("you", "A"));
    audience.refresh([a, { ...a, userId: "B", area: "Atrium" }]);
    expect(audience.invitation("people").ok).toBe(false);
    audience.toggle("A", false);
    audience.toggle("B", true);
    expect(audience.invitation("people")).toEqual(selected("you", "B"));
  });

  it("uses exact opaque IDs and does not silently alter the selection across mode changes", () => {
    const audience = new MeetingAudience(self);
    audience.refresh([
      { userId: "a", name: "Ada" }, { userId: "A", name: "Mina" },
      { userId: "a ", name: "Jo" }, { userId: "a", name: "Ada" },
    ]);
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
