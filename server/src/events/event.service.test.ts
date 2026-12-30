import { beforeEach, describe, expect, it } from "vitest";
import { EventCreationPaused, EventService, EventVenueUnavailable, InvalidEventDuration } from "./event.service";
import type { SocialEvent } from "@pixeloffice/shared";

const NOW = 1_000_000;
const MIN = 60_000;

function makeEvent(svc: EventService): SocialEvent {
  // 10-minute coffee break starting now.
  return svc.createEvent("COFFEE_BREAK", "Coffee", 10, NOW);
}

describe("EventService — create + activeEvents", () => {
  it("gives a publication hold priority and spends no ID or membership on rejection", () => {
    let available = true;
    const checks: string[] = [];
    const svc = new EventService((name, kind) => {
      checks.push(name + "/" + kind);
      return available;
    });
    const first = makeEvent(svc);
    const created: string[] = [];
    svc.on("created", (e: SocialEvent) => created.push(e.id));
    const hold = svc.holdDestinations(NOW);
    available = false;
    expect(() => makeEvent(svc)).toThrow(EventCreationPaused);
    expect(checks).toEqual(["Coffee Area/COFFEE"]);
    hold.release();
    expect(() => makeEvent(svc)).toThrow(EventVenueUnavailable);
    expect(svc.activeEvents(NOW)).toEqual([first]);
    expect(created).toEqual([]);
    available = true;
    const next = makeEvent(svc);
    expect(Number(next.id.split("_").at(-1))).toBe(Number(first.id.split("_").at(-1)) + 1);
    expect(created).toEqual([next.id]);
    expect(next.participantIds).toEqual([]);
    expect(() => makeEvent(new EventService())).toThrow(EventVenueUnavailable);
  });

  it("emits 'created' once and exposes the event while active", () => {
    const svc = new EventService(() => true);
    const created: SocialEvent[] = [];
    svc.on("created", (e) => created.push(e));
    const e = makeEvent(svc);
    expect(created).toEqual([e]);
    expect(svc.activeEvents(NOW).map((x) => x.id)).toEqual([e.id]);
    // Past its endTime it is no longer active.
    expect(svc.activeEvents(e.endTime)).toEqual([]);
  });

  it("derives a deterministic id from the injected clock (not Date.now)", () => {
    const svc = new EventService(() => true);
    const e = svc.createEvent("TEA_BREAK", "Tea", 5, 4242);
    expect(e.id.startsWith("event_4242_")).toBe(true);
  });
});

describe("EventService — event duration", () => {
  const lastInstant = 8_640_000_000_000_000;
  const millisecond = 1 / MIN;

  it("rejects an unusable interval before ID allocation, venue registration or notification", () => {
    const svc = new EventService(() => true);
    const first = makeEvent(svc);
    const second = makeEvent(svc);
    svc.join(first.id, "member", NOW);
    const created: SocialEvent[] = [];
    svc.on("created", e => created.push(e));
    for (const [start, minutes] of [
      [NOW, 0.000001], [NOW, 200_000_000_000], [NOW, 1e307], [NOW, NaN],
      [NOW, 0], [NOW, -1], [lastInstant, millisecond], [NOW + 0.5, 5], [-1, 5],
    ]) {
      expect(() => svc.createEvent("TEAM_GATHERING", "Gathering", minutes, start)).toThrow(InvalidEventDuration);
    }
    expect(created).toEqual([]);
    expect(svc.activeEvents(NOW)).toEqual([first, second]);
    expect(first.participantIds).toEqual(["member"]);
    expect(svc.previewJoin(first.id, "other", NOW)?.anchorIndex).toBe(1);
    const hold = svc.holdDestinations(NOW);
    expect(hold.names).toEqual([first.areaName, second.areaName]);
    expect(() => svc.createEvent("COFFEE_BREAK", "Held", 1e307, NOW)).toThrow(/layout is changing/);
    hold.release();
    const next = makeEvent(svc);
    expect(Number(next.id.split("_").at(-1))).toBe(Number(second.id.split("_").at(-1)) + 1);
    expect(created).toEqual([next]);
  });

  it.each([
    [NOW, millisecond, NOW + 1],
    [NOW, 0.5, NOW + 30_000],
    [NOW, 15, NOW + 15 * MIN],
    [lastInstant - 1, millisecond, lastInstant],
  ])("keeps a valid start %i and duration %f through expiry", (start, minutes, end) => {
    const svc = new EventService(() => true);
    const event = svc.createEvent("COFFEE_BREAK", "Coffee", minutes, start);
    expect(JSON.parse(JSON.stringify(event))).toMatchObject({ startTime: start, endTime: end });
    expect(svc.activeEvents(end - 1)).toEqual([event]);
    svc.tick(end);
    expect(svc.getEvent(event.id)).toBeNull();
  });
});

