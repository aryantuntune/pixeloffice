import type { MeetingInfo } from "@pixeloffice/shared";
import type { MeetingRooms } from "../../maps/meeting-rooms";
import { selectInvitation } from "../../meetings/invitation-selection";
import {
  readCurrentCalendar, readUpcomingCalendar, type CalendarAdapter,
  type CalendarFreshness, type CurrentCalendar, type UpcomingCalendar,
} from "./calendar-adapter";

function availability(office: CalendarFreshness, personal: CalendarFreshness): CalendarFreshness {
  if (office === "unknown" || personal === "unknown") return "unknown";
  return office === "fresh" || personal === "fresh" ? "fresh" : "unconnected";
}

function emptyOrigins(read: CurrentCalendar, origin: symbol): readonly symbol[] {
  return read.emptyOrigins ?? (read.freshness === "unknown" ? [] : [origin]);
}

/** Only the scheduler may supply an office destination. A personal event
 * can still explain Busy while a different office invitation is displayed. */
export class CompositeCalendarAdapter implements CalendarAdapter {
  private readonly personalOrigin = Symbol();
  private readonly officeOrigin = Symbol();

  constructor(
    private readonly personal: CalendarAdapter | null,
    private readonly office: CalendarAdapter,
    private readonly rooms: Pick<MeetingRooms, "choose">,
  ) {}

  readCurrentMeeting(userId: string, nowMs: number): CurrentCalendar {
    const office = readCurrentCalendar(this.office, userId, nowMs);
    const personal: CurrentCalendar = this.personal
      ? readCurrentCalendar(this.personal, userId, nowMs)
      : { meeting: null, freshness: "unconnected" };
    const freshness = availability(office.freshness, personal.freshness);
    // Legacy adapters can supply a positive result without a complete-snapshot
    // status. Only providers exposing that status require a fresh snapshot.
    const usable = !this.personal?.readCurrentMeeting || personal.freshness === "fresh";
    const selected = selectInvitation({
      rooms: this.rooms, userId, nowMs, local: office.meeting,
      imported: usable ? personal.meeting : null,
    });
    if (selected) {
      if (selected.source === "local" && office.meeting) {
        const linked = this.personal?.linkedOccurrence?.(office.meeting, userId, nowMs);
        if (linked?.meetLink) selected.meeting.meetLink = linked.meetLink;
      }
      const origin = selected.source === "local" ? office.origin ?? this.officeOrigin
        : personal.origin ?? this.personalOrigin;
      return {
        meeting: selected.meeting, freshness,
        ...((this.personal || office.origin) && { origin }),
        ...(selected.importedBusy && { personalBusy: true }),
      };
    }
    // A local end stays confirmed during an outage of the personal calendar.
    return {
      meeting: null, freshness,
      emptyOrigins: [...emptyOrigins(office, this.officeOrigin), ...emptyOrigins(personal, this.personalOrigin)],
    };
  }

  getCurrentMeeting(userId: string, nowMs: number): MeetingInfo | null {
    return this.readCurrentMeeting(userId, nowMs).meeting;
  }

  readUpcomingMeetings(userId: string, nowMs: number): UpcomingCalendar {
    const office = readUpcomingCalendar(this.office, userId, nowMs);
    const personal: UpcomingCalendar = this.personal
      ? readUpcomingCalendar(this.personal, userId, nowMs)
      : { meetings: [], freshness: "unconnected" };
    const meetings: MeetingInfo[] = [];
    const linkedIds = new Set<string>();
    for (const local of office.meetings) {
      if (local.startTime <= nowMs) continue;
      const selected = selectInvitation({ rooms: this.rooms, userId, nowMs: local.startTime, local, imported: null });
      if (!selected) continue;
      const linked = this.personal?.linkedOccurrence?.(local, userId, nowMs);
      if (linked?.meetLink) selected.meeting.meetLink = linked.meetLink;
      if (linked?.personalId) linkedIds.add(linked.personalId);
      meetings.push(selected.meeting);
    }
    if (!this.personal?.readUpcomingMeetings || personal.freshness === "fresh") {
      for (const imported of personal.meetings) {
        if (imported.startTime <= nowMs || linkedIds.has(imported.id)) continue;
        const selected = selectInvitation({ rooms: this.rooms, userId, nowMs: imported.startTime, local: null, imported });
        if (selected) meetings.push(selected.meeting);
      }
    }
    return { meetings: meetings.sort((a, b) => a.startTime - b.startTime),
      freshness: availability(office.freshness, personal.freshness) };
  }

  getUpcomingMeetings(userId: string, nowMs: number): MeetingInfo[] {
    return this.readUpcomingMeetings(userId, nowMs).meetings;
  }
}
