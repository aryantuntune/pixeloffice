// ---------------------------------------------------------------------------
// Presence service — runtime orchestration around the pure presence engine.
//
// Holds per-session records (the ONLY thing tracked, plus explicit status —
// no surveillance). On each tick it resolves presence for every session via
// the pure engine, the CalendarAdapter, and the EventService, then emits
// "change" only when state/source actually changes. It also detects meeting
// start/end per session and emits "meeting-started" / "meeting-ended".
//
// Framework-independent: imports no Colyseus. Never reads the system clock —
// callers (room, tests) always pass `nowMs`.
// ---------------------------------------------------------------------------

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  PresenceState,
  type JoinMeetingPayload,
  type MeetingInfo,
  type MeetingEndedPayload,
  type MeetingUpdatedPayload,
  type PresenceSource,
} from "@pixeloffice/shared";
import { resolvePresence, type ManualStatus } from "./presence-engine";
import { readCurrentCalendar, type CalendarAdapter, type CurrentCalendar } from "../integrations/calendar/calendar-adapter";
import type { EventService } from "../events/event.service";

interface MeetingIdentity {
  id: string;
  origin?: symbol;
}

interface SessionRecord {
  sessionId: string;
  userId: string;
  manualStatus: ManualStatus;
  lastActivityAt: number;
  /** Epoch ms the session began being tracked (joined the office). */
  trackedAt: number;
  lastState: PresenceState;
  lastSource: PresenceSource;
  /** After WELCOME, a running all-hands can be offered independently of status. */
  welcomed: boolean;
  /** Only the current offer, copied so an adapter cannot mutate it in place. */
  offer?: MeetingIdentity & Pick<MeetingInfo, "roomName" | "roomFloorId">;
  /** Separate from the offer object checked at click time. */
  display?: Readonly<MeetingUpdatedPayload>;
  /** Only the identity needed to reconcile a held seat. Never joinable. */
  withdrawn?: MeetingIdentity;
  /** ID-only clicks are ambiguous after withdrawal, replacement or revision.
   * Null disables compatibility for this connection when the set fills up. */
  retiredOffers: Set<string> | null;
  /** Meeting ids the user EXPLICITLY clicked Join on (human agency). */
  joinedMeetingIds: Set<string>;
}

const DEFAULT_AWAY_TIMEOUT_MS = 90_000;
const MAX_RETIRED_OFFERS = 32;
const MAX_RETIRED_ID_LENGTH = 512;

// Project the display label only. Never copy delivery lists or extra fields
// from an adapter, and never retain a mutable reference to its snapshot.
function audienceLabel(audience: MeetingInfo["audience"], previous?: MeetingInfo["audience"]): MeetingInfo["audience"] {
  if (audience?.kind === "office-selected") {
    const { count } = audience;
    if (previous?.kind === audience.kind && count === previous.count) return previous;
    if (Number.isSafeInteger(count) && count > 0) return Object.freeze({ kind: audience.kind, count });
  } else if (audience?.kind === "office-everyone" || audience?.kind === "personal-calendar") {
    return previous?.kind === audience.kind ? previous : Object.freeze({ kind: audience.kind });
  }
  return undefined;
}

function meetingDisplay(meeting: MeetingInfo, previous?: Readonly<MeetingUpdatedPayload>): Readonly<MeetingUpdatedPayload> {
  const { title, startTime, endTime, meetLink } = meeting;
  const audience = audienceLabel(meeting.audience, previous?.audience);
  if (previous && previous.title === title && previous.startTime === startTime &&
      previous.endTime === endTime && previous.meetLink === meetLink && previous.audience === audience) return previous;
  return Object.freeze({
    meetingId: meeting.id,
    meetingDisplayId: previous?.meetingDisplayId ?? randomUUID(),
    revision: previous ? previous.revision + 1 : 0,
    title, startTime, endTime, ...(meetLink !== undefined && { meetLink }), ...(audience && { audience }),
  });
}

export interface PresenceChange {
  sessionId: string;
  state: PresenceState;
  source: PresenceSource;
}

/**
 * Emits:
 *   "change"          ({ sessionId, state, source })  — only on actual change
 *   "meeting-started" ({ sessionId, meeting })        — new or revised invitation
 *   "meeting-updated" ({ sessionId, display })        — display only, same invitation
 *   "meeting-ended"   ({ sessionId, meetingId })      — calendar meeting ends
 */
export class PresenceService extends EventEmitter {
  private readonly records = new Map<string, SessionRecord>();
  /** One key per calendar source, shared by all seats in this office. */
  private readonly originKeys = new Map<symbol, Buffer>();
  private readonly awayTimeoutMs: number;

