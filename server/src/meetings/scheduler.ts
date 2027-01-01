import {
  validParticipantId, type MeetingInfo, type MeetingRecipients, type MeetingScheduleResult,
  type OfficeMeetingAudience, type PlayerSnapshot,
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
  expire(now: number): void;
}

interface ExternalCalendar {
  createMeeting(input: GoogleCreateMeetingInput): Promise<Pick<MeetingInfo, "meetLink">>;
}

interface SchedulingServices {
  rooms: MeetingRooms;
  users: Pick<UserRepository, "invitationAddresses">;
  online(): readonly Pick<PlayerSnapshot, "isNpc" | "userId">[] | null;
  office: OfficeCalendar;
  now?: () => number;
  calendar(): ExternalCalendar | null;
  resourceEmails(): string | undefined;
  reportFallback(): void;
}

export class MeetingRequestError extends Error {}

/** Never filter invalid input into an everyone invitation. Opaque identifiers
 * retain exact spelling. Keep legacy named meetings' organizer policy intact. */
export function recipients(ids: unknown, mode: unknown, organizer?: string): MeetingRecipients & {
  audience?: OfficeMeetingAudience;
} {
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
  let audience: OfficeMeetingAudience | undefined;
  if (mode === "selected") {
    if (!unique.size) throw new MeetingRequestError("Select at least one participant.");
    if (organizer !== undefined) {
      if (!validParticipantId(organizer)) throw new MeetingRequestError("Invalid organizer.");
      unique.add(organizer);
    }
    audience = { kind: "office-selected", count: unique.size };
  } else if (mode === "everyone") {
    audience = { kind: "office-everyone" };
  }
  return { participantIds: [...unique], recipientMode: mode, audience };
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
    const { participantIds, recipientMode, audience } = recipients(body.participantIds, body.recipientMode, organizer?.sub);
    const { startTime, endTime, durationMinutes } = meetingTime(body, now);
    const { rooms, office } = this.services;
    const room = rooms.choose(body.roomName, body.roomFloorId, participantIds.length);
    if (!room) throw new MeetingRequestError("Select an available meeting room and floor.");

    // Reserve the one office invitation before any external wait. A late
    // reply can supply a link, never a new identity, audience or destination.
    const local = office.createMeeting({ title, startTime, durationMinutes, participantIds, audience, ...room }, now);
    let result: MeetingScheduleResult["calendar"] = { status: "office-only" };
    let external: Pick<MeetingInfo, "meetLink"> | undefined;
    const provider = this.services.calendar();
    if (organizer && provider) {
      // Only an explicitly chosen, uniquely named room may use a name-only resource mapping.
      const roomEmail = body.roomName && rooms.choose(room.roomName, undefined, 0)
        ? resourceEmail(this.services.resourceEmails(), room.roomName) : undefined;
      // Explicit selection (including an offline person) is independent of
      // the directory. A whole-office invitation must not turn a failed
      // snapshot into an incomplete external audience.
      const people = participantIds.length ? participantIds :
        this.services.online()?.filter(p => !p.isNpc).map(p => p.userId);
      if (people === undefined) {
        // No external write was attempted; the existing local event still
        // uses the user's explicit audience.
        this.services.reportFallback();
      } else {
        try {
          // Freeze who was selected now. Resolve where to invite them only once
          // the provider is ready to send, including for the everyone shortcut.
          const targets = [...new Set(people)].filter(id => id !== organizer.sub);
          let requestedAddresses = 0;
          external = await provider.createMeeting({
            organizerUserId: organizer.sub, title, startTime, endTime, ...room, roomEmail, officeMeeting: local,
            resolveAttendeeEmails: async () => {
              const addresses = await this.attendees(targets, organizer.sub, roomEmail);
              requestedAddresses = addresses.length;
              return addresses;
            },
          });
          result = { status: "created", requestedAddresses, omitted: targets.length - requestedAddresses };
        } catch {
          // A lost response does not tell us whether the provider created the event.
          // Never retry the external write or claim an email invitation was sent.
          result = { status: "unconfirmed" };
          this.services.reportFallback();
        }
      }
      office.expire(this.services.now?.() ?? now);
    }

    return {
      meeting: external?.meetLink ? { ...local, meetLink: external.meetLink } : local,
      source: external ? "google" : "mock",
      ...(recipientMode && { calendar: result }),
    };
  }

  private async attendees(targets: string[], organizerId: string, roomEmail?: string): Promise<string[]> {
    if (!targets.length) return [];
    const current = await this.services.users.invitationAddresses([organizerId, ...targets]);
    const own = invitationEmail(current.get(organizerId))?.toLowerCase();
    if (!own) return [];
    const addresses = new Set<string>();
    for (const id of targets) {
      const email = invitationEmail(current.get(id))?.toLowerCase();
      if (email && email !== own && email !== roomEmail) addresses.add(email);
    }
    return [...addresses];
  }
}
