// ---------------------------------------------------------------------------
// Social event engine (coffee breaks, gatherings, town halls).
// Framework-independent: emits domain events; the room translates them to wire
// messages. Never reads the system clock itself — callers pass `nowMs`.
// ---------------------------------------------------------------------------

import { SlotAllocator } from "../rooms/slot-allocator";
import { EventEmitter } from "node:events";
import {
  EVENT_AREA,
  SOCIAL_EVENT_TYPES,
  type AreaType,
  type JoinedEvent,
  type SocialEvent,
  type SocialEventType,
} from "@pixeloffice/shared";

export interface EventDestinations {
  readonly names: readonly string[];
  release(): void;
}

export class EventCreationPaused extends Error {
  constructor() { super("Office layout is changing. Try starting the event again shortly."); }
}

const VENUE_TYPE: Record<SocialEventType, AreaType> = {
  COFFEE_BREAK: "COFFEE",
  TEA_BREAK: "COFFEE",
  TEAM_GATHERING: "LOUNGE",
  TOWN_HALL: "RECEPTION",
};

export class EventVenueUnavailable extends Error {
  constructor(name: string, kind: AreaType) {
    super(`The live layout needs one reachable ${kind.toLowerCase()} area named “${name}”.`);
  }
}

export class InvalidEventDuration extends Error {
  constructor() { super("The event duration is too short or too long. Check the number of minutes."); }
}

export interface JoinResult {
  event: SocialEvent;
  /** Stable seat slot (lowest free index) — used to pick the seating anchor. */
  anchorIndex: number;
}

let eventSeq = 0;

export function isSocialEventType(value: unknown): value is SocialEventType {
  return typeof value === "string" && (SOCIAL_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * Emits:
 *   "created" (event: SocialEvent)
 *   "updated" (event: SocialEvent, changedSessionId: string) — on join/leave
 *   "ended"   (eventId: string, formerMembers: readonly string[]) — on expiry
 */
export class EventService extends EventEmitter {
  private readonly events = new Map<string, SocialEvent>();
  /** Per-event stable seat slots: eventId -> (sessionId -> slotIndex). */
  private readonly slots = new SlotAllocator();

  private readonly holds = new Set<symbol>();

  /** Standalone membership readers have no layout and cannot start events. */
  constructor(private readonly hasVenue: (name: string, kind: AreaType) => boolean = () => false) {
    super();
  }

  /** Reserve a stable set of destinations through a layout decision. Expiry,
   * leave and disconnect can still remove dependencies during the hold. */
  holdDestinations(nowMs: number): EventDestinations {
    const key = Symbol();
    const names = this.activeEvents(nowMs).map(event => event.areaName);
    this.holds.add(key);
    return { names, release: () => { this.holds.delete(key); } };
  }

  createEvent(type: SocialEventType, title: string, durationMinutes: number, nowMs: number): SocialEvent {
    if (this.holds.size) throw new EventCreationPaused();
    // Do not yield between checking the accepted layout and registering the
    // dependency. A concurrent publication must observe this event or hold it.
    const areaName = EVENT_AREA[type];
    const kind = VENUE_TYPE[type];
    if (!this.hasVenue(areaName, kind)) throw new EventVenueUnavailable(areaName, kind);
    const start = nowMs;
    const end = start + Math.round(durationMinutes * 60_000);
    // A positive duration can round to zero or exceed the Date range after addition.
    if (!Number.isSafeInteger(start) || start < 0 || !(end > start) || !Number.isFinite(new Date(end).getTime())) {
      throw new InvalidEventDuration();
    }
    const event: SocialEvent = {
      // Derive the id from the injected clock (honors the "never reads the
      // system clock" contract and keeps ids deterministic under test).
      id: `event_${nowMs}_${eventSeq++}`,
      type,
      title,
      areaName,
      startTime: start,
      endTime: end,
      participantIds: [],
    };
    this.events.set(event.id, event);
    this.emit("created", event);
    return event;
  }

  /** Active (not expired) events as of `nowMs`. */
  activeEvents(nowMs: number): SocialEvent[] {
    return Array.from(this.events.values()).filter((e) => nowMs < e.endTime);
  }

  /** Only a local offer may include the participant list. Derive both views
   * in one pass from the current memberships, including unrouted events. */
  snapshotFor(sessionId: string, nowMs: number, isLocal: (event: SocialEvent) => boolean) {
    const events: SocialEvent[] = [];
    const joinedEvents: JoinedEvent[] = [];
    for (const event of this.activeEvents(nowMs)) {
      if (isLocal(event)) events.push(event);
      else if (event.participantIds.includes(sessionId)) joinedEvents.push({ id: event.id, title: event.title });
    }
    return { events, ...(joinedEvents.length > 0 && { joinedEvents }) };
  }

  getEvent(eventId: string): SocialEvent | null {
    return this.events.get(eventId) ?? null;
  }

  private joinable(eventId: string, nowMs: number): SocialEvent | null {
    if (this.holds.size) return null;
    const event = this.events.get(eventId);
    return event && nowMs < event.endTime ? event : null;
  }

  /** Capacity checks must happen before allocating a slot or emitting an update. */
  previewJoin(eventId: string, sessionId: string, nowMs: number): JoinResult | null {
    const event = this.joinable(eventId, nowMs);
    if (!event) return null;
    return { event, anchorIndex: this.slots.preview(eventId, sessionId) };
  }

  /**
   * Join an event. `nowMs` rejects an already-expired event (the lazy tick may
   * not have removed it yet). The seat slot is the LOWEST FREE index and is
   * stable across re-joins — deriving it from array push position would hand a
   * new joiner an index a still-seated participant occupies after a leave.
   */
  join(eventId: string, sessionId: string, nowMs: number): JoinResult | null {
    const event = this.joinable(eventId, nowMs);
    if (!event) return null;
    const anchorIndex = this.slots.assign(eventId, sessionId);
    if (!event.participantIds.includes(sessionId)) {
      event.participantIds.push(sessionId);
      this.emit("updated", event, sessionId);
    }
    return { event, anchorIndex };
  }

  leave(eventId: string, sessionId: string): SocialEvent | null {
    const event = this.events.get(eventId);
    if (!event) return null;
    const idx = event.participantIds.indexOf(sessionId);
    if (idx === -1) return null;
    event.participantIds.splice(idx, 1);
    this.slots.release(eventId, sessionId);
    this.emit("updated", event, sessionId);
    return event;
  }

  /** Drop a session from every event it joined (on disconnect). */
  removeParticipant(sessionId: string): void {
    for (const id of this.events.keys()) this.leave(id, sessionId);
  }

  /** Is this session currently in any active (not-yet-expired) event as of `nowMs`? */
  isInActiveEvent(sessionId: string, nowMs: number): boolean {
    for (const event of this.events.values()) {
      if (nowMs < event.endTime && event.participantIds.includes(sessionId)) return true;
    }
    return false;
  }

  /** Expire events whose endTime has passed; emits "ended" and removes them. */
  tick(nowMs: number): void {
    for (const [id, event] of this.events) {
      if (nowMs >= event.endTime) {
        const formerMembers = [...event.participantIds];
        this.events.delete(id);
        this.slots.clearSpace(id);
        this.emit("ended", id, formerMembers);
      }
    }
  }
}