describe("EventService — join / leave / re-join slot stability", () => {
  let svc: EventService;
  let e: SocialEvent;

  beforeEach(() => {
    svc = new EventService(() => true);
    e = makeEvent(svc);
  });

  it("join is idempotent: re-joining returns the SAME slot and emits 'updated' once", () => {
    const updates: SocialEvent[] = [];
    svc.on("updated", (ev) => updates.push(ev));
    const first = svc.join(e.id, "A", NOW);
    const again = svc.join(e.id, "A", NOW);
    expect(first?.anchorIndex).toBe(0);
    expect(again?.anchorIndex).toBe(0);
    expect(updates.length).toBe(1); // only the first join changed membership
  });

  it("reuses a vacated slot WITHOUT colliding with a still-seated occupant", () => {
    // The core anchor-collision bug: A,B,C -> 0,1,2; B leaves; D must NOT get 2.
    expect(svc.join(e.id, "A", NOW)?.anchorIndex).toBe(0);
    expect(svc.join(e.id, "B", NOW)?.anchorIndex).toBe(1);
    expect(svc.join(e.id, "C", NOW)?.anchorIndex).toBe(2);
    svc.leave(e.id, "B");
    const d = svc.join(e.id, "D", NOW);
    expect(d?.anchorIndex).toBe(1); // the freed slot, not C's slot (2)
    // C still occupies its original slot.
    expect(svc.join(e.id, "C", NOW)?.anchorIndex).toBe(2);
  });

  it("leaving a non-member is a no-op", () => {
    const updates: SocialEvent[] = [];
    svc.on("updated", (ev) => updates.push(ev));
    svc.leave(e.id, "ghost");
    expect(updates).toEqual([]);
  });

  it("projects only a member's own remote titles and captures recipients before expiry", () => {
    const local = svc.createEvent("TOWN_HALL", "All hands", 20, NOW);
    const other = svc.createEvent("TEA_BREAK", "Private", 20, NOW);
    const view = (id: string, now = NOW) => svc.snapshotFor(id, now, event => event === local);
    const updates: string[] = [];
    svc.on("updated", (_event, id) => updates.push(id));
    svc.join(e.id, "A", NOW);
    svc.join(e.id, "B", NOW);
    svc.join(other.id, "B", NOW);
    svc.join(local.id, "A", NOW);
    expect(view("A")).toEqual({ events: [local], joinedEvents: [{ id: e.id, title: e.title }] });
    expect(view("B").joinedEvents).toEqual([e, other].map(({ id, title }) => ({ id, title })));
    expect(view("C")).toEqual({ events: [local] });
    expect(view("A", e.endTime)).toEqual({ events: [local] });
    const expired: string[][] = [];
    svc.on("ended", (id, former) => {
      expect(svc.getEvent(id)).toBeNull();
      expired.push(former);
    });
    svc.tick(e.endTime);
    e.participantIds.length = 0;
    svc.tick(e.endTime);
    expect(expired).toEqual([["A", "B"]]);
    svc.removeParticipant("B");
    expect(svc.leave(other.id, "B")).toBeNull();
    expect(updates).toEqual(["A", "B", "B", "A", "B"]);
    expect(view("B")).toEqual({ events: [local] });
  });
});

describe("EventService — expiry guard on join", () => {
  it("join returns null for an expired-but-not-yet-swept event", () => {
    const svc = new EventService(() => true);
    const e = makeEvent(svc);
    expect(svc.join(e.id, "A", e.endTime)).toBeNull();
    expect(svc.join(e.id, "A", e.endTime + 1)).toBeNull();
    // still joinable just before end
    expect(svc.join(e.id, "A", e.endTime - 1)?.anchorIndex).toBe(0);
  });

  it("join returns null for an unknown event id", () => {
    const svc = new EventService(() => true);
    expect(svc.join("nope", "A", NOW)).toBeNull();
  });
});

describe("EventService — removeParticipant (disconnect)", () => {
  it("drops the session from every joined event and frees its slot", () => {
    const svc = new EventService(() => true);
    const e1 = svc.createEvent("COFFEE_BREAK", "C", 10, NOW);
    const e2 = svc.createEvent("TOWN_HALL", "T", 10, NOW);
    svc.join(e1.id, "A", NOW);
    svc.join(e1.id, "B", NOW);
    svc.join(e2.id, "B", NOW);
    svc.removeParticipant("B");
    expect(svc.isInActiveEvent("B", NOW)).toBe(false);
    // B's slot in e1 is freed, so the next joiner reuses it (1, not 2).
    expect(svc.join(e1.id, "C", NOW)?.anchorIndex).toBe(1);
  });
});

describe("EventService — isInActiveEvent + tick expiry", () => {
  it("isInActiveEvent is false after endTime even while still a participant", () => {
    const svc = new EventService(() => true);
    const e = makeEvent(svc);
    svc.join(e.id, "A", NOW);
    expect(svc.isInActiveEvent("A", NOW)).toBe(true);
    expect(svc.isInActiveEvent("A", e.endTime)).toBe(false);
  });

  it("tick emits 'ended' once per expired event and deletes it (idempotent)", () => {
    const svc = new EventService(() => true);
    const e = makeEvent(svc);
    const ended: string[] = [];
    svc.on("ended", (id: string) => ended.push(id));
    svc.tick(NOW + 5 * MIN); // not yet expired
    expect(ended).toEqual([]);
    svc.tick(e.endTime); // now expired
    expect(ended).toEqual([e.id]);
    svc.tick(e.endTime + MIN); // already gone -> nothing
    expect(ended).toEqual([e.id]);
    expect(svc.getEvent(e.id)).toBeNull();
  });
});
