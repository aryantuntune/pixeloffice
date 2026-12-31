import { randomBytes, randomInt } from "node:crypto";
import type { FloorSyncCodePayload, FloorSyncStatus } from "@pixeloffice/shared";
import type { SsidFloorResolver } from "./ssid-floor";

export type Observation = { place: "REMOTE" } | { place: "OFFICE"; floorId?: string };

/** Callbacks close over the exact issuing room, socket, user and consent.
 * They do not look up a user by address or search another room. */
export interface FloorSyncTarget {
  userId: string;
  /** Only the explicit development stand-in can claim a ticket without a bearer. */
  anonymousDev?: boolean;
  live(): boolean;
  hasFloor(id: string): boolean;
  apply(observation: Observation, retry?: true): void | "blocked";
  notify(payload: FloorSyncCodePayload): void;
}

export interface FloorConsent {
  readonly id?: number;
  readonly pendingLanding?: number;
  request(kind: "network" | "pair"): void;
  retryLanding(attempt: number): void;
  abandonLanding(): void;
  revoke(): void;
}

export interface FloorSyncService {
  open(target: FloorSyncTarget, id?: number): FloorConsent;
  claim(ticket: string, subject?: string): ((reading: Observation | null) => boolean) | null;
  exchange(code: string): string | null;
  report(token: string, sequence: number, ssid: string | null): boolean;
  prune(): void;
}

const LIFETIME = { ticket: 30_000, code: 120_000, helper: 24 * 60 * 60_000 };
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
type Purpose = keyof typeof LIFETIME;
interface Credential {
  key: string;
  purpose: Purpose;
  session: Session;
  expires: number;
  sequence: number;
}
interface Session {
  target: FloorSyncTarget;
  id?: number;
  revoked: boolean;
  current?: Observation;
  landing?: number;
  nextLanding: number;
  lastStatus?: FloorSyncStatus;
  ticket?: Credential;
  code?: Credential;
  helper?: Credential;
}

function issueKey(kind: Purpose): string {
  if (kind !== "code") return randomBytes(32).toString("base64url");
  return Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}

export class SessionFloorSync implements FloorSyncService {
  private readonly credentials = new Map<string, Credential>();
  private nextPrune = 0;

  constructor(
    private readonly subnetsEnabled: boolean,
    private readonly wifi: SsidFloorResolver,
    private readonly now: () => number,
  ) {}

  open(target: FloorSyncTarget, id?: number): FloorConsent {
    const session: Session = { target, id, revoked: false, nextLanding: 1 };
    return {
      id,
      get pendingLanding() {
        return session.lastStatus === "detected" ? session.landing : undefined;
      },
      request: kind => {
        if (!this.live(session)) return;
        this.expire(session);
        if (kind === "pair") {
          delete session.landing;
          if (!this.wifi.enabled()) return this.notify(session, "unavailable");
          // Explicit refresh supersedes both old runs and pending network reads.
          this.drop(session, "ticket");
          this.drop(session, "helper");
          const code = this.issue(session, "code");
          this.notify(session, "code", { code, expiresInMs: LIFETIME.code });
          return;
        }
        if (session.helper) return this.notify(session, "paired");
        if (!this.subnetsEnabled) return this.notify(session, "unavailable");
        this.drop(session, "code");
        const networkTicket = this.issue(session, "ticket");
        this.notify(session, "checking", { networkTicket, expiresInMs: LIFETIME.ticket });
      },
      retryLanding: attempt => {
        if (!this.live(session)) return;
        this.expire(session);
        if (session.lastStatus !== "detected" || session.landing !== attempt || !session.current) return;
        this.observe(session, session.current, true);
      },
      abandonLanding: () => {
        if (session.landing === undefined) return;
        delete session.landing;
        if (session.lastStatus === "detected") this.notify(session, "detected");
      },
      revoke: () => this.revoke(session),
    };
  }

  /** Claim before classification. Completion may arrive after a newer observation,
   * disconnect or opt-out. No address is captured by this callback. */
  claim(ticket: string, subject?: string): ((reading: Observation | null) => boolean) | null {
    const grant = this.lookup(ticket, "ticket");
    if (!grant || grant.sequence !== 0) return null;
    const { session } = grant;
    if (subject === undefined ? !session.target.anonymousDev : subject !== session.target.userId) return null;
    grant.sequence = 1;
    return reading => {
      if (this.lookup(ticket, "ticket") !== grant) return false;
      this.drop(session, "ticket");
      this.observe(session, reading, true);
      return true;
    };
  }

