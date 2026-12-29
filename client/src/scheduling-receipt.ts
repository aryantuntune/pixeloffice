import {
  EVENT_AREA, SOCIAL_EVENT_TYPES, validParticipantId,
  type MeetingScheduleResult, type SocialEvent, type SocialEventType,
} from "@pixeloffice/shared";

export const UNCONFIRMED_MEETING = "Meeting unconfirmed. It may already exist. Check the office and your calendar before scheduling again to avoid a duplicate.";
export const UNCONFIRMED_EVENT = "No confirmation for this event. It may already exist. Check the office before creating another to avoid a duplicate.";
export const DEFAULT_EVENT_MINUTES = 15;
export const DEFAULT_MEETING_MINUTES = 30;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

type Resource = Pick<SocialEvent, "id" | "title" | "startTime" | "endTime" | "participantIds">;

function resource(data: unknown, draft: object, defaultMinutes: number): data is Resource & Record<string, unknown> {
  if (!isRecord(data) || !validParticipantId(data.id) || typeof data.title !== "string" || !data.title.trim()) return false;
  const { startTime, endTime, participantIds } = data;
  if (!nonnegativeInteger(startTime) || !nonnegativeInteger(endTime) ||
      endTime <= startTime || !Number.isFinite(new Date(endTime).getTime())) return false;
  if ("durationMinutes" in draft && typeof draft.durationMinutes === "number") {
    // Clearing either optional field submits Number("") = 0. The server
    // applies that form's default, which must still match the exact interval.
    const minutes = draft.durationMinutes === 0 ? defaultMinutes : draft.durationMinutes;
    if (endTime - startTime !== Math.round(minutes * 60_000)) return false;
  }
  return Array.isArray(participantIds) && Array.from(participantIds).every(validParticipantId) &&
    new Set(participantIds).size === participantIds.length;
}

function matchesTitle(title: string, draft: object) {
  return !("title" in draft) || typeof draft.title === "string" && draft.title.trim() === title;
}

/** A new event has no participants. A stale offer or an unrelated resource
 * cannot confirm this form's action. */
export function isEventReceipt(data: Record<string, unknown>, draft: object): boolean {
  const { event } = data;
  if ("meeting" in data || "error" in data || ("ok" in data && data.ok !== true) ||
      !resource(event, draft, DEFAULT_EVENT_MINUTES) || event.participantIds.length || !matchesTitle(event.title, draft)) return false;
  const type = event.type as SocialEventType;
  return SOCIAL_EVENT_TYPES.includes(type) && event.areaName === EVENT_AREA[type] &&
    (!("type" in draft) || type === draft.type);
}

function matchesAudience(ids: string[], draft: object) {
  if ("recipientMode" in draft) {
    if (draft.recipientMode === "everyone") return ids.length === 0;
    if (draft.recipientMode !== "selected" || !ids.length) return false;
  }
  if (!("participantIds" in draft)) return true;
  if (!Array.isArray(draft.participantIds)) return false;
  const selected = new Set(draft.participantIds);
  return selected.size === ids.length && ids.every(id => selected.has(id));
}

function validMeetLink(value: unknown) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}

export function isMeetingReceipt(data: unknown, draft: object = {}): data is MeetingScheduleResult {
  if (!isRecord(data) || "event" in data || "error" in data || ("ok" in data && data.ok !== true)) return false;
  const { meeting, source, calendar } = data;
  if (!resource(meeting, draft, DEFAULT_MEETING_MINUTES) || (source !== "mock" && source !== "google")) return false;
  // The Google adapter can redact titles in its response.
  if (!(source === "google" && meeting.title === "Busy") && !matchesTitle(meeting.title, draft)) return false;
  const { roomName, roomFloorId, participantIds } = meeting;
  if (typeof roomName !== "string" || (roomName && !roomName.trim()) ||
      ("roomFloorId" in meeting && (!roomName || !validParticipantId(roomFloorId))) ||
      ("meetLink" in meeting && !validMeetLink(meeting.meetLink))) return false;
  if ("startTime" in draft && meeting.startTime !== (typeof draft.startTime === "string"
    ? Date.parse(draft.startTime) : draft.startTime)) return false;
  if ("roomName" in draft && draft.roomName !== undefined && roomName !== draft.roomName) return false;
  if ("roomFloorId" in draft && draft.roomFloorId !== undefined && roomFloorId !== draft.roomFloorId) return false;
  if (!matchesAudience(participantIds, draft)) return false;

  // Legacy replies prove local scheduling but give no invitation accounting.
  if (!("calendar" in data)) return true;
  if (!isRecord(calendar)) return false;
  if (source === "mock") return (calendar.status === "office-only" || calendar.status === "unconfirmed") &&
    !("requestedAddresses" in calendar || "omitted" in calendar);
  const { requestedAddresses, omitted } = calendar;
  if (calendar.status !== "created" || !nonnegativeInteger(requestedAddresses) || !nonnegativeInteger(omitted)) return false;
  const guests = requestedAddresses + omitted;
  // "Everyone" has an open audience. A named invitation includes the organizer.
  return Number.isSafeInteger(guests) && (!participantIds.length || guests === participantIds.length - 1);
}
