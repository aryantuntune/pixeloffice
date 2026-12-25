import { randomBytes } from "node:crypto";
import type { StoredUser, UserRepository } from "../../repositories/user.repository";
import type { AuthConfig } from "../auth-config";
import type { OfficeAuthority, OfficeAuthorityLease, OfficeHandoffFence, PrivateOfficeStamp } from "../authority/office-authority.service";
import { avatarForSubject } from "../avatar";
import { isCompanyId } from "./identity";
import type { CompanyMember, CompanyOffer, CompanyProvider } from "./provider";
import type { CompanyLabel, CompanyRegistration } from "./registration";

export const companyLifetime = 180_000;
const handoffLifetime = 30_000;
const opaque = () => randomBytes(32).toString("base64url");
export const validHandle = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9_-]{43}$/.test(s);

type Phase =
  | { step: "starting" | "checking" | "saving" | "delivering" }
  | { step: "pending"; offer: CompanyOffer }
  | { step: "ready"; member: CompanyMember; ticket: string; revision: bigint };

interface Attempt {
  state: string;
  browser: string;
  proof: string;
  expires: number;
  authorityHandoff?: OfficeHandoffFence;
  deliveryLease?: OfficeAuthorityLease;
  phase: Phase;
  timer: ReturnType<typeof setTimeout>;
}

interface Dependencies {
  registration?: CompanyRegistration;
  provider?: CompanyProvider;
  auth: AuthConfig;
  users: UserRepository;
  /** Unwired enterprise seam: no change to default/legacy login policy. */
  authority?: Pick<OfficeAuthority, "ready" | "captureVerifiedCompanyHandoff" | "companyHandoffCurrent" |
    "discardCompanyHandoff" | "prepareVerifiedCompanyAdmission" | "acquire">;
}

export type CompanyResult = { ticket: string } | { error: "denied" | "unavailable" };
type Session = { token: string; name: string; department: StoredUser["department"] };
// Only a consumed handoff owns its cookie, even when it cannot produce a session.
type Finish = { consumed: false } | { consumed: true; session: Session | null } |
  { consumed: true; session: null; deliver(serialize?: (session: Session) => void): boolean };
type Cancellation = "canceled" | "finalizing" | "unavailable";
export type CompanyStatus = { enabled: true; label: CompanyLabel } | { enabled: false };

/** A single-process, bounded rendezvous. The provider sees only state,
 * the browser alone holds its cookie and the initiating tab holds proof.
 * No profile or office JWT exists until a verified one-use POST exchange. */
export class CompanySignIn {
  private readonly attempts = new Map<string, Attempt>();

  constructor(
    private readonly deps: Dependencies,
    private readonly now: () => number = Date.now,
    private readonly capacity = 512,
  ) {}

  get origin(): string | undefined { return this.deps.registration?.origin; }

  status(): CompanyStatus {
    const { auth, registration, provider, users, authority } = this.deps;
    return registration && provider && auth.authRequired && users.supportsIndependentIdentities &&
      (!authority || authority.ready)
      ? { enabled: true, label: registration.label } : { enabled: false };
  }

  private release(slot: Attempt): void {
    clearTimeout(slot.timer);
    const lease = slot.deliveryLease, handoff = slot.authorityHandoff;
    slot.deliveryLease = undefined;
    slot.authorityHandoff = undefined;
    if (this.attempts.get(slot.state) === slot) this.attempts.delete(slot.state);
    try { lease?.release(); }
    finally { if (handoff) this.deps.authority?.discardCompanyHandoff(handoff); }
  }

  private current(slot: Attempt): boolean {
    if (this.attempts.get(slot.state) !== slot) return false;
    if (slot.expires > this.now() && this.status().enabled) return true;
    this.release(slot);
    return false;
  }

  private owned(state: string, browser: string): Attempt | undefined {
    const slot = this.attempts.get(state);
    if (slot && slot.browser === browser && this.current(slot)) return slot;
  }

  async start() {
    const provider = this.deps.provider;
    if (!provider || !this.status().enabled) return null;
    if (this.attempts.size >= this.capacity) {
      for (const slot of this.attempts.values()) if (slot.expires <= this.now()) this.release(slot);
      if (this.attempts.size >= this.capacity) return null;
    }
    const state = opaque(), browser = opaque(), proof = opaque();
    const slot: Attempt = {
      state, browser, proof, expires: this.now() + companyLifetime, phase: { step: "starting" },
      timer: setTimeout(() => this.release(slot), companyLifetime).unref(),
    };
    this.attempts.set(state, slot);
    try {
      const offer = await provider.offer(state);
      if (!offer || !this.current(slot)) return null;
      slot.phase = { step: "pending", offer };
      return { state, browser, proof, authorizationUrl: offer.authorizationUrl };
    } catch {
      return null;
    } finally {
      if (slot.phase.step === "starting") this.release(slot);
    }
  }

