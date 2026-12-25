/** A recorded attendance instant must be representable by the office clock. */
export function isAttendanceTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0 && Number.isFinite(new Date(value).getTime());
}
