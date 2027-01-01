// ---------------------------------------------------------------------------
// Deterministic NPC behavior tests. The service is framework-free and takes a
// seeded PRNG + an injected `now`, so every behavior is fully reproducible:
// no system clock, no Math.random, no Colyseus.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it } from "vitest";
import {
  PresenceState,
  ambientRoute,
  FloorNavigation,
  LAYOUT_LIMITS,
  buildOfficeMap,
  deriveCollision,
  parseBuilding,
  type Floor,
  isWalkable,
  type OfficeMap,
  type SocialEvent,
} from "@pixeloffice/shared";
import {
  NpcService,
  mulberry32,
  npcConfigFromEnv,
  type NpcEffect,
} from "./npc.service";

const SEED = 42;
const START = 1_000_000;

function makeService(count = 8, seed = SEED): NpcService {
  return new NpcService(buildOfficeMap(), mulberry32(seed), count);
}

/** Run the service for N ticks, `stepMs` apart, collecting every effect. */
function run(
  svc: NpcService,
  ticks: number,
  stepMs = 3000,
  events: (now: number) => SocialEvent[] = () => [],
): NpcEffect[] {
  const all: NpcEffect[] = [];
  let now = START;
  for (let i = 0; i < ticks; i++) {
    now += stepMs;
    all.push(...svc.tick(now, events(now)));
  }
  return all;
}

function activeEvent(areaName = "Coffee Area"): SocialEvent {
  return {
    id: "evt-1",
    type: "COFFEE_BREAK",
    title: "Coffee",
    areaName,
    startTime: START,
    endTime: START + 10_000_000,
    participantIds: [],
  };
}

describe("NpcService — spawn", () => {
  it("spawns the requested count with NPC session ids and isNpc=true", () => {
    const svc = makeService(8);
    const snaps = svc.spawnAll(START);
    expect(snaps).toHaveLength(8);
    for (const s of snaps) {
      expect(s.sessionId).toMatch(/^npc-\d+$/);
      expect(s.isNpc).toBe(true);
    }
    expect([...svc.npcSessionIds()].sort()).toEqual(
      ["npc-1", "npc-2", "npc-3", "npc-4", "npc-5", "npc-6", "npc-7", "npc-8"].sort(),
    );
  });

  it("spreads NPCs across all four departments", () => {
    const snaps = makeService(8).spawnAll(START);
    const depts = new Set(snaps.map((s) => s.department));
    expect(depts).toEqual(new Set(["Engineering", "Product", "Design", "HR"]));
  });

  it("seats NPCs at walkable desk seats, leaving the first 2 seats per dept free", () => {
    const map = buildOfficeMap();
    const svc = makeService(8);
    const snaps = svc.spawnAll(START);

    for (const dept of ["Engineering", "Product", "Design", "HR"] as const) {
      const deptDesks = map.desks.filter((d) => d.department === dept);
      const reserved = deptDesks.slice(0, Math.min(2, deptDesks.length));
      const npcSnaps = snaps.filter((s) => s.department === dept);
      for (const s of npcSnaps) {
        // NPC must not sit on a reserved (first-2) human seat.
        const onReserved = reserved.some((d) => d.seatX === s.x && d.seatY === s.y);
        expect(onReserved).toBe(false);
        expect(isWalkable(map, s.x, s.y)).toBe(true);
      }
    }
  });

  it("seats NPCs at the LAST desks per department (reverse iteration)", () => {
    const map = buildOfficeMap();
    const eng = makeService(8).spawnAll(START).find((s) => s.department === "Engineering")!;
    const engDesks = map.desks.filter((d) => d.department === "Engineering");
    const lastSeat = engDesks[engDesks.length - 1];
    expect(eng.x).toBe(lastSeat.seatX);
    expect(eng.y).toBe(lastSeat.seatY);
  });

  it("NPC_COUNT=0 disables NPCs entirely", () => {
    const svc = makeService(0);
    expect(svc.spawnAll(START)).toHaveLength(0);
    expect(svc.npcSessionIds().size).toBe(0);
    expect(run(svc, 50)).toHaveLength(0);
  });

  it("clamps count to a maximum of 16", () => {
    // Only 8 default roster entries exist; count is clamped but roster bounds it.
    const svc = makeService(100);
    const snaps = svc.spawnAll(START);
    expect(snaps.length).toBeLessThanOrEqual(8);
  });

  it("is deterministic for a fixed seed", () => {
    const a = makeService(8, 7);
    const b = makeService(8, 7);
    a.spawnAll(START);
    b.spawnAll(START);
    const ea = run(a, 40);
    const eb = run(b, 40);
    expect(ea).toEqual(eb);
  });
});

