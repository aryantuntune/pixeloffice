// ---------------------------------------------------------------------------
// Ambient office NPCs — framework-free behavior service.
//
// This service owns a roster of server-driven NPC "players" that wander, take
// coffee breaks, occasionally join active social events, and rarely chat. They
// exist purely so the office never feels empty — they are AMBIENCE, not fake
// coworkers:
//   - NPCs NEVER join meetings, never touch HR, never respond to humans.
//   - NPCs never auto-move a HUMAN avatar (human agency is untouched).
//   - No surveillance: NPCs track nothing about real users.
//
// It is intentionally Colyseus-free. `tick(nowMs, activeEvents)` advances every
// NPC's behavior and RETURNS an array of EFFECTS. The OfficeRoom (the only
// Colyseus seam) translates those effects into wire broadcasts. Determinism is
// achieved by injecting BOTH the clock (`now` passed to tick) and a seeded PRNG
// (constructor) — the service never reads the global clock or Math.random.
// ---------------------------------------------------------------------------

import {
  ambientRoute,
  EVENT_AREA,
  isWalkable,
  PresenceState,
  type TilePos,
  type Area,
  type AvatarId,
  type Department,
  type Direction,
  type OfficeMap,
  type PlayerSnapshot,
  type PresenceSource,
  type SocialEvent,
} from "@pixeloffice/shared";

/** A tiny, fast, fully-deterministic PRNG (mulberry32). Returns [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Behavior state machine for a single NPC. */
export type NpcBehavior =
  | "AT_DESK"
  | "WANDERING"
  | "COFFEE"
  | "AT_EVENT"
  | "RETURNING"
  | "WAITING_TO_RETURN";

/** A live NPC record. Coordinates are TILE coordinates. */
export interface NpcRecord {
  sessionId: string;
  userId: string;
  name: string;
  department: Department;
  avatarId: AvatarId;
  x: number;
  y: number;
  dir: Direction;
  presence: PresenceState;
  source: PresenceSource;
  homeSeat: TilePos;
  behavior: NpcBehavior;
  /** Stack of remaining steps. The next tile is at the end. */
  path: TilePos[];
  /** Final destination tile of the active trip (coffee/event/return target). */
  target: TilePos | null;
  /** ms timestamp after which the current behavior may transition. */
  nextDecisionAt: number;
  /** When AT_EVENT, the event being attended (so we leave when it ends). */
  eventId: string | null;
  /** Desk focus/available flips on this schedule (ms timestamp). */
  nextDeskFlipAt: number;
}

/** Effects returned by tick() for the room to translate into wire messages. */
export type NpcEffect =
  | { kind: "move"; sessionId: string; x: number; y: number; dir: Direction; moving: boolean }
  | { kind: "presence"; sessionId: string; state: PresenceState; source: PresenceSource }
  | { kind: "chat"; sessionId: string; name: string; text: string };

interface RosterEntry {
  name: string;
  department: Department;
  avatarId: AvatarId;
}

/** 8 charming defaults spread across all four departments, distinct avatars. */
const DEFAULT_ROSTER: RosterEntry[] = [
  { name: "Pixel Pete", department: "Engineering", avatarId: "emerald" },
  { name: "Buggy Bao", department: "Engineering", avatarId: "ruby" },
  { name: "Maple Quinn", department: "Product", avatarId: "sapphire" },
  { name: "Sundae Sol", department: "Product", avatarId: "amber" },
  { name: "Indigo Wren", department: "Design", avatarId: "violet" },
  { name: "Coco Reyes", department: "Design", avatarId: "slate" },
  { name: "Tilly Park", department: "HR", avatarId: "amber" },
  { name: "Benji Frost", department: "HR", avatarId: "sapphire" },
];

const CHAT_LINES = [
  "anyone for coffee? ☕",
  "shipping it 🚀",
  "brb, refilling",
  "great standup today!",
  "who moved my mug 😅",
  "love this view",
  "happy Friday, team",
  "need a caffeine top-up",
];

// Behavior timing (ms). Generous so the office feels calm, not frantic. These
// are wall-clock durations; the room ticks ~every 3s so steps are paced.
const WANDER_MIN_MS = 20_000;
const WANDER_MAX_MS = 90_000;
const WANDER_STEPS_MIN = 2;
const WANDER_STEPS_MAX = 6;
const COFFEE_LINGER_MS = 30_000;
const DESK_FLIP_MIN_MS = 120_000; // 2 min
const DESK_FLIP_MAX_MS = 300_000; // 5 min
const COFFEE_CHANCE = 0.15; // chance a decision becomes a coffee trip vs wander
const STEPS_PER_TICK = 2; // at most this many move effects per NPC per tick
const CHAT_COOLDOWN_MS = 120_000; // ≤ ~1 canned line per 2 min across ALL NPCs
const CHAT_CHANCE = 0.25; // when eligible + in coffee/lounge

