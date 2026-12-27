import { isAttendanceTime, type AttendanceSnapshot } from "@pixeloffice/shared";

type RecordedTimes = Pick<AttendanceSnapshot, "status" | "lastCheckInMs" | "lastCheckOutMs">;

/** A receipt and a later provider read can describe different swipes. Use
 * only this snapshot's instants. Their difference can include breaks. */
export function attendanceTimes(snapshot: RecordedTimes | undefined, now: number) {
  const checkIn = isAttendanceTime(snapshot?.lastCheckInMs) ? snapshot.lastCheckInMs : undefined;
  const checkOut = isAttendanceTime(snapshot?.lastCheckOutMs) ? snapshot.lastCheckOutMs : undefined;
  const ticking = snapshot?.status === "CHECKED_IN" && checkIn !== undefined;
  const end = ticking ? now : snapshot?.status === "CHECKED_OUT" ? checkOut : undefined;
  // Keep each valid clock even when they cannot support a duration. A device
  // clock behind the recorded check-in can catch up on an ordinary tick.
  const spanMs = checkIn !== undefined && end !== undefined && isAttendanceTime(now) &&
    checkIn <= end && end <= now ? end - checkIn : undefined;
  return { checkIn, checkOut, ticking, spanMs };
}
