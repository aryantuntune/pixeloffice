import { randomBytes } from "node:crypto";
import type { StoredUser, UserRepository } from "../../repositories/user.repository";
import type { AuthConfig } from "../auth-config";
import { avatarForSubject } from "../avatar";
import { isCompanyId } from "./identity";
import type { CompanyMember, CompanyOffer, CompanyProvider } from "./provider";
import type { CompanyLabel, CompanyRegistration } from "./registration";

export const companyLifetime = 180_000;
const handoffLifetime = 30_000;
const opaque = () => randomBytes(32).toString("base64url");
export const validHandle = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9_-]{43}$/.test(s);

type Phase =
  | { step: "starting" | "checking" | "saving" }
  | { step: "pending"; offer: CompanyOffer }
  | { step: "ready"; member: CompanyMember; ticket: string; revision: bigint };

interface Attempt {
  state: string;
  browser: string;
  proof: string;
  expires: number;
  phase: Phase;
  timer: ReturnType<typeof setTimeout>;
}

interface Dependencies {
  registration?: CompanyRegistration;
  provider?: CompanyProvider;
  auth: AuthConfig;
  users: UserRepository;
}

export type CompanyResult = { ticket: string } | { error: "denied" | "unavailable" };
type Session = { token: string; name: string; department: StoredUser["department"] };
// Only a consumed handoff owns its cookie, even when it cannot produce a session.
type Finish = { consumed: false } | { consumed: true; session: Session | null };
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
    const { auth, registration, provider, users } = this.deps;
    return registration && provider && auth.authRequired && users.supportsIndependentIdentities
      ? { enabled: true, label: registration.label } : { enabled: false };
  }

  private release(slot: Attempt): void {
    clearTimeout(slot.timer);
    if (this.attempts.get(slot.state) === slot) this.attempts.delete(slot.state);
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
      slot.phase = { step: "ready", ticket, member, revision };
      slot.expires = Math.min(slot.expires, this.now() + handoffLifetime);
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
    try {
      const { auth, users } = this.deps;
      const saved = await users.saveIdentity({
        id: member.id, name: member.name, department: auth.defaultDepartment, avatarId: avatarForSubject(member.id),
      }, { revision, email: member.email });
      if (!saved || saved.id !== member.id || !this.current(slot)) return { consumed: true, session: null };
      const token = auth.jwt.sign({
        sub: member.id, email: member.email ?? "", name: saved.name, department: saved.department,
        role: auth.roles.company(member.id), accountIdEligible: true,
      });
      return { consumed: true, session: { token, name: saved.name, department: saved.department } };
    } catch {
      return { consumed: true, session: null };
    } finally {
      this.release(slot);
    }
  }

  cancel(state: string, browser: string, proof: string): Cancellation {
    const slot = this.owned(state, browser);
    if (!slot || slot.proof !== proof) return "unavailable";
    const outcome = slot.phase.step === "saving" ? "finalizing" : "canceled";
    this.release(slot);
    return outcome;
  }
}