/**
 * Ambient NPC behavior engine. Construct ONCE (the container owns it), give it
 * the office map + a seeded PRNG, then call spawnAll() at room create and
 * tick(now, activeEvents) on the room's clock interval.
 */
export class NpcService {
  private readonly map: OfficeMap;
  private readonly rng: () => number;
  private readonly count: number;
  private readonly npcs = new Map<string, NpcRecord>();
  /** Last time ANY NPC emitted a canned chat line (rarity cap across all). */
  private lastChatAt = -Infinity;

  /**
   * @param map     office map (collision + anchors); source of walkable tiles.
   * @param rng     seeded PRNG returning [0,1) — injected for determinism.
   * @param count   number of NPCs to spawn (clamped 0..16; 0 disables).
   */
  constructor(map: OfficeMap, rng: () => number, count: number) {
    this.map = map;
    this.rng = rng;
    this.count = clampCount(count);
  }

  /** Read-only snapshot of NPC sessionIds (for the room's NPC guards). */
  npcSessionIds(): Set<string> {
    return new Set(this.npcs.keys());
  }

  isNpc(sessionId: string): boolean {
    return this.npcs.has(sessionId);
  }

  /** Number of NPCs currently attending a social event (the ≤2 cap subject). */
  eventAttendeeCount(): number {
    return this.countAttendees();
  }

  /**
   * Build the roster and seat each NPC at a desk. Returns the PlayerSnapshots so
   * the room can insert them into its player map (they then ride out on WELCOME
   * naturally — no join broadcast needed at create). Idempotent-ish: calling it
   * again would re-add; the room calls it exactly once in onCreate.
   */
  spawnAll(nowMs: number, reserved?: (x: number, y: number) => boolean): PlayerSnapshot[] {
    const snapshots: PlayerSnapshot[] = [];
    if (this.count === 0) return snapshots;

    const roster = DEFAULT_ROSTER.slice(0, this.count);
    const seats = this.assignSeats(roster, reserved);

    roster.forEach((entry, i) => {
      const sessionId = `npc-${i + 1}`;
      const seat = seats[i];
      if (!seat) return;
      // First desk flip is the AVAILABLE/FOCUS schedule; start AVAILABLE.
      const npc: NpcRecord = {
        sessionId,
        userId: `npc-user-${i + 1}`,
        name: entry.name,
        department: entry.department,
        avatarId: entry.avatarId,
        x: seat.x,
        y: seat.y,
        dir: "down",
        presence: PresenceState.AVAILABLE,
        source: "SYSTEM",
        homeSeat: { x: seat.x, y: seat.y },
        behavior: "AT_DESK",
        path: [],
        target: null,
        nextDecisionAt: nowMs + this.randRange(WANDER_MIN_MS, WANDER_MAX_MS),
        eventId: null,
        nextDeskFlipAt: nowMs + this.randRange(DESK_FLIP_MIN_MS, DESK_FLIP_MAX_MS),
      };
      this.npcs.set(sessionId, npc);
      snapshots.push(this.toSnapshot(npc));
    });

    return snapshots;
  }

  /** Current NPC players as wire snapshots (for any read model). */
  listSnapshots(): PlayerSnapshot[] {
    return Array.from(this.npcs.values()).map((n) => this.toSnapshot(n));
  }

  /**
   * Advance every NPC by one room tick. Returns the effects the room must
   * broadcast. `activeEvents` lets idle NPCs drift to a live social event and
   * leave when it ends. Pure w.r.t. the global clock — `nowMs` is injected.
   */
  tick(nowMs: number, activeEvents: SocialEvent[] = []): NpcEffect[] {
    const effects: NpcEffect[] = [];
    const activeById = new Map(activeEvents.map((e) => [e.id, e]));

    // Choose at most ONE social event for new attendees this tick; 1-2 idle
    // NPCs may drift to it (we cap joiners at 2 total currently attending).
    const targetEvent = this.pickJoinableEvent(activeEvents);

    for (const npc of this.npcs.values()) {
      this.advance(npc, nowMs, activeById, targetEvent, effects);
    }
    return effects;
  }

