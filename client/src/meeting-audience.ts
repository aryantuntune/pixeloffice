import {
  validParticipantId, type FloorSummary, type MeetingRecipients, type MeetingScheduleResult,
} from "@pixeloffice/shared";
import { areaNameFor, onFloor } from "./floor-display";
import { isMeetingReceipt, UNCONFIRMED_MEETING } from "./scheduling-receipt";
import type { UiState } from "./ui/state";

export interface Invitee {
  userId?: string;
  name?: string;
  department?: string;
  isNpc?: boolean;
  floorId?: string;
  floor?: string;
  area?: string | null;
}

/** null is a pending floor, never an empty or office-wide list. */
export function floorInvitees({ selfId, players, floor }: Pick<UiState, "selfId" | "players" | "floor">) {
  const self = players.get(selfId);
  if (!self || !onFloor(floor, self)) return null;
  return [...players.values()].filter(p => onFloor(floor, p)).map(p => ({
    userId: p.userId, name: p.name, department: p.department, isNpc: p.isNpc,
    // Avoid an area lookup on each movement for colleagues with unique names.
    get area() { return areaNameFor(floor, p); },
  }));
}

export type AudienceChoice = "people" | "self" | "everyone";
export type Invitation = { ok: true; recipients: MeetingRecipients } | { ok: false; error: string };

interface Person {
  id: string;
  label: string;
  context?: string;
  kind?: "Floor" | "Area" | "Floor and area";
  ambiguous?: boolean;
}

// Fold invisible differences only for comparison. Preserve the displayed spelling.
function key(value: string) {
  return value.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/\s+/gu, " ").trim().toLowerCase();
}

function text(value?: string | null) {
  return typeof value === "string" && key(value) ? value.trim() : "";
}

function person(row?: Invitee): Person | null {
  if (!row || row.isNpc || !validParticipantId(row.userId)) return null;
  return { id: row.userId, label: [text(row.name) || "Colleague", text(row.department)].filter(Boolean).join(" · ") };
}

interface Account { option: Person; sessions: Invitee[] }

/** All sessions must agree. The directory can substitute an internal floor ID
 * for the display name, so only use a name confirmed by the current building. */
function distinguish(group: Account[], floors: readonly FloorSummary[]) {
  const names: string[] = [];
  const areas: string[] = [];
  const block = () => group.forEach(({ option }) => { option.ambiguous = true; });
  for (const { sessions, option } of group) {
    const [first] = sessions;
    const area = text(first.area);
    if (option.ambiguous || sessions.some(s => s.floorId !== first.floorId ||
      s.floor !== first.floor || key(text(s.area)) !== key(area))) return block();
    const known = first.floor !== first.floorId &&
      floors.some(f => f.id === first.floorId && f.name === first.floor);
    names.push(known ? text(first.floor) : "");
    areas.push(area);
  }

  // Prefer a single useful detail. With three or more people it may take a
  // combination. A tie never makes either of its participants selectable.
  const unique = (values: string[]) => new Set(values.map(key)).size === values.length;
  const named = names.every(Boolean);
  const located = areas.every(Boolean);
  if (!named && !located) return block();
  let kind: Person["kind"];
  let labels: string[];
  if (named && (!located || unique(names))) {
    kind = "Floor";
    labels = names;
  } else if (!named || unique(areas)) {
    kind = "Area";
    labels = areas;
  } else {
    kind = "Floor and area";
    labels = names.map((name, i) => name + " · " + areas[i]);
  }
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(key(label), (counts.get(key(label)) ?? 0) + 1);
  group.forEach(({ option }, index) => {
    if (counts.get(key(labels[index])) !== 1) option.ambiguous = true;
    else {
      option.kind = kind;
      option.context = labels[index];
    }
  });
}

function directory(rows: readonly Invitee[], self: string | undefined, floors: readonly FloorSummary[]) {
  const people = new Map<string, Person>();
  const accounts = new Map<string, Account>();
  const groups = new Map<string, Account[]>();
  for (const row of rows) {
    const option = person(row);
    if (!option || option.id === self) continue;
    const label = key(option.label);
    const existing = accounts.get(option.id);
    if (existing) {
      existing.sessions.push(row);
      if (key(existing.option.label) !== label) existing.option.ambiguous = true;
      continue;
    }
    const account = { option, sessions: [row] };
    accounts.set(option.id, account);
    people.set(option.id, option);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(account);
  }
  for (const group of groups.values()) if (group.length > 1) distinguish(group, floors);
  return people;
}

function sameDetails(a: Person, b?: Person) {
  return a.label === b?.label && a.kind === b.kind && a.context === b.context && a.ambiguous === b.ambiguous;
}

/** Selection survives a directory refresh, even when the directory is temporarily
 * unavailable. A missing target stays visible until removed or available again. */
export class MeetingAudience {
  private readonly selected = new Map<string, Person>();
  private readonly review = new Set<string>();
  private available: Map<string, Person> | null = null;
  private readonly organizer: Person | null;

  constructor(self?: Invitee) { this.organizer = person(self); }

  get organizerName() { return this.organizer?.label ?? "Organizer unavailable"; }
  get ready() { return this.available !== null; }
  get count() { return this.selected.size; }

  refresh(rows: readonly Invitee[] | null, floors: readonly FloorSummary[] = []): boolean {
    const next = rows ? directory(rows, this.organizer?.id, floors) : null;
    if (next === this.available || (next && this.available?.size === next.size &&
      [...next].every(([id, p]) => sameDetails(p, this.available?.get(id))))) return false;

    // A second refresh must never silently confirm changed identifying details,
    // even if the old label later returns. Keep the original choice removable.
    for (const [id, chosen] of this.selected) {
      const current = next?.get(id);
      if (current ? !sameDetails(chosen, current) : chosen.context) this.review.add(id);
    }
    this.available = next;
    return true;
  }

  rows() {
    const people = new Map(this.available);
    for (const [id, p] of this.selected) if (!people.has(id)) people.set(id, p);
    return [...people.values()].map(p => ({
      ...p, checked: this.selected.has(p.id), unavailable: !this.available?.has(p.id),
      ...(this.review.has(p.id) && { review: true }),
    }));
  }

  toggle(id: string, checked: boolean) {
    const p = this.available?.get(id);
    if (!checked) {
      this.selected.delete(id);
      this.review.delete(id);
    } else if (p && !p.ambiguous && !this.selected.has(id)) this.selected.set(id, p);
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
        if (this.review.has(id) || this.available.get(id)?.ambiguous) {
          return { ok: false, error: "Participant details changed. Clear the marked choice and select again." };
        }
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