  constructor(
    private readonly calendar: CalendarAdapter,
    private readonly events: EventService,
    awayTimeoutMs: number = readAwayTimeout(),
  ) {
    super();
    this.awayTimeoutMs = awayTimeoutMs;
  }

  /** Start tracking a session. Initialises as OFFLINE until first resolve. */
  track(sessionId: string, userId: string, nowMs: number): void {
    this.records.set(sessionId, {
      sessionId,
      userId,
      manualStatus: null,
      lastActivityAt: nowMs,
      trackedAt: nowMs,
      lastState: PresenceState.OFFLINE,
      lastSource: "SYSTEM",
      welcomed: false,
      retiredOffers: new Set(),
      joinedMeetingIds: new Set(),
    });
  }

  /**
   * Record that a user EXPLICITLY clicked Join on a meeting (human agency). An
   * "everyone" (empty-participants) meeting that began BEFORE the user joined the
   * office does not auto-apply to them until they take this action — see
   * `meetingApplies`.
   */
  markMeetingJoined(sessionId: string, meetingId: string): void {
    this.records.get(sessionId)?.joinedMeetingIds.add(meetingId);
  }

  /** A delayed legacy Leave without an ID must not release another seat. */
  canLeaveWithoutId(sessionId: string, heldId: string): boolean {
    const joined = this.records.get(sessionId)?.joinedMeetingIds;
    return joined?.size === 1 && joined.has(heldId);
  }

  /**
   * Whether an active meeting should drive this session's presence to IN_MEETING.
   *
   * A meeting the user is EXPLICITLY invited to (non-empty participantIds that
   * includes them — the adapter already filtered) always applies. An "everyone"
   * all-hands meeting (empty participantIds) only auto-applies if it began at or
   * after the user joined the office, OR the user explicitly clicked Join — so a
   * brand-new user is never silently marked "In Meeting" for a meeting already in
   * progress that they have taken no action on (human agency).
   */
  private meetingApplies(rec: SessionRecord, meeting: MeetingInfo): boolean {
    if (meeting.participantIds.length > 0) return true; // explicit invite
    if (rec.joinedMeetingIds.has(meeting.id)) return true; // explicit Join click
    return meeting.startTime >= rec.trackedAt; // started while/after they were here
  }

  untrack(sessionId: string): void {
    this.records.delete(sessionId);
  }

  /** Record accepted session activity. The next tick resolves automatic Away. */
  activity(sessionId: string, nowMs: number): void {
    const rec = this.records.get(sessionId);
    if (rec) rec.lastActivityAt = nowMs;
  }

  /** Apply an explicit status. "AVAILABLE" clears the manual override. */
  setManual(sessionId: string, state: "AVAILABLE" | "FOCUS" | "BREAK" | "AWAY"): void {
    const rec = this.records.get(sessionId);
    if (!rec) return;
    rec.manualStatus = state === "AVAILABLE" ? null : state;
  }

  /** Current resolved presence for a session (last computed), or null. */
  getPresence(sessionId: string): { state: PresenceState; source: PresenceSource } | null {
    const rec = this.records.get(sessionId);
    if (!rec) return null;
    return { state: rec.lastState, source: rec.lastSource };
  }

  private readCalendar(rec: SessionRecord, nowMs: number): CurrentCalendar {
    try {
      const result = readCurrentCalendar(this.calendar, rec.userId, nowMs);
      const { meeting, origin } = result;
      if (!meeting || !origin) return result;
      // Two sources can reuse an ID and destination. Give each source's
      // occurrence a stable opaque ID for Join, seat allocation and Leave.
      // Keep raw source identifiers inside the adapter.
      let key = this.originKeys.get(origin);
      if (!key) {
        key = randomBytes(32);
        this.originKeys.set(origin, key);
      }
      const id = createHmac("sha256", key).update(meeting.id).digest("base64url");
      return { ...result, meeting: { ...meeting, id } };
    } catch {
      return { meeting: null, freshness: this.calendar.readCurrentMeeting ? "unknown" : "unconnected" };
    }
  }

  /** Check the exact current private view before delivery, even if an ID was reused. */
  currentMeetingDisplay(sessionId: string): Readonly<MeetingUpdatedPayload> | undefined {
    return this.records.get(sessionId)?.display;
  }