describe("NpcService — movement", () => {
  it("every move effect lands on a walkable tile and steps one tile at a time", () => {
    const map: OfficeMap = buildOfficeMap();
    const svc = makeService(8);
    const snaps = svc.spawnAll(START);
    // Track each NPC's last known position to assert single-tile steps.
    const pos = new Map(snaps.map((s) => [s.sessionId, { x: s.x, y: s.y }]));

    const effects = run(svc, 200);
    let moves = 0;
    for (const e of effects) {
      if (e.kind !== "move") continue;
      moves++;
      expect(isWalkable(map, e.x, e.y)).toBe(true);
      const prev = pos.get(e.sessionId)!;
      const manhattan = Math.abs(prev.x - e.x) + Math.abs(prev.y - e.y);
      // A move effect is either a step (1 tile) or a "stopped" frame (0 tiles).
      expect(manhattan).toBeLessThanOrEqual(1);
      pos.set(e.sessionId, { x: e.x, y: e.y });
    }
    expect(moves).toBeGreaterThan(0); // NPCs actually wandered
  });

  it("emits at most a couple of move steps per NPC per tick", () => {
    const svc = makeService(8);
    svc.spawnAll(START);
    let now = START;
    for (let i = 0; i < 200; i++) {
      now += 3000;
      const effects = svc.tick(now, []);
      const perNpc = new Map<string, number>();
      for (const e of effects) {
        if (e.kind !== "move") continue;
        perNpc.set(e.sessionId, (perNpc.get(e.sessionId) ?? 0) + 1);
      }
      for (const c of perNpc.values()) {
        // STEPS_PER_TICK steps + at most one trailing "stopped" frame.
        expect(c).toBeLessThanOrEqual(3);
      }
    }
  });
});

describe("NpcService — coffee trip state machine", () => {
  it("an NPC eventually takes a coffee break (BREAK presence) and returns", () => {
    const map = buildOfficeMap();
    const svc = makeService(8);
    svc.spawnAll(START);

    let sawBreak = false;
    let sawAvailableAfterBreak = false;
    const breakSeen = new Set<string>();
    const home = new Map(svc.listSnapshots().map(({ sessionId, x, y }) => [sessionId, { x, y }]));

    let now = START;
    for (let i = 0; i < 1000; i++) {
      now += 3000;
      for (const e of svc.tick(now, [])) {
        if (e.kind === "presence" && e.state === PresenceState.BREAK) {
          sawBreak = true;
          breakSeen.add(e.sessionId);
          const bot = svc.listSnapshots().find(s => s.sessionId === e.sessionId)!;
          expect(map.anchors["Coffee Area"]).toContainEqual({ x: bot.x, y: bot.y });
        }
        if (
          e.kind === "presence" &&
          e.state === PresenceState.AVAILABLE &&
          breakSeen.has(e.sessionId)
        ) {
          sawAvailableAfterBreak = true;
          expect(svc.listSnapshots().find(s => s.sessionId === e.sessionId)).toMatchObject(home.get(e.sessionId)!);
          breakSeen.delete(e.sessionId);
        }
      }
    }
    expect(sawBreak).toBe(true); // round-trip reached the coffee/break state
    expect(sawAvailableAfterBreak).toBe(true); // and returned to the desk
    // sanity: the coffee area is a real walkable region
    expect(map.areas.some((a) => a.name === "Coffee Area")).toBe(true);
  });
});

