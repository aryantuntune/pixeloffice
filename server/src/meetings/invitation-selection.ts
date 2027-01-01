import { validParticipantId, type MeetingInfo } from "@pixeloffice/shared";
import type { MeetingRooms } from "../maps/meeting-rooms";

interface InvitationRead {
  userId: string;
  nowMs: number;
  rooms: Pick<MeetingRooms, "choose">;
  /** The scheduler's current result for this stable identity. */
  local: MeetingInfo | null;
  /** A current personal Busy result, never a stale or unconfirmed copy. */
  imported: MeetingInfo | null;
}

interface SelectedInvitation {
  /** Keep the source for the caller's opaque action ID and end-of-offer checks. */
  source: "local" | "imported";
  meeting: MeetingInfo;
  inviteeCount: number;
  /** OR with the session's local applicability, including its all-hands rule. */
  importedBusy: boolean;
}

function active(meeting: MeetingInfo | null, nowMs: number): meeting is MeetingInfo {
  return !!meeting && Number.isFinite(meeting.startTime) && Number.isFinite(meeting.endTime) &&
    meeting.startTime <= nowMs && nowMs < meeting.endTime;
}

/** An empty input to choose would allocate a new room. Require an exact
 * match and always qualify a unique legacy name before advertising it. */
function liveFloor(rooms: InvitationRead["rooms"], meeting: MeetingInfo): string | undefined {
  const { roomName, roomFloorId } = meeting;
  if (!roomName) return;
  const room = rooms.choose(roomName, roomFloorId, meeting.participantIds.length);
  if (room?.roomName === roomName && (roomFloorId === undefined || roomFloorId === room.roomFloorId)) {
    return room.roomFloorId;
  }
}

/** Re-run on each read, including at Join. The caller retains each source's
 * freshness and verifies the advertised ID and destination before seating. */
export function selectInvitation(read: InvitationRead): SelectedInvitation | null {
  const { userId, nowMs, local, imported, rooms } = read;
  if (!validParticipantId(userId)) return null;

  const invited = active(local, nowMs) && local.audience?.kind !== "personal-calendar" &&
    (!local.participantIds.length || local.participantIds.includes(userId));
  const importedBusy = active(imported, nowMs) && imported.participantIds.includes(userId);
  const meeting = invited ? local : importedBusy ? imported : null;
  if (!meeting) return null;

  const roomFloorId = invited ? liveFloor(rooms, meeting) : undefined;
  const { id, title, startTime, endTime, meetLink } = meeting;
  const inviteeCount = invited ? meeting.participantIds.length : 1;
  const audience = invited ? meeting.audience : meeting.audience?.kind === "personal-calendar" ? meeting.audience : undefined;
  return {
    source: invited ? "local" : "imported",
    importedBusy,
    inviteeCount,
    // Copy only this source's permitted fields. Keep everyone's empty-list
    // semantics without forwarding the rest of a selected audience.
    meeting: {
      id, title, startTime, endTime,
      participantIds: inviteeCount ? [userId] : [],
      ...(audience && { audience: { ...audience } }),
      ...(roomFloorId ? { roomName: meeting.roomName, roomFloorId } : { roomName: "" }),
      ...(meetLink && { meetLink }),
    },
  };
}
