// ---------------------------------------------------------------------------
// Calendar integration boundary (Adapter Pattern, plan Layer 3).
//
// The presence service depends ONLY on this interface. A real
// GoogleCalendarAdapter (V1) / Microsoft365Adapter (V2) implements the same
// two methods. Integrations are optional: the service wraps every call in
// try/catch so a failing calendar never breaks the office (plan Principle 4).
// ---------------------------------------------------------------------------

import type { MeetingInfo, OfficeMeetingAudience } from "@pixeloffice/shared";

/** Unknown is not an assertion that a connected calendar is free. */
export type CalendarFreshness = "unconnected" | "fresh" | "unknown";
export interface CurrentCalendar {
  readonly meeting: MeetingInfo | null;
  readonly freshness: CalendarFreshness;
  /** A separate, fresh personal event can drive Busy while a local
   * all-hands invitation is waiting for a newcomer to join it. */
  readonly personalBusy?: boolean;
  /** Server-only composite evidence. An invitation belongs to one source.
   * An empty read can clear that invitation only if its own source answered. */
  readonly origin?: symbol;
  readonly emptyOrigins?: readonly symbol[];
}
export interface UpcomingCalendar {
  readonly meetings: MeetingInfo[];
  readonly freshness: CalendarFreshness;
}

/** Private confirmation for an already authorized local event. A copy ID
 * belongs only to the queried calendar and is never a room credential. */
export interface LinkedOccurrence {
  readonly meetLink?: string;
  readonly personalId?: string;
}

export interface CalendarAdapter {
  linkedOccurrence?(local: MeetingInfo, userId: string, nowMs: number): LinkedOccurrence | undefined;
  /** Optional complete-snapshot status for providers that poll asynchronously.
   * Legacy/local adapters remain authoritative for their own known meetings. */
  readCurrentMeeting?(userId: string, nowMs: number): CurrentCalendar;
  readUpcomingMeetings?(userId: string, nowMs: number): UpcomingCalendar;
  /**
   * The user's currently-active meeting, or null. `nowMs` supplied by caller.
   *
   * IDENTITY: `userId` MUST be a STABLE user identity — `identity.userId` in the
   * office (the IdP subject / dev slug), NOT a Colyseus sessionId (which changes
   * on every reconnect). A real GoogleCalendarAdapter keys events by the
   * authenticated user's account/email, so the seam must carry a stable id.
   */
  getCurrentMeeting(userId: string, nowMs: number): MeetingInfo | null;
  /**
   * Upcoming (not yet started) meetings for the user, soonest first.
   * `userId` is the same stable identity as `getCurrentMeeting`.
   */
  getUpcomingMeetings(userId: string, nowMs: number): MeetingInfo[];
}

export function readCurrentCalendar(adapter: CalendarAdapter, userId: string, nowMs: number): CurrentCalendar {
  try {
    return adapter.readCurrentMeeting?.(userId, nowMs) ??
      { meeting: adapter.getCurrentMeeting(userId, nowMs), freshness: "unconnected" };
  } catch {
    // Keep legacy presence fallback, but a failed read cannot certify absence.
    return { meeting: null, freshness: adapter.readCurrentMeeting ? "unknown" : "unconnected", emptyOrigins: [] };
  }
}

export function readUpcomingCalendar(adapter: CalendarAdapter, userId: string, nowMs: number): UpcomingCalendar {
  try {
    return adapter.readUpcomingMeetings?.(userId, nowMs) ??
      { meetings: adapter.getUpcomingMeetings(userId, nowMs), freshness: "unconnected" };
  } catch {
    return { meetings: [], freshness: adapter.readUpcomingMeetings ? "unknown" : "unconnected" };
  }
}

export interface CreateMeetingInput {
  title: string;
  /**
   * Absolute meeting start time (epoch ms). Preferred for real scheduling.
   * `startsInMinutes` remains for backward-compatible local/dev callers.
   */
  startTime?: number;
  startsInMinutes?: number;
  durationMinutes: number;
  /** Optional office meeting room override for admin-scheduled mock meetings. */
  roomName?: string;
  roomFloorId?: string;
  /**
   * Stable user identities (identity.userId) invited. Empty/omitted = everyone
   * in the office.
   */
  participantIds?: string[];
  /** Constructed by the office scheduler from the validated selection. */
  audience?: OfficeMeetingAudience;
}