  // -------------------------------------------------------------------------
  // Per-NPC state machine
  // -------------------------------------------------------------------------

  private advance(
    npc: NpcRecord,
    nowMs: number,
    activeById: Map<string, SocialEvent>,
    targetEvent: SocialEvent | null,
    effects: NpcEffect[],
  ): void {
    // A reservation is valid only while the same event and destination exist.
    // This also retires a trip that is still on the way when the event ends.
    if (npc.behavior === "AT_EVENT" || npc.behavior === "COFFEE") {
      const venue = npc.behavior === "COFFEE"
        ? EVENT_AREA.COFFEE_BREAK
        : npc.eventId && activeById.get(npc.eventId)?.areaName;
      if (!venue || !npc.target || !inArea(this.map, venue, npc.target.x, npc.target.y) ||
          !isWalkable(this.map, npc.target.x, npc.target.y)) {
        this.beginReturn(npc, nowMs, effects);
      }
    }

    switch (npc.behavior) {
      case "AT_DESK": {
        this.maybeFlipDesk(npc, nowMs, effects);
        if (nowMs < npc.nextDecisionAt) return;
        if (targetEvent && this.countAttendees() < 2 && this.chance(0.5)) {
          const tiles = walkableAnchorsOrArea(this.map, targetEvent.areaName);
          if (tiles.length) this.startTrip(npc, "AT_EVENT", this.pick(tiles), targetEvent.id);
        } else if (this.chance(COFFEE_CHANCE)) {
          const tiles = walkableAnchorsOrArea(this.map, EVENT_AREA.COFFEE_BREAK);
          if (tiles.length) this.startTrip(npc, "COFFEE", this.pick(tiles));
        } else {
          const steps = Math.round(this.randRange(WANDER_STEPS_MIN, WANDER_STEPS_MAX));
          this.startTrip(npc, "WANDERING", this.randomWalkableNear(npc.x, npc.y, steps));
        }
        // A missing venue or an unreachable target also waits for a new decision.
        npc.nextDecisionAt = nowMs + this.randRange(WANDER_MIN_MS, WANDER_MAX_MS);
        return;
      }

      case "WANDERING": {
        if (this.walkSteps(npc, effects) !== "moving") this.beginReturn(npc, nowMs, effects);
        return;
      }

      case "COFFEE":
      case "AT_EVENT": {
        const result = this.walkSteps(npc, effects);
        if (result === "moving") return;
        if (result === "blocked") {
          this.beginReturn(npc, nowMs, effects);
          return;
        }
        // Only a confirmed arrival (including a valid zero-step trip) can
        // start a break. A coffee linger is timed from this tick.
        if (npc.presence !== PresenceState.BREAK) {
          this.setPresence(npc, PresenceState.BREAK, "SYSTEM", effects);
          if (npc.behavior === "COFFEE") npc.nextDecisionAt = nowMs + COFFEE_LINGER_MS;
        }
        this.maybeChat(npc, nowMs, effects);
        if (npc.behavior === "COFFEE" && nowMs >= npc.nextDecisionAt) {
          this.beginReturn(npc, nowMs, effects);
        }
        return;
      }

      case "WAITING_TO_RETURN": {
        if (nowMs >= npc.nextDecisionAt) this.beginReturn(npc, nowMs, effects);
        return;
      }

      case "RETURNING": {
        const result = this.walkSteps(npc, effects);
        if (result === "moving") return;
        if (result === "blocked" || npc.x !== npc.homeSeat.x || npc.y !== npc.homeSeat.y) {
          this.waitToReturn(npc, nowMs);
          return;
        }
        npc.behavior = "AT_DESK";
        npc.target = null;
        this.setPresence(npc, PresenceState.AVAILABLE, "SYSTEM", effects);
        npc.nextDecisionAt = nowMs + this.randRange(WANDER_MIN_MS, WANDER_MAX_MS);
        npc.nextDeskFlipAt = nowMs + this.randRange(DESK_FLIP_MIN_MS, DESK_FLIP_MAX_MS);
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Behavior transitions
  // -------------------------------------------------------------------------

  /** Flip a seated NPC between AVAILABLE and FOCUS every few minutes. */
  private maybeFlipDesk(npc: NpcRecord, nowMs: number, effects: NpcEffect[]): void {
    if (nowMs < npc.nextDeskFlipAt) return;
    const next = npc.presence === PresenceState.FOCUS ? PresenceState.AVAILABLE : PresenceState.FOCUS;
    this.setPresence(npc, next, "SYSTEM", effects);
    npc.nextDeskFlipAt = nowMs + this.randRange(DESK_FLIP_MIN_MS, DESK_FLIP_MAX_MS);
  }

  /** Commit only a complete trip. A failed plan never takes an event slot. */
  private startTrip(
    npc: NpcRecord, behavior: "WANDERING" | "COFFEE" | "AT_EVENT" | "RETURNING",
    target: TilePos, eventId: string | null = null,
  ): boolean {
    const path = ambientRoute(this.map, npc, target);
    if (!path) return false;
    npc.behavior = behavior;
    npc.eventId = eventId;
    npc.target = { ...target };
    npc.path = path;
    return true;
  }

  private beginReturn(npc: NpcRecord, nowMs: number, effects: NpcEffect[]): void {
    if (this.startTrip(npc, "RETURNING", npc.homeSeat)) return;
    if (npc.path.length) this.stop(npc, effects);
    this.waitToReturn(npc, nowMs);
  }

  /** No desk transitions while stranded. Never search for a way home every tick. */
  private waitToReturn(npc: NpcRecord, nowMs: number): void {
    npc.behavior = "WAITING_TO_RETURN";
    npc.eventId = null;
    npc.target = null;
    npc.path = [];
    npc.nextDecisionAt = nowMs + WANDER_MIN_MS;
  }

  private stop(npc: NpcRecord, effects: NpcEffect[]): void {
    npc.path = [];
    effects.push({ kind: "move", sessionId: npc.sessionId, x: npc.x, y: npc.y, dir: npc.dir, moving: false });
  }

  private walkSteps(npc: NpcRecord, effects: NpcEffect[]): "moving" | "blocked" | "arrived" {
    const target = npc.target;
    if (!target || !isWalkable(this.map, target.x, target.y)) {
      this.stop(npc, effects);
      return "blocked";
    }
    for (let i = 0; i < STEPS_PER_TICK && npc.path.length; i++) {
      const next = npc.path.pop()!;
      const dir = stepDir(npc.x, npc.y, next.x, next.y);
      if (!dir || !isWalkable(this.map, next.x, next.y)) {
        this.stop(npc, effects);
        return "blocked";
      }
      npc.dir = dir;
      npc.x = next.x;
      npc.y = next.y;
      const moving = npc.path.length > 0;
      effects.push({ kind: "move", sessionId: npc.sessionId, x: npc.x, y: npc.y, dir, moving });
    }
    if (npc.path.length) return "moving";
    return npc.x === target.x && npc.y === target.y ? "arrived" : "blocked";
  }

  // -------------------------------------------------------------------------
  // Chat (rare, capped across ALL NPCs, only in Coffee Area / Lounge)
  // -------------------------------------------------------------------------

  private maybeChat(npc: NpcRecord, nowMs: number, effects: NpcEffect[]): void {
    if (nowMs - this.lastChatAt < CHAT_COOLDOWN_MS) return;
    if (!this.inSocialArea(npc.x, npc.y)) return;
    if (!this.chance(CHAT_CHANCE)) return;
    const text = this.pick(CHAT_LINES);
    this.lastChatAt = nowMs;
    effects.push({ kind: "chat", sessionId: npc.sessionId, name: npc.name, text });
  }

  private inSocialArea(x: number, y: number): boolean {
    return inArea(this.map, EVENT_AREA.COFFEE_BREAK, x, y) || inArea(this.map, EVENT_AREA.TEAM_GATHERING, x, y);
  }

  // -------------------------------------------------------------------------
  // Seating
  // -------------------------------------------------------------------------

  /** Use spare desks on this floor only. The first two seats per team and
   * the entrance always belong to people, even in a one-tile office. */
  private assignSeats(roster: RosterEntry[], reserved?: (x: number, y: number) => boolean) {
    const byDept = new Map<Department, Array<{ x: number; y: number }>>();
    for (const dept of new Set(roster.map(r => r.department))) {
      const seats = this.map.desks.filter(d => d.department === dept).slice(2)
        .map(d => ({ x: d.seatX, y: d.seatY }))
        .filter(({ x, y }) => (x !== this.map.spawn.x || y !== this.map.spawn.y) &&
          isWalkable(this.map, x, y) && !reserved?.(x, y));
      byDept.set(dept, seats);
    }
    return roster.map(entry => byDept.get(entry.department)?.pop());
  }

  // -------------------------------------------------------------------------
  // Pathing + RNG helpers
  // -------------------------------------------------------------------------

  /** A walkable tile reached by `steps` greedy random walkable steps from start. */
  private randomWalkableNear(sx: number, sy: number, steps: number): { x: number; y: number } {
    let cx = sx;
    let cy = sy;
    for (let i = 0; i < steps; i++) {
      const dirs: Array<{ x: number; y: number }> = [
        { x: cx + 1, y: cy },
        { x: cx - 1, y: cy },
        { x: cx, y: cy + 1 },
        { x: cx, y: cy - 1 },
      ];
      const walkable = dirs.filter((d) => isWalkable(this.map, d.x, d.y));
      if (walkable.length === 0) break;
      const choice = walkable[Math.floor(this.rng() * walkable.length)];
      cx = choice.x;
      cy = choice.y;
    }
    return { x: cx, y: cy };
  }

  /** First active event with room for more NPC attendees (≤2 attending). */
  private pickJoinableEvent(activeEvents: SocialEvent[]): SocialEvent | null {
    if (activeEvents.length === 0) return null;
    if (this.countAttendees() >= 2) return null;
    return activeEvents[0];
  }

  private countAttendees(): number {
    let n = 0;
    for (const npc of this.npcs.values()) {
      if (npc.behavior === "AT_EVENT") n++;
    }
    return n;
  }

  private setPresence(
    npc: NpcRecord,
    state: PresenceState,
    source: PresenceSource,
    effects: NpcEffect[],
  ): void {
    if (npc.presence === state && npc.source === source) return;
    npc.presence = state;
    npc.source = source;
    effects.push({ kind: "presence", sessionId: npc.sessionId, state, source });
  }

  private toSnapshot(npc: NpcRecord): PlayerSnapshot {
    return {
      sessionId: npc.sessionId,
      userId: npc.userId,
      name: npc.name,
      department: npc.department,
      avatarId: npc.avatarId,
      x: npc.x,
      y: npc.y,
      dir: npc.dir,
      presence: npc.presence,
      source: npc.source,
      isNpc: true,
    };
  }

  private chance(p: number): boolean {
    return this.rng() < p;
  }

  private randRange(min: number, max: number): number {
    return min + this.rng() * (max - min);
  }

  private pick<T>(arr: T[]): T {
    return arr[Math.floor(this.rng() * arr.length)];
  }
}

// ---------------------------------------------------------------------------
// Module-level pure helpers
// ---------------------------------------------------------------------------

function clampCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.min(16, Math.floor(count));
}

/** Walkable anchor tiles for an area, falling back to scanning the area rect. */
function walkableAnchorsOrArea(map: OfficeMap, areaName: string): TilePos[] {
  const area = map.areas.find((a) => a.name === areaName);
  if (!area) return [];
  const anchors = Object.hasOwn(map.anchors, areaName) ? map.anchors[areaName] : [];
  const out = anchors.filter(({ x, y }) => inside(area, x, y) && isWalkable(map, x, y));
  if (out.length) return out;
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      if (isWalkable(map, x, y)) out.push({ x, y });
    }
  }
  return out;
}

function inArea(map: OfficeMap, areaName: string, x: number, y: number): boolean {
  const area = map.areas.find((a) => a.name === areaName);
  return !!area && inside(area, x, y);
}

function inside(area: Area, x: number, y: number): boolean {
  return x >= area.x && x < area.x + area.w && y >= area.y && y < area.y + area.h;
}

function stepDir(fromX: number, fromY: number, toX: number, toY: number): Direction | null {
  if (Math.abs(toX - fromX) + Math.abs(toY - fromY) !== 1) return null;
  if (toX > fromX) return "right";
  if (toX < fromX) return "left";
  if (toY > fromY) return "down";
  if (toY < fromY) return "up";
  return null;
}

/** Read NPC config from env: NPC_SEED (default 42), NPC_COUNT (default 8). */
export function npcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): {
  seed: number;
  count: number;
} {
  const seed = Number.isFinite(Number(env.NPC_SEED)) && env.NPC_SEED !== undefined && env.NPC_SEED !== ""
    ? Number(env.NPC_SEED)
    : 42;
  const count = env.NPC_COUNT !== undefined && env.NPC_COUNT !== ""
    ? Number(env.NPC_COUNT)
    : 8;
  return { seed, count: Number.isFinite(count) ? count : 8 };
}
