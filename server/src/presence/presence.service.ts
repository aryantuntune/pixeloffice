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

import { EventEmitter } from "node:events";
import {
  PresenceState,
  type JoinMeetingPayload,
  type MeetingInfo,
  type MeetingEndedPayload,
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
  /** Only the identity needed to reconcile a held seat. Never joinable. */
  withdrawn?: MeetingIdentity;
  /** ID-only clicks are ambiguous after withdrawal, replacement or revision.
   * Null disables compatibility for this connection when the set fills up. */
  retiredOffers: Set<string> | null;
  /** Meeting ids the user EXPLICITLY clicked Join on (human agency). */
  joinedMeetingIds: Map<string, symbol | undefined>;
}

const DEFAULT_AWAY_TIMEOUT_MS = 90_000;
const MAX_RETIRED_OFFERS = 32;
const MAX_RETIRED_ID_LENGTH = 512;

export interface PresenceChange {
  sessionId: string;
  state: PresenceState;
  source: PresenceSource;
}

/**
 * Emits:
 *   "change"          ({ sessionId, state, source })  — only on actual change
 *   "meeting-started" ({ sessionId, meeting })        — new or revised invitation
 *   "meeting-ended"   ({ sessionId, meetingId })      — calendar meeting ends
 */
export class PresenceService extends EventEmitter {
  private readonly records = new Map<string, SessionRecord>();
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
      joinedMeetingIds: new Map(),
    });
  }

  /**
   * Record that a user EXPLICITLY clicked Join on a meeting (human agency). An
   * "everyone" (empty-participants) meeting that began BEFORE the user joined the
   * office does not auto-apply to them until they take this action — see
   * `meetingApplies`.
   */
  markMeetingJoined(sessionId: string, meetingId: string): void {
    const rec = this.records.get(sessionId);
    rec?.joinedMeetingIds.set(meetingId, rec.offer?.origin);
  }

  private joined(rec: SessionRecord, id: string, origin?: symbol): boolean {
    return rec.joinedMeetingIds.has(id) && rec.joinedMeetingIds.get(id) === origin;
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
  private meetingApplies(rec: SessionRecord, meeting: MeetingInfo, origin?: symbol): boolean {
    if (meeting.participantIds.length > 0) return true; // explicit invite
    if (this.joined(rec, meeting.id, origin)) return true; // explicit Join click
    return meeting.startTime >= rec.trackedAt; // started while/after they were here
  }

  untrack(sessionId: string): void {
    this.records.delete(sessionId);
  }

  /** Record activity (any C2S message clears auto-AWAY). */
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
      return readCurrentCalendar(this.calendar, rec.userId, nowMs);
    } catch {
      return { meeting: null, freshness: this.calendar.readCurrentMeeting ? "unknown" : "unconnected" };
    }
  }

  private offer(rec: SessionRecord, calendar: CurrentCalendar, notify: boolean) {
    const { meeting, origin } = calendar;
    const previous = rec.offer;
    const prior = previous ?? rec.withdrawn;
    if (previous && meeting && previous.id === meeting.id && previous.origin === origin &&
        previous.roomName === meeting.roomName && previous.roomFloorId === meeting.roomFloorId) return;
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
      rec.withdrawn = unconfirmed && this.joined(rec, meetingId, origin) ? { id: meetingId, origin } : undefined;
      if (notify) this.emit("meeting-ended", {
        sessionId: rec.sessionId, meetingId, ...(unconfirmed && { unconfirmed: true }),
      } satisfies MeetingEndedPayload & { sessionId: string });
      return;
    }
    rec.withdrawn = undefined;
    const { id, roomName, roomFloorId } = meeting;
    rec.offer = { id, origin, roomName, roomFloorId };
    // The wire identifies seats by ID only. A different provider reusing the
    // same ID is a replacement, never recovery of the previously joined seat.
    if (notify && prior?.id === id && prior.origin !== origin) {
      this.emit("meeting-ended", { sessionId: rec.sessionId, meetingId: id });
    }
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
      const applies = !!meeting && this.meetingApplies(rec, meeting, calendar.origin);

      let inBreakEvent = false;
      try {
        inBreakEvent = this.events.isInActiveEvent(rec.sessionId, nowMs);
      } catch {
        inBreakEvent = false;
      }

      const result = resolvePresence({
        connected: true,
        manualStatus: rec.manualStatus,
        inMeeting: applies,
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