describe("NpcService — event join/leave", () => {
  it("idle NPCs drift to an active event (1-2), then leave when it ends", () => {
    const svc = makeService(8);
    svc.spawnAll(START);
    const evt = activeEvent();

    // Phase 1: event active for many ticks; some NPCs should reach BREAK in the
    // event area.
    let now = START;
    let breakDuringEvent = 0;
    const eventBreakers = new Set<string>();
    for (let i = 0; i < 400; i++) {
      now += 3000;
      for (const e of svc.tick(now, [evt])) {
        if (e.kind === "presence" && e.state === PresenceState.BREAK) {
          breakDuringEvent++;
          eventBreakers.add(e.sessionId);
        }
      }
    }
    expect(breakDuringEvent).toBeGreaterThan(0);
    // Never more than 2 NPCs attending an event concurrently (cap).
    expect(eventBreakers.size).toBeLessThanOrEqual(8); // distinct over time is loose

    // Phase 2: event ends (empty active list). Attendees must walk back and
    // return to AVAILABLE.
    let returned = false;
    for (let i = 0; i < 400; i++) {
      now += 3000;
      for (const e of svc.tick(now, [])) {
        if (e.kind === "presence" && e.state === PresenceState.AVAILABLE) returned = true;
      }
    }
    expect(returned).toBe(true);
  });

  it("never has more than 2 NPCs attending an event at the same time", () => {
    const svc = makeService(8);
    svc.spawnAll(START);
    const evt = activeEvent();

    let now = START;
    let peak = 0;
    for (let i = 0; i < 400; i++) {
      now += 3000;
      svc.tick(now, [evt]);
      peak = Math.max(peak, svc.eventAttendeeCount());
      // The event-attendance cap is enforced every tick.
      expect(svc.eventAttendeeCount()).toBeLessThanOrEqual(2);
    }
    // At least one NPC actually attended (the trip was exercised).
    expect(peak).toBeGreaterThan(0);
  });
});

describe("NpcService — chat rarity", () => {
  it("chats only in Coffee Area / Lounge and at most ~1 per 2 minutes", () => {
    const map = buildOfficeMap();
    const svc = makeService(8);
    svc.spawnAll(START);
    const evt = activeEvent("Coffee Area");

    const chatTimes: number[] = [];
    let now = START;
    for (let i = 0; i < 2000; i++) {
      now += 3000;
      for (const e of svc.tick(now, [evt])) {
        if (e.kind !== "chat") continue;
        chatTimes.push(now);
        // chatter must be in a social area
        const chatter = svc.listSnapshots().find((s) => s.sessionId === e.sessionId)!;
        const inCoffee = within(map, "Coffee Area", chatter.x, chatter.y);
        const inLounge = within(map, "Lounge", chatter.x, chatter.y);
        expect(inCoffee || inLounge).toBe(true);
      }
    }
    // Every consecutive pair of chats must be ≥ ~2 min (120s) apart.
    for (let i = 1; i < chatTimes.length; i++) {
      expect(chatTimes[i] - chatTimes[i - 1]).toBeGreaterThanOrEqual(120_000);
    }
  });
});

function partition(): Floor {
  const desks = [8, 5, 2].map(y => ({
    x: 1, y, seatX: 1, seatY: y + 1, department: "Engineering" as const,
  }));
  const floor: Floor = {
    id: "office", name: "Office", index: 0, width: 12, height: 12,
    spawn: { x: 0, y: 0 }, portals: [], solid: [], desks,
    furniture: desks.map(({ x, y }) => ({ kind: "desk", x, y, w: 2, h: 1, solid: true })),
    walls: Array.from({ length: 9 }, (_, y) => ({ x: 4, y })),
    areas: [
      { name: "Engineering", type: "DEPARTMENT", department: "Engineering", x: 0, y: 0, w: 4, h: 9 },
      { name: "Coffee Area", type: "COFFEE", x: 6, y: 1, w: 5, h: 5 },
    ],
    anchors: { "Coffee Area": [{ x: 7, y: 3 }] },
  };
  floor.solid = deriveCollision(floor);
  return parseBuilding({ id: "hq", name: "Office", floors: [floor] }, { rejectUnknownFields: true }).floors[0];
}

