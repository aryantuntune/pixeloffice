import type { MeetingInfo } from "./types";

/** New schedulers explicitly choose recipients. Older callers omit the mode
 * and use the original absent/empty list convention for the whole office. */
export type MeetingRecipientMode = "selected" | "everyone";

export interface MeetingRecipients {
  recipientMode?: MeetingRecipientMode;
  participantIds: string[];
}

export interface MeetingScheduleResult {
  meeting: MeetingInfo;
  source: "mock" | "google";
  /** The provider accepting a creation request cannot prove email delivery. */
  calendar?: { status: "office-only" | "unconfirmed" } |
    { status: "created"; requestedAddresses: number; omitted: number };
}

export function validParticipantId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
}