  exchange(code: string): string | null {
    const grant = this.lookup(code.trim().toUpperCase(), "code");
    if (!grant) return null;
    const { session } = grant;
    this.drop(session, "code");
    this.drop(session, "ticket");
    const token = this.issue(session, "helper");
    this.notify(session, "paired");
    return token;
  }

  report(token: string, sequence: number, ssid: string | null): boolean {
    const grant = this.lookup(token, "helper");
    if (!grant || !Number.isSafeInteger(sequence) || sequence < 1) return false;
    // An old HTTP request may finish after a newer one. Acknowledge duplicates
    // without moving, broadcasting or revealing which floor is current.
    if (sequence <= grant.sequence) return true;
    grant.sequence = sequence;
    let reading: Observation | null = null;
    if (ssid?.trim() && this.wifi.enabled()) {
      const floorId = this.wifi.ssidToFloorId(ssid);
      reading = floorId === null ? { place: "REMOTE" } : { place: "OFFICE", floorId };
    }
    this.observe(grant.session, reading);
    return true;
  }

  private observe(session: Session, reading: Observation | null, explicit = false): void {
    const before = session.current;
    if (!reading || (reading.place === "OFFICE" && reading.floorId && !session.target.hasFloor(reading.floorId))) {
      delete session.landing;
      if (session.lastStatus !== "unavailable") this.notify(session, "unavailable");
      return;
    }
    // Physical observation is independent of voluntary walks in the office.
    // Unknown does not clear this record. A confirmed Remote reading does.
    const same = before?.place === reading.place && (reading.place === "REMOTE" ||
      (before.place === "OFFICE" && before.floorId === reading.floorId));
    // Only a fresh network check or the current private action can retry.
    // Consume the offer before moving. A second block needs a new action.
    const retry = same && explicit && session.landing !== undefined;
    if (same && !retry && session.lastStatus === "detected") return;
    if (!same || retry) {
      delete session.landing;
      session.current = reading;
      const result = retry ? session.target.apply(reading, true) : session.target.apply(reading);
      if (result === "blocked" && reading.place === "OFFICE" && reading.floorId) {
        session.landing = session.nextLanding++;
      }
    }
    this.notify(session, "detected");
  }

  private notify(session: Session, status: FloorSyncStatus, fields: Partial<FloorSyncCodePayload> = {}): void {
    if (!this.live(session)) return;
    session.lastStatus = status;
    session.target.notify({
      code: "", status, consentId: session.id, paired: !!session.helper,
      ...(status === "detected" && session.landing !== undefined ? { retryLanding: session.landing } : {}),
      canPair: this.wifi.enabled(), canCheck: this.subnetsEnabled, ...fields,
    });
  }

  private issue(session: Session, purpose: Purpose): string {
    this.drop(session, purpose);
    let key = issueKey(purpose);
    while (this.credentials.has(key)) key = issueKey(purpose);
    const grant = { key, session, purpose, expires: this.now() + LIFETIME[purpose], sequence: 0 };
    session[purpose] = grant;
    this.credentials.set(key, grant);
    return key;
  }

  private lookup(key: string, purpose: Purpose): Credential | null {
    const grant = this.credentials.get(key);
    if (!grant || grant.purpose !== purpose || !this.live(grant.session)) return null;
    if (this.now() >= grant.expires) {
      this.expire(grant.session);
      return null;
    }
    return grant;
  }

  private drop(session: Session, purpose: Purpose): void {
    const old = session[purpose];
    if (old) this.credentials.delete(old.key);
    delete session[purpose];
  }

  private revoke(session: Session): void {
    session.revoked = true;
    this.drop(session, "ticket");
    this.drop(session, "code");
    this.drop(session, "helper");
    delete session.current;
    delete session.landing;
  }

  private live(session: Session): boolean {
    if (session.revoked) return false;
    if (session.target.live()) return true;
    this.revoke(session);
    return false;
  }

  private expire(session: Session): void {
    for (const purpose of ["ticket", "code", "helper"] as const) {
      const grant = session[purpose];
      if (grant && this.now() >= grant.expires) {
        delete session.landing;
        this.drop(session, purpose);
        this.notify(session, purpose === "ticket" ? "unavailable" : "expired");
      }
    }
  }

  /** Called from the room tick. Lookup checks exact expiry even between ticks. */
  prune(): void {
    const now = this.now();
    if (now < this.nextPrune) return;
    this.nextPrune = now + 1_000;
    for (const { session } of this.credentials.values()) {
      if (this.live(session)) this.expire(session);
    }
  }
}