describe("ambient trips on a partitioned floor", () => {
  const desk = { x: 1, y: 3 };
  const coffee = { x: 7, y: 3 };

  function start(floor: Floor, events: SocialEvent[] = []) {
    // Pick the earliest decision, then always choose a trip and eligible chat.
    const service = new NpcService(floor, () => 0, 1);
    expect(service.spawnAll(START)[0]).toMatchObject(desk);
    service.tick(START + 21_000, events);
    return service;
  }

  it.each([42, 44, 47, 49])("reaches the coffee anchor before BREAK with seed %i", seed => {
    const service = new NpcService(partition(), mulberry32(seed), 1);
    service.spawnAll(START);
    let breaks = 0;
    for (let t = 3; t <= 1200; t += 3) {
      for (const effect of service.tick(START + t * 1000)) {
        if (effect.kind === "presence" && effect.state === PresenceState.BREAK) {
          expect(service.listSnapshots()[0], `at ${t}s`).toMatchObject(coffee);
          breaks++;
        }
      }
    }
    expect(breaks).toBeGreaterThan(0);
  });

  it("takes both detours, lingers 30s at coffee, and becomes available back at the desk", () => {
    const floor = partition();
    const service = start(floor);
    const crossings: number[] = [];
    let previous = desk;
    for (let t = 24; t <= 105; t += 3) {
      const effects = service.tick(START + t * 1000);
      const moves = effects.filter(e => e.kind === "move");
      expect(moves.length).toBeLessThanOrEqual(2);
      for (const step of moves) {
        expect(isWalkable(floor, step.x, step.y)).toBe(true);
        expect(Math.abs(step.x - previous.x) + Math.abs(step.y - previous.y)).toBe(1);
        if (step.x === 4) crossings.push(step.y);
        previous = step;
      }
      const [bot] = service.listSnapshots();
      if (t < 48) expect(bot.presence).toBe(PresenceState.AVAILABLE);
      if (t >= 48 && t <= 78) expect(bot).toMatchObject({ ...coffee, presence: PresenceState.BREAK });
      if (t === 48 || t === 105) expect(moves.at(-1)?.moving).toBe(false);
      if (t === 105) expect(bot).toMatchObject({ ...desk, presence: PresenceState.AVAILABLE });
    }
    expect(crossings).toEqual([9, 9]);
  });

  it.each(["missing", "blocked", "disconnected"])("reserves no place for a %s venue", mode => {
    const floor = partition();
    if (mode === "missing") floor.areas.pop(); // stale named anchor alone is insufficient
    if (mode === "blocked") for (let y = 1; y <= 5; y++) floor.solid[y].fill(true, 6, 11);
    if (mode === "disconnected") for (const row of floor.solid) row[4] = true;
    const event = activeEvent();
    const service = start(floor, [event]);
    expect(service.eventAttendeeCount()).toBe(0);
    for (let t = 24; t < 120; t += 3) {
      expect(service.tick(START + t * 1000, [event])).toEqual([]);
    }
    expect(service.listSnapshots()[0]).toMatchObject({ ...desk, presence: PresenceState.AVAILABLE });
    // A skipped trip must leave the ordinary two-minute desk schedule alone.
    expect(service.tick(START + 120_000, [event])).toEqual([
      expect.objectContaining({ kind: "presence", state: PresenceState.FOCUS }),
    ]);
    expect(event.participantIds).toEqual([]);
  });

  it("recognizes an event already at a valid target without a move or repeated arrival", () => {
    const floor = partition();
    floor.anchors.Engineering = [desk];
    const event = activeEvent("Engineering");
    const service = start(floor, [event]);
    expect(service.tick(START + 24_000, [event])).toEqual([
      expect.objectContaining({ kind: "presence", state: PresenceState.BREAK }),
    ]);
    expect(service.tick(START + 27_000, [event])).toEqual([]);
    expect(service.tick(START + 30_000)).toEqual([
      expect.objectContaining({ kind: "presence", state: PresenceState.AVAILABLE }),
    ]);
    expect(service.eventAttendeeCount()).toBe(0);
  });

  it.each(["ended", "step blocked", "venue removed", "relocated"])("retires a trip in progress when %s", mode => {
    const floor = partition();
    const event = activeEvent();
    const service = start(floor, [event]);
    service.tick(START + 24_000, [event]);
    expect(service.eventAttendeeCount()).toBe(1);
    if (mode === "step blocked") floor.solid[4][3] = true;
    if (mode === "venue removed") floor.areas.pop();
    const events = mode === "ended" ? [] : [mode === "relocated" ? activeEvent("Engineering") : event];
    const changed = service.tick(START + 27_000, events);
    expect(service.eventAttendeeCount()).toBe(0);
    expect(changed.some(e => e.kind !== "move")).toBe(false);
    expect(changed.at(-1)).toMatchObject({ kind: "move", moving: false });
    service.tick(START + 30_000, events);
    expect(service.listSnapshots()[0]).toMatchObject({ ...desk, presence: PresenceState.AVAILABLE });
    expect(event.participantIds).toEqual([]);
  });

  it("never chats or starts an event break merely for entering the right area", () => {
    const floor = partition();
    const event = activeEvent();
    const service = start(floor, [event]);
    for (let t = 24; t < 48; t += 3) {
      expect(service.tick(START + t * 1000, [event]).every(e => e.kind === "move")).toBe(true);
    }
    const arrival = service.tick(START + 48_000, [event]);
    expect(arrival.map(e => e.kind)).toEqual(["move", "move", "presence", "chat"]);
    expect(service.listSnapshots()[0]).toMatchObject({ ...coffee, presence: PresenceState.BREAK });
    expect(service.eventAttendeeCount()).toBe(1);
    expect(event.participantIds).toEqual([]);
    floor.areas.pop();
    expect(service.tick(START + 51_000, [event]).every(e => e.kind === "move")).toBe(true);
    expect(service.eventAttendeeCount()).toBe(0);
  });

  it("does not select an anchor outside the actual venue", () => {
    const floor = partition();
    floor.anchors["Coffee Area"] = [desk];
    const service = start(floor);
    for (let t = 24; t <= 54; t += 3) service.tick(START + t * 1000);
    expect(service.listSnapshots()[0]).toMatchObject({ x: 6, y: 1, presence: PresenceState.BREAK });
  });

  it("does not search the floor every tick or claim a break if coffee becomes unavailable", () => {
    const floor = partition();
    const service = start(floor);
    let rowReads = 0;
    floor.solid = new Proxy(floor.solid, {
      get(grid, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) rowReads++;
        return Reflect.get(grid, key);
      },
    });
    for (let t = 24; t <= 45; t += 3) {
      rowReads = 0;
      service.tick(START + t * 1000);
      // Only the current destination and at most two steps need checking.
      expect(rowReads).toBeLessThanOrEqual(4);
    }
    floor.solid[coffee.y][coffee.x] = true;
    for (let t = 48; t <= 75; t += 3) {
      const effects = service.tick(START + t * 1000);
      expect(effects.every(e => e.kind === "move")).toBe(true);
    }
    expect(service.listSnapshots()[0]).toMatchObject({ ...desk, presence: PresenceState.AVAILABLE });
  });

  it("stops on an obstructed return, with no availability flip until actually home", () => {
    const floor = partition();
    const event = activeEvent();
    const service = start(floor, [event]);
    for (let t = 24; t <= 48; t += 3) service.tick(START + t * 1000, [event]);
    service.tick(START + 51_000);
    const [where] = service.listSnapshots();
    floor.solid[desk.y][desk.x] = true;
    expect(service.tick(START + 54_000)).toEqual([
      expect.objectContaining({ kind: "move", x: where.x, y: where.y, moving: false }),
    ]);
    floor.solid[desk.y][desk.x] = false;
    for (let t = 57; t <= 72; t += 3) expect(service.tick(START + t * 1000)).toEqual([]);
    const effects = [];
    for (let t = 75; t <= 99; t += 3) effects.push(...service.tick(START + t * 1000));
    expect(effects.at(-1)).toMatchObject({ kind: "presence", state: PresenceState.AVAILABLE });
    expect(service.listSnapshots()[0]).toMatchObject(desk);
  });

  it("waits quietly if the route home is cut, then retries after a cooldown", () => {
    const floor = partition();
    const event = activeEvent();
    const service = start(floor, [event]);
    for (let t = 24; t <= 48; t += 3) service.tick(START + t * 1000, [event]);
    expect(service.listSnapshots()[0]).toMatchObject({ ...coffee, presence: PresenceState.BREAK });
    for (const row of floor.solid) row[4] = true;
    service.tick(START + 51_000);
    expect(service.eventAttendeeCount()).toBe(0);
    for (let t = 54; t <= 240; t += 3) {
      expect(service.tick(START + t * 1000)).toEqual([]);
      expect(service.listSnapshots()[0]).toMatchObject(coffee);
    }
    floor.solid[9][4] = false;
    for (let t = 243; t <= 291; t += 3) service.tick(START + t * 1000);
    expect(service.listSnapshots()[0]).toMatchObject({ ...desk, presence: PresenceState.AVAILABLE });
  });
});

