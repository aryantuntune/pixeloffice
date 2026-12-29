import {
  validParticipantId, type MeetingRecipients, type MeetingScheduleResult,
} from "@pixeloffice/shared";
import { onFloor } from "./floor-display";
import { isMeetingReceipt, UNCONFIRMED_MEETING } from "./scheduling-receipt";
import type { UiState } from "./ui/state";

export interface Invitee {
  userId?: string;
  name?: string;
  department?: string;
  isNpc?: boolean;
}

/** null is a pending floor, never an empty or office-wide list. */
export function floorInvitees({ selfId, players, floor }: Pick<UiState, "selfId" | "players" | "floor">) {
  const self = players.get(selfId);
  if (!self || !onFloor(floor, self)) return null;
  return [...players.values()].filter(p => onFloor(floor, p));
}

export type AudienceChoice = "people" | "self" | "everyone";
export type Invitation = { ok: true; recipients: MeetingRecipients } | { ok: false; error: string };

interface Person { id: string; label: string }
function person(row?: Invitee): Person | null {
  if (!row || row.isNpc || !validParticipantId(row.userId)) return null;
  return { id: row.userId, label: [row.name || "Colleague", row.department].filter(Boolean).join(" · ") };
}

/** Selection survives a directory refresh, even when the directory is temporarily
 * unavailable. A missing target stays visible until removed or available again. */
export class MeetingAudience {
  private readonly selected = new Map<string, Person>();
  private available: Map<string, Person> | null = null;
  private readonly organizer: Person | null;

  constructor(self?: Invitee) { this.organizer = person(self); }

  get organizerName() { return this.organizer?.label ?? "Organizer unavailable"; }
  get ready() { return this.available !== null; }
  get count() { return this.selected.size; }

  refresh(rows: readonly Invitee[] | null): boolean {
    const next = rows ? new Map<string, Person>() : null;
    if (next && rows) {
      for (const row of rows) {
        const p = person(row);
        if (!p || p.id === this.organizer?.id || next.has(p.id)) continue;
        next.set(p.id, p);
      }
      if (this.available?.size === next.size &&
        [...next].every(([id, p]) => this.available?.get(id)?.label === p.label)) return false;
      for (const id of this.selected.keys()) {
        const p = next.get(id);
        if (p) this.selected.set(id, p);
      }
    } else if (this.available === null) return false;
    this.available = next;
    return true;
  }

  rows() {
    const people = new Map(this.available);
    for (const [id, p] of this.selected) if (!people.has(id)) people.set(id, p);
    return [...people.values()].map(p => ({
      ...p, checked: this.selected.has(p.id), unavailable: !this.available?.has(p.id),
    }));
  }

  toggle(id: string, checked: boolean) {
    const p = this.available?.get(id);
    if (!checked) this.selected.delete(id);
    else if (p) this.selected.set(id, p);
  }

  invitation(choice: AudienceChoice): Invitation {
    if (!this.organizer) return { ok: false, error: "Wait for your office session to load." };
    if (choice === "everyone") return { ok: true, recipients: { recipientMode: "everyone", participantIds: [] } };
    const participantIds = [this.organizer.id];
    if (choice === "people") {
      if (!this.available) return { ok: false, error: "Wait for the participant list or refresh it." };
      if (!this.selected.size) return { ok: false, error: "Choose a colleague or select Just me." };
      for (const id of this.selected.keys()) {
        if (!this.available.has(id)) return { ok: false, error: "Remove unavailable people or wait for them to return." };
        participantIds.push(id);
      }
    } else if (choice !== "self") {
      return { ok: false, error: "Choose who to invite." };
    }
    return { ok: true, recipients: { recipientMode: "selected", participantIds } };
  }
}

export function meetingConfirmation(result: Partial<MeetingScheduleResult>) {
  if (!isMeetingReceipt(result)) return UNCONFIRMED_MEETING;
  const { calendar } = result;
  if (calendar?.status === "office-only") return "Scheduled in the office only. No Google event was requested.";
  if (calendar?.status === "created") {
    const { requestedAddresses, omitted } = calendar;
    return "Scheduled in the office and in Google Calendar. " +
      `Requested invitations to ${requestedAddresses} guest addresses. Omitted ${omitted} people. Delivery is unconfirmed.`;
  }
  return "Scheduled in the office. Check your calendar before retrying. The Google event is unconfirmed.";
}