  async callback(
    state: string, browser: string, response: { code: string; issuer?: string } | "denied" | "invalid",
  ): Promise<CompanyResult | null> {
    const slot = this.owned(state, browser);
    if (!slot || slot.phase.step !== "pending") return null;
    const { offer } = slot.phase;
    slot.phase = { step: "checking" };
    try {
      if (response === "denied") return { error: "denied" };
      if (response === "invalid") return { error: "unavailable" };
      const revision = await this.deps.users.beginSignIn();
      if (!this.current(slot) || !revision || revision < 0n) return { error: "unavailable" };
      const member = await offer.redeem(response.code, response.issuer);
      if (!this.current(slot) || !member || !isCompanyId(member.id)) return { error: "unavailable" };
      const ticket = opaque();
      slot.expires = Math.min(slot.expires, this.now() + handoffLifetime);
      const authority = this.deps.authority;
      if (authority) {
        const handoff = authority.captureVerifiedCompanyHandoff(member.id, slot.expires - this.now());
        if (!handoff) return { error: "unavailable" };
        slot.authorityHandoff = handoff;
      }
      slot.phase = { step: "ready", ticket, member, revision };
      clearTimeout(slot.timer);
      slot.timer = setTimeout(() => this.release(slot), slot.expires - this.now()).unref();
      return { ticket };
    } catch {
      return { error: "unavailable" };
    } finally {
      if (slot.phase.step === "checking") this.release(slot);
    }
  }

  async finish(state: string, browser: string, proof: string, ticket: string): Promise<Finish> {
    const slot = this.owned(state, browser);
    if (!slot || slot.proof !== proof || slot.phase.step !== "ready" || slot.phase.ticket !== ticket) {
      return { consumed: false };
    }
    const { member, revision } = slot.phase;
    // A verified finish hands persistence to the repository. Losing the slot
    // after this point suppresses a session; it cannot roll back this write.
    slot.phase = { step: "saving" };
    let awaitingDelivery = false;
    try {
      const { auth, users, authority } = this.deps;
      const handoff = slot.authorityHandoff;
      const currentHandoff = () => authority
        ? !!handoff && authority.companyHandoffCurrent(handoff, member.id)
        : !handoff;
      let stamp: PrivateOfficeStamp | undefined;
      if (!currentHandoff()) return { consumed: true, session: null };
      if (authority) {
        if (!handoff) return { consumed: true, session: null };
        const admission = await authority.prepareVerifiedCompanyAdmission(member.id, handoff);
        if (admission.kind !== "admitted" || admission.stamp.subject !== member.id ||
            admission.stamp.role !== auth.roles.company(member.id) || !this.current(slot) || !currentHandoff()) {
          return { consumed: true, session: null };
        }
        stamp = admission.stamp;
      }
      const saved = await users.saveIdentity({
        id: member.id, name: member.name, department: auth.defaultDepartment, avatarId: avatarForSubject(member.id),
      }, { revision, email: member.email });
      if (!saved || saved.id !== member.id || !this.current(slot) || !currentHandoff()) return { consumed: true, session: null };
      const token = auth.jwt.sign({
        sub: member.id, email: member.email ?? "", name: saved.name, department: saved.department,
        role: stamp?.role ?? auth.roles.company(member.id), accountIdEligible: true,
        ...(stamp && { officeRevision: stamp.officeRevision, officeLoginId: stamp.officeLoginId }),
      });
      const session = { token, name: saved.name, department: saved.department };
      if (authority && stamp) {
        // This token has not left the server. Re-read the exact original
        // revision/owner after profile persistence; never prepare a new stamp
        // for a disabled/re-enabled subject from this older handoff.
        const claims = auth.jwt.verify(token);
        const admission = await authority.acquire(claims);
        if (admission.kind !== "authorized") return { consumed: true, session: null };
        const lease = admission.lease, prepared = stamp;
        const eligible = () => lease.subject === prepared.subject && lease.officeRevision === prepared.officeRevision &&
          lease.officeLoginId === prepared.officeLoginId && lease.role === prepared.role &&
          lease.role === auth.roles.company(member.id) && this.current(slot) && currentHandoff() && lease.current();
        // Register ownership before any callback/clock/policy check that can
        // fail or throw, so the existing attempt cleanup always owns release.
        slot.deliveryLease = lease;
        if (!eligible()) return { consumed: true, session: null };
        // Keep both the exact lease and the original one-use handoff alive
        // until the HTTP route's actual synchronous serialization boundary.
        // The result object does not expose a token; abandoned delivery is
        // retired by the same bounded attempt timer/cancel/cleanup path.
        slot.phase = { step: "delivering" };
        awaitingDelivery = true;
        let used = false;
        return { consumed: true, session: null, deliver: serialize => {
          if (used) return false;
          used = true; // even a reentrant or failed serializer gets only one chance
          try {
            if (!serialize || slot.phase.step !== "delivering" || slot.deliveryLease !== lease || !eligible()) return false;
            serialize(session); // trusted route callback: NO await before res.json
            return true;
          } finally { this.release(slot); }
        } };
      }
      return { consumed: true, session };
    } catch {
      return { consumed: true, session: null };
    } finally {
      if (!awaitingDelivery) this.release(slot);
    }
  }

  cancel(state: string, browser: string, proof: string): Cancellation {
    const slot = this.owned(state, browser);
    if (!slot || slot.proof !== proof) return "unavailable";
    const outcome = slot.phase.step === "saving" || slot.phase.step === "delivering" ? "finalizing" : "canceled";
    this.release(slot);
    return outcome;
  }
}
