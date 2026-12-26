// ---------------------------------------------------------------------------
// CompositeCalendarAdapter — overlays a real (Google) calendar on top of the
// in-memory mock. Kept deliberately DUMB:
//   * Google is queried FIRST for a connected user. If it yields a meeting, use
//     it. Otherwise fall back to the mock (admin-scheduled dev meetings still
//     work, AND real Google meetings overlay them).
//   * Upcoming meetings are the union (Google first, then mock), soonest first.
//
// This keeps the zero-config dev path intact (admin REST meetings) while letting
// real Google meetings drive presence for users who connected their calendar.
// Framework-free; depends only on the CalendarAdapter interface.
// ---------------------------------------------------------------------------

import type { MeetingInfo } from "@pixeloffice/shared";
import { readCurrentCalendar, readUpcomingCalendar, type CalendarAdapter, type CurrentCalendar, type UpcomingCalendar } from "./calendar-adapter";

function emptyOrigins(read: CurrentCalendar, origin: symbol): readonly symbol[] {
  return read.emptyOrigins ?? (read.freshness === "unknown" ? [] : [origin]);
}

export class CompositeCalendarAdapter implements CalendarAdapter {
  private readonly primaryOrigin = Symbol();
  private readonly secondaryOrigin = Symbol();

  constructor(
    private readonly primary: CalendarAdapter,
    private readonly secondary: CalendarAdapter,
  ) {}

  readCurrentMeeting(userId: string, nowMs: number): CurrentCalendar {
    const primary = readCurrentCalendar(this.primary, userId, nowMs);
    if (primary.meeting) return { ...primary, origin: primary.origin ?? this.primaryOrigin };
    const secondary = readCurrentCalendar(this.secondary, userId, nowMs);
    const freshness = primary.freshness === "unknown" || secondary.freshness === "unknown" ? "unknown"
      : primary.freshness === "fresh" || secondary.freshness === "fresh" ? "fresh" : "unconnected";
    // A source can confirm its own invitation (or its end) without certifying
    // that the person is free across all calendars.
    if (secondary.meeting) return { meeting: secondary.meeting, freshness, origin: secondary.origin ?? this.secondaryOrigin };
    return {
      meeting: null, freshness,
      emptyOrigins: [...emptyOrigins(primary, this.primaryOrigin), ...emptyOrigins(secondary, this.secondaryOrigin)],
    };
  }

  getCurrentMeeting(userId: string, nowMs: number): MeetingInfo | null {
    return this.readCurrentMeeting(userId, nowMs).meeting;
  }

  readUpcomingMeetings(userId: string, nowMs: number): UpcomingCalendar {
    const primary = readUpcomingCalendar(this.primary, userId, nowMs);
    const secondary = readUpcomingCalendar(this.secondary, userId, nowMs);
    const freshness = primary.freshness === "unknown" || secondary.freshness === "unknown" ? "unknown"
      : primary.freshness === "fresh" || secondary.freshness === "fresh" ? "fresh" : "unconnected";
    return { meetings: [...primary.meetings, ...secondary.meetings].sort((a, b) => a.startTime - b.startTime), freshness };
  }

  getUpcomingMeetings(userId: string, nowMs: number): MeetingInfo[] {
    return this.readUpcomingMeetings(userId, nowMs).meetings;
  }
}