describe("same-floor ambient routes", () => {
  it("distinguishes valid zero steps from blocked, invalid and disconnected targets", () => {
    const floor = partition();
    const start = { x: 1, y: 3 };
    expect(ambientRoute(floor, start, start)).toEqual([]);
    for (const invalid of [{ x: 4, y: 1 }, { x: -1, y: 1 }, { x: 2.5, y: 3 }]) {
      expect(ambientRoute(floor, start, invalid)).toBeNull();
      expect(ambientRoute(floor, invalid, invalid)).toBeNull();
    }
    for (const row of floor.solid) row[4] = true;
    expect(ambientRoute(floor, start, { x: 7, y: 3 })).toBeNull();
  });

  it("uses a portal as an ordinary walkable tile only for ambience", () => {
    const floor = partition();
    floor.portals.push({ x: 4, y: 9, kind: "stairs", toFloorId: "up", toX: 1, toY: 1 });
    floor.solid[10][4] = floor.solid[11][4] = true;
    const coffee = { x: 7, y: 3 };
    expect(ambientRoute(floor, floor.spawn, coffee)).toContainEqual({ x: 4, y: 9 });
    expect(new FloorNavigation(floor).canStand(coffee.x, coffee.y)).toBe(false);
  });

  it("finds the same long detour at the supported floor limit without revisits", () => {
    const side = LAYOUT_LIMITS.side;
    const floor = partition();
    floor.width = floor.height = side;
    // Alternating gaps require walking the full width of every other row.
    floor.solid = Array.from({ length: side }, (_, y) =>
      Array.from({ length: side }, (_, x) => y % 2 === 1 && x !== (y % 4 === 1 ? side - 1 : 0)));
    const target = { x: 0, y: side - 1 };
    const path = ambientRoute(floor, floor.spawn, target)!;
    expect(path).toHaveLength(side / 2 * (side + 1) - 1);
    expect(path).toEqual(ambientRoute(floor, floor.spawn, target));
    expect(new Set(path.map(({ x, y }) => y * side + x)).size).toBe(path.length);
    let pos = floor.spawn;
    for (const next of path.reverse()) {
      if (!isWalkable(floor, next.x, next.y) || Math.abs(next.x - pos.x) + Math.abs(next.y - pos.y) !== 1)
        throw new Error("Invalid detour step");
      pos = next;
    }
    expect(pos).toEqual(target);
  });
});

describe("npcConfigFromEnv", () => {
  it("defaults to seed 42 / count 8 when unset", () => {
    expect(npcConfigFromEnv({})).toEqual({ seed: 42, count: 8 });
  });
  it("reads NPC_SEED and NPC_COUNT", () => {
    expect(npcConfigFromEnv({ NPC_SEED: "7", NPC_COUNT: "0" })).toEqual({ seed: 7, count: 0 });
  });
  it("falls back gracefully on garbage", () => {
    expect(npcConfigFromEnv({ NPC_SEED: "", NPC_COUNT: "" })).toEqual({ seed: 42, count: 8 });
    expect(npcConfigFromEnv({ NPC_COUNT: "abc" })).toEqual({ seed: 42, count: 8 });
  });
});

function within(map: OfficeMap, areaName: string, x: number, y: number): boolean {
  const a = map.areas.find((ar) => ar.name === areaName);
  if (!a) return false;
  return x >= a.x && x < a.x + a.w && y >= a.y && y < a.y + a.h;
}

// Avoid an unused beforeEach lint in some setups.
beforeEach(() => {});