  private offer(rec: SessionRecord, calendar: CurrentCalendar, notify: boolean) {
    const { meeting, origin } = calendar;
    const previous = rec.offer;
    const prior = previous ?? rec.withdrawn;
    if (previous && meeting && previous.id === meeting.id && previous.origin === origin &&
        previous.roomName === meeting.roomName && previous.roomFloorId === meeting.roomFloorId) {
      // Keep the exact offer object, including during a click-time recheck.
      const display = meetingDisplay(meeting, rec.display);
      if (display !== rec.display) {
        rec.display = display;
        if (notify) this.emit("meeting-updated", { sessionId: rec.sessionId, display });
      }
      return;
    }
    if (previous && rec.retiredOffers) {
      // Remember no old destinations or times. Never evict an ID and
      // accidentally make a queued click for it eligible again.
      if (rec.retiredOffers.size >= MAX_RETIRED_OFFERS || previous.id.length > MAX_RETIRED_ID_LENGTH) {
        rec.retiredOffers = null;
      } else {
        rec.retiredOffers.add(previous.id);
      }
    }
    if (!meeting) {
      if (!prior) return;
      const unconfirmed = prior.origin && calendar.emptyOrigins
        ? !calendar.emptyOrigins.includes(prior.origin) : calendar.freshness === "unknown";
      if (!previous && unconfirmed) return; // already withdrawn or never offered
      const { id: meetingId, origin } = prior;
      rec.offer = undefined;
      rec.display = undefined;
      rec.withdrawn = unconfirmed && rec.joinedMeetingIds.has(meetingId) ? { id: meetingId, origin } : undefined;
      if (notify) this.emit("meeting-ended", {
        sessionId: rec.sessionId, meetingId, ...(unconfirmed && { unconfirmed: true }),
      } satisfies MeetingEndedPayload & { sessionId: string });
      return;
    }
    rec.withdrawn = undefined;
    const { id, roomName, roomFloorId } = meeting;
    rec.offer = { id, origin, roomName, roomFloorId };
    rec.display = meetingDisplay(meeting);
    if (notify) this.emit("meeting-started", { sessionId: rec.sessionId, meeting });
  }

  /** WELCOME can offer a running all-hands without changing the newcomer's status. */
  welcomeMeeting(sessionId: string, nowMs: number): MeetingInfo | null {
    const rec = this.records.get(sessionId);
    if (!rec) return null;
    const calendar = this.readCalendar(rec, nowMs);
    rec.welcomed = true;
    this.offer(rec, calendar, false);
    return calendar.meeting;
  }

  /** Recheck the adapter at click time, including changes between presence
   * ticks. A refresh is never itself permission to use the new destination. */
  meetingForJoin(sessionId: string, request: JoinMeetingPayload, nowMs: number): MeetingInfo | null {
    const rec = this.records.get(sessionId);
    const seen = rec?.offer;
    if (!rec || !seen || seen.id !== request.meetingId) return null;
    const calendar = this.readCalendar(rec, nowMs);
    const current = calendar.meeting;
    if (!current || current.id !== seen.id) return null;
    this.offer(rec, calendar, true);
    if (rec.offer !== seen || !current.roomName) return null;
    const legacy = request.roomName === undefined && request.roomFloorId === undefined;
    if (legacy) return rec.retiredOffers && !rec.retiredOffers.has(seen.id) ? current : null;
    return request.roomName === seen.roomName && request.roomFloorId === seen.roomFloorId ? current : null;
  }

  /**
   * Resolve presence for every tracked session. Emits "change" on change and
   * meeting start/end transitions. The calendar call is wrapped in try/catch:
   * a failing integration must never break the office (plan Principle 4).
   */
  tick(nowMs: number): void {
    for (const rec of this.records.values()) {
      const calendar = this.readCalendar(rec, nowMs);
      const { meeting, freshness } = calendar;
      const applies = !!meeting && this.meetingApplies(rec, meeting);

      let inBreakEvent = false;
      try {
        inBreakEvent = this.events.isInActiveEvent(rec.sessionId, nowMs);
      } catch {
        inBreakEvent = false;
      }

      const result = resolvePresence({
        connected: true,
        manualStatus: rec.manualStatus,
        inMeeting: applies || calendar.personalBusy === true,
        calendarUnknown: freshness === "unknown",
        inBreakEvent,
        lastActivityAt: rec.lastActivityAt,
        now: nowMs,
        awayTimeoutMs: this.awayTimeoutMs,
      });

      // An interrupted all-hands should return as an invitation even for
      // newcomers whose presence is unaffected until they choose Join.
      this.offer(rec, applies || rec.welcomed ? calendar : { ...calendar, meeting: null }, true);

      if (result.state !== rec.lastState || result.source !== rec.lastSource) {
        rec.lastState = result.state;
        rec.lastSource = result.source;
        this.emit("change", {
          sessionId: rec.sessionId,
          state: result.state,
          source: result.source,
        } satisfies PresenceChange);
      }
    }
  }
}

function readAwayTimeout(): number {
  const raw = process.env.AWAY_TIMEOUT_MS;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AWAY_TIMEOUT_MS;
}
