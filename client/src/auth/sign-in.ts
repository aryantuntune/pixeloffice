import type { AvatarId, JoinOptions } from "@pixeloffice/shared";
import type { HrIdentity } from "../hr/credentials";
import type { ProviderChoice, SignInMethods, SignInSource } from "./sign-in-source";
import type { LoginReturn, TabSession } from "./tab-session";

export type JoinSubmission = JoinOptions & { token?: string };
export type ExitReason = "logout" | "rejected" | "expired" | "interrupted" | "incompatible";
export type SignInScreen =
  | { kind: "checking" }
  | { kind: "joining" }
  | { kind: "company" }
  | { kind: "incompatible" }
  | { kind: "methods"; methods: SignInMethods; note?: string }
  | { kind: "problem"; message: string; canSwitch: boolean };

export interface SignInEvents {
  show(screen: SignInScreen): void;
  join(profile: JoinSubmission, verifiedHrSession?: true): void;
  authorize(provider: ProviderChoice): void;
  avatar(): AvatarId;
  resetGuest(): void;
}

const changed = "The account in this tab changed. Try again to check the current sign-in.";
const rejected = "Your sign-in is no longer valid. Please sign in again.";
const unavailable = "We couldn’t load the sign-in options. Check your connection and try again.";
const storageWarning = "This browser couldn’t clear the saved sign-in. Close this tab before leaving.";

/** One owner for policy discovery, account checks and the transition to a room.
 * A request can be superseded even when the HTTP implementation ignores abort. */
export class SignIn {
  private screen?: SignInScreen;
  private active?: AbortController;
  private expected: string | null = null;
  private retryToken?: string;
  private paused?: { expected: string | null; view: SignInScreen };

  constructor(
    private readonly source: SignInSource,
    private readonly session: TabSession,
    private readonly events: SignInEvents,
  ) {}

  open(returned?: LoginReturn): void {
    if (returned && "error" in returned) return this.discover(returned.error);
    if (returned && this.session.replace(this.session.read(), returned.token) === "changed") {
      return this.discover(changed);
    }
    const token = returned?.token ?? this.session.read();
    if (token) this.verify(token);
    else this.discover();
  }

  private render(screen: SignInScreen): void {
    this.paused = undefined;
    this.active?.abort();
    this.active = undefined;
    this.screen = screen;
    this.events.show(screen);
  }

  private problem(message: string, token?: string): void {
    this.expected = token ?? null;
    this.retryToken = token;
    this.render({ kind: "problem", message, canSwitch: !!token });
  }

  private changed(): void {
    this.events.resetGuest();
    this.problem(changed, this.session.read() ?? undefined);
  }

  private check<T>(
    expected: string | null,
    load: (signal: AbortSignal) => Promise<T>,
    accept: (value: T) => void,
    failed: () => void,
  ): void {
    this.retryToken = undefined;
    if (this.session.read() !== expected) return this.changed();
    this.expected = expected;
    this.render({ kind: "checking" });
    const attempt = this.active = new AbortController();
    const current = () => {
      clearTimeout(timer);
      if (this.active !== attempt || attempt.signal.aborted) return false;
      this.active = undefined;
      if (this.session.read() === expected) return true;
      this.changed();
      return false;
    };
    const timer = setTimeout(() => {
      if (this.active !== attempt) return;
      const owned = current();
      attempt.abort();
      if (owned) failed();
    }, 12_000);
    attempt.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    void (async () => load(attempt.signal))().then(
      value => { if (current()) accept(value); },
      () => { if (current()) failed(); },
    );
  }

  private verify(token: string): void {
    this.check(token, signal => this.source.account(token, signal), profile => {
      if (profile === "expired") {
        this.recover("rejected", token);
        return;
      }
      const { verifiedHrSession, ...identity } = profile;
      // The cleanup hint travels separately from guest/profile/wire data.
      this.join({ ...identity, avatarId: this.events.avatar(), token }, verifiedHrSession);
    }, () => this.problem("We couldn’t verify your session. Your sign-in is still saved.", token));
  }

  private discover(note?: string): void {
    // A failed provider return or stale logout must never expose guest
    // controls alongside a saved session, or silently restore that session.
    const token = this.session.read();
    if (token) return this.problem(note ?? changed, token);
    this.check(null, signal => this.source.methods(signal), methods => {
      if (methods.type === "office" && !methods.guest && !methods.providers.length &&
          (!methods.company || methods.company === "unavailable")) {
        this.problem(methods.company ? "Company sign-in is unavailable. Try again or contact your administrator." :
          "Sign-in isn’t set up for this office. Contact your office administrator.");
      } else {
        this.render({ kind: "methods", methods, note });
      }
    }, () => this.problem(unavailable));
  }

  private join(profile: JoinSubmission, verifiedHrSession?: true): void {
    this.retryToken = undefined;
    this.render({ kind: "joining" });
    if (verifiedHrSession) this.events.join(profile, true);
    else this.events.join(profile);
  }

  private owns(view: SignInScreen): boolean {
    if (this.screen !== view) return false;
    if (this.expected === null && this.session.read() === null) return true;
    this.changed();
    return false;
  }

