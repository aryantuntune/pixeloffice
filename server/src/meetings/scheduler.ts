import {
  validParticipantId, type MeetingInfo, type MeetingRecipients, type MeetingScheduleResult,
  type PlayerSnapshot,
} from "@pixeloffice/shared";
import type { CreateMeetingInput } from "../integrations/calendar/calendar-adapter";
import type { GoogleCreateMeetingInput } from "../integrations/calendar/google-calendar.adapter";
import type { MeetingRooms } from "../maps/meeting-rooms";
import { invitationEmail, type UserRepository } from "../repositories/user.repository";

interface Organizer { sub: string }

export interface MeetingScheduler {
  schedule(body: Record<string, unknown>, organizer: Organizer | null, now: number): Promise<MeetingScheduleResult>;
}

interface OfficeCalendar {
  createMeeting(input: CreateMeetingInput, now: number): MeetingInfo;
}

interface ExternalCalendar {
  createMeeting(input: GoogleCreateMeetingInput): Promise<MeetingInfo>;
}

interface SchedulingServices {
  rooms: MeetingRooms;
  users: Pick<UserRepository, "findById">;
  online(): readonly Pick<PlayerSnapshot, "isNpc" | "userId">[];
  office: OfficeCalendar;
  calendar(): ExternalCalendar | null;
  resourceEmails(): string | undefined;
  reportFallback(): void;
}

export class MeetingRequestError extends Error {}

/** Never filter invalid input into an everyone invitation. Opaque identifiers
 * retain exact spelling. Keep legacy named meetings' organizer policy intact. */
export function recipients(ids: unknown, mode: unknown, organizer?: string): MeetingRecipients {
  if (mode !== undefined && mode !== "selected" && mode !== "everyone") {
    throw new MeetingRequestError("Choose specific people or the whole office.");
  }
  if (ids !== undefined && !Array.isArray(ids)) throw new MeetingRequestError("Invalid participant list.");
  const unique = new Set<string>();
  for (const id of ids ?? []) {
    if (!validParticipantId(id)) throw new MeetingRequestError("Check every selected participant.");
    unique.add(id);
  }
  if (mode === "everyone" && unique.size) throw new MeetingRequestError("Check who should receive this meeting.");
  if (mode === "selected") {
    if (!unique.size) throw new MeetingRequestError("Select at least one participant.");
    if (organizer !== undefined) {
      if (!validParticipantId(organizer)) throw new MeetingRequestError("Invalid organizer.");
      unique.add(organizer);
    }
  }
  return { participantIds: [...unique], recipientMode: mode };
}

function meetingTime(body: Record<string, unknown>, now: number) {
  const { startTime: raw, durationMinutes: duration, startsInMinutes: offset } = body;
  const delay = typeof offset === "number" || typeof offset === "string" ? Number(offset) : 0;
  const minutes = typeof duration === "number" || typeof duration === "string" ? Number(duration) : NaN;
  const durationMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : 30;
  const startTime = typeof raw === "number" ? Math.round(raw) : typeof raw === "string" ? Date.parse(raw) :
    now + Math.round((Number.isFinite(delay) && delay >= 0 ? delay : 0) * 60_000);
  if (!Number.isSafeInteger(startTime) || startTime < now) {
    throw new MeetingRequestError("startTime must be a valid future date/time");
  }
  const endTime = startTime + Math.round(durationMinutes * 60_000);
  if (!(endTime > startTime) || !Number.isFinite(new Date(endTime).getTime())) {
    throw new MeetingRequestError("Check the meeting duration.");
  }
  return { startTime, endTime, durationMinutes };
}

function resourceEmail(mapping: string | undefined, room: string) {
  for (const entry of mapping?.split(",") ?? []) {
    const [name, email] = entry.split("=");
    if (name.trim() === room && email?.trim()) return email.trim().toLowerCase();
  }
  return undefined;
}

export class OfficeMeetingScheduler implements MeetingScheduler {
  constructor(private readonly services: SchedulingServices) {}

  async schedule(body: Record<string, unknown>, organizer: Organizer | null, now: number): Promise<MeetingScheduleResult> {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) throw new MeetingRequestError("title is required");
    const { participantIds, recipientMode } = recipients(body.participantIds, body.recipientMode, organizer?.sub);
    const { startTime, endTime, durationMinutes } = meetingTime(body, now);
    const { rooms, office } = this.services;
    const room = rooms.choose(body.roomName, body.roomFloorId, participantIds.length);
    if (!room) throw new MeetingRequestError("Select an available meeting room and floor.");

    let result: MeetingScheduleResult["calendar"] = { status: "office-only" };
    let external: MeetingInfo | undefined;
    const provider = this.services.calendar();
    if (organizer && provider) {
      // Only an explicitly chosen, uniquely named room may use a name-only resource mapping.
      const roomEmail = body.roomName && rooms.choose(room.roomName, undefined, 0)
        ? resourceEmail(this.services.resourceEmails(), room.roomName) : undefined;
      try {
        const { addresses, omitted } = await this.attendees(participantIds, organizer, roomEmail);
        external = await provider.createMeeting({
          organizerUserId: organizer.sub, title, startTime, endTime, ...room, attendeeEmails: addresses, roomEmail,
        });
        result = { status: "created", requestedAddresses: addresses.length, omitted };
      } catch {
        // A lost response does not tell us whether the provider created the event.
        // Never retry the external write or claim an email invitation was sent.
        result = { status: "unconfirmed" };
        this.services.reportFallback();
      }
    }

    // Everyone in the intended audience gets the in-office Join prompt even
    // without calendar access. Moving to a room still takes an explicit click.
    const local = office.createMeeting({ title, startTime, durationMinutes, participantIds, ...room }, now);
    if (external?.meetLink) local.meetLink = external.meetLink;
    return {
      meeting: external ? { ...external, participantIds } : local,
      source: external ? "google" : "mock",
      ...(recipientMode && { calendar: result }),
    };
  }

  private async attendees(ids: string[], organizer: Organizer, roomEmail?: string) {
    const people = ids.length ? ids : this.services.online().filter(p => !p.isNpc).map(p => p.userId);
    const targets = [...new Set(people)].filter(id => id !== organizer.sub);
    const addresses = new Set<string>();
    // The session's address may have changed since this token was issued.
    // Never guess which mailbox to exclude from external fan-out.
    const own = invitationEmail((await this.services.users.findById(organizer.sub))?.email)?.toLowerCase();
    if (!own) return { addresses: [], omitted: targets.length };
    // Bound simultaneous lookups for large groups. Completion order must not
    // change the invitation order or turn a missing address into a wider group.
    for (let i = 0; i < targets.length; i += 8) {
      const batch = await Promise.all(targets.slice(i, i + 8).map(async id => {
        try {
          const user = await this.services.users.findById(id);
          return invitationEmail(user?.email)?.toLowerCase();
        } catch { return undefined; }
      }));
      for (const email of batch) {
        if (email && email !== own && email !== roomEmail) addresses.add(email);
      }
    }
    return { addresses: [...addresses], omitted: targets.length - addresses.size };
  }
}