  /** Only the current refresh screen can reload this tab. */
  canRefresh(view: SignInScreen): boolean {
    if (view.kind !== "incompatible" || this.screen !== view) return false;
    if (this.session.read() === this.expected) return true;
    this.changed();
    return false;
  }

  retry(view: SignInScreen): void {
    if (view.kind !== "problem" || this.screen !== view) return;
    if (this.retryToken) this.verify(this.retryToken);
    else this.discover();
  }

  switchAccount(view: SignInScreen): void {
    if (view.kind !== "problem" || this.screen !== view || !this.retryToken) return;
    this.recover("logout", this.retryToken);
  }

  guest(view: SignInScreen, profile: JoinOptions): void {
    if (view.kind !== "methods" || view.methods.type !== "office" || !view.methods.guest || !this.owns(view)) return;
    this.join({ name: profile.name, avatarId: profile.avatarId, department: profile.department });
  }

  authorize(view: SignInScreen, provider: ProviderChoice): void {
    if (view.kind !== "methods" || view.methods.type !== "office" ||
        !view.methods.providers.includes(provider) || !this.owns(view)) return;
    this.render({ kind: "joining" });
    try {
      this.events.authorize(provider);
    } catch {
      this.problem(unavailable);
    }
  }

  async company(view: SignInScreen): Promise<void> {
    if (view.kind !== "methods" || view.methods.type !== "office" ||
        !view.methods.company || view.methods.company === "unavailable" || !this.owns(view)) return;
    this.render({ kind: "company" });
    const attempt = this.active = new AbortController();
    const result = await this.source.company?.(attempt.signal).catch(() => "unavailable" as const) ?? "unavailable";
    if (this.active !== attempt) return;
    this.active = undefined;
    if (this.session.read() !== null) return this.changed();
    if (typeof result === "string") {
      const notes = {
        blocked: "Allow new windows for this office and try again.",
        denied: "Company sign-in was declined. Choose another account or try again.",
        unavailable: "Company sign-in couldn’t finish. Try again or contact your administrator.",
      };
      return this.discover(notes[result]);
    }
    if (this.session.replace(null, result.token) === "changed") return this.changed();
    this.join({ ...result, avatarId: this.events.avatar() });
  }

  cancelCompany(view: SignInScreen): void {
    if (view === this.screen && view.kind === "company") this.discover("Sign-in canceled. Close the company window if it’s still open.");
  }

  hr(view: SignInScreen, identity: HrIdentity): void {
    if (view.kind !== "methods" || view.methods.type !== "hr" || !this.owns(view)) return;
    if (this.session.replace(this.expected, identity.token) === "changed") return this.changed();
    this.join({ ...identity, avatarId: this.events.avatar() });
  }

  /** A cached page may resume an in-flight verification only for its
   * original token. Explicit retry and logout remain explicit. */
  suspend(): void {
    if (!this.screen) return;
    const paused = { expected: this.expected, view: this.screen };
    this.hide();
    this.paused = paused;
  }

  restore(): void {
    if (!this.paused) return;
    const { expected, view } = this.paused;
    this.paused = undefined;
    if (expected !== this.session.read()) return this.changed();
    if (view.kind === "incompatible") return this.recover("incompatible", expected ?? undefined);
    if (view.kind === "checking" && expected) return this.verify(expected);
    if (view.kind === "problem") return this.problem(view.message, expected ?? undefined);
    this.discover(view.kind === "methods" ? view.note : undefined);
  }

  /** Login is no longer on screen. A stale response cannot reopen it. */
  hide(): void {
    this.active?.abort();
    this.active = undefined;
    this.retryToken = undefined;
    this.screen = undefined;
    this.paused = undefined;
    this.expected = null;
  }

  recover(reason: ExitReason, token?: string, linkedHr = false): void {
    this.hide();
    if (reason === "incompatible") {
      this.expected = token ?? null;
      if (this.session.read() !== this.expected) return this.changed();
      return this.render({ kind: "incompatible" });
    }
    if (reason === "interrupted" && token) {
      if (this.session.read() !== token) return this.changed();
      return this.problem("We couldn’t connect to the office. Try again or use another account.", token);
    }
    if (token || reason === "logout") this.events.resetGuest();
    const result = token ? this.session.replace(token, null) : "saved";
    const note = result === "changed" ? changed : result === "volatile" ? storageWarning :
      reason === "expired" ? "Your office session expired. Please sign in again." :
      reason === "rejected" ? rejected : reason === "interrupted" ? "Couldn’t connect. Please try again." : undefined;
    this.discover(note);
    if (linkedHr && token && reason === "logout" && result !== "changed") {
      // This cannot confirm revocation. The provider may have already acted
      // when the browser aborts. Never consult the next session or update UI.
      const attempt = new AbortController();
      const timer = setTimeout(() => attempt.abort(), 5_000);
      void (async () => this.source.logoutHr(token, attempt.signal))()
        .catch(() => {}).finally(() => clearTimeout(timer));
    }
  }
}
