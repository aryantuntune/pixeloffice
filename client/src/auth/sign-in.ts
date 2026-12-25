import type { AvatarId, JoinOptions } from "@pixeloffice/shared";
import type { HrIdentity } from "../hr/credentials";
import type { ProviderChoice, SignInMethods, SignInSource } from "./sign-in-source";
import type { LoginReturn, TabSession } from "./tab-session";

export type JoinSubmission = JoinOptions & { token?: string };
export type ExitReason = "logout" | "rejected" | "interrupted";
export type SignInScreen =
  | { kind: "checking" }
  | { kind: "joining" }
  | { kind: "methods"; methods: SignInMethods; note?: string }
  | { kind: "problem"; message: string; canSwitch: boolean };

export interface SignInEvents {
  show(screen: SignInScreen): void;
  join(profile: JoinSubmission): void;
  authorize(provider: ProviderChoice): void;
  avatar(): AvatarId;
}

const changed = "The account in this tab changed. Choose a sign-in method to continue.";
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
    this.active?.abort();
    this.active = undefined;
    this.screen = screen;
    this.events.show(screen);
  }

  private problem(message: string, token?: string): void {
    this.retryToken = token;
    this.render({ kind: "problem", message, canSwitch: !!token });
  }

  private check<T>(load: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void, failed: () => void): void {
    this.retryToken = undefined;
    this.expected = this.session.read();
    this.render({ kind: "checking" });
    const attempt = this.active = new AbortController();
    const timer = setTimeout(() => {
      if (this.active !== attempt) return;
      attempt.abort();
      failed();
    }, 12_000);
    attempt.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    const current = () => {
      clearTimeout(timer);
      if (this.active !== attempt || attempt.signal.aborted) return false;
      this.active = undefined;
      if (this.session.read() === this.expected) return true;
      this.problem(changed);
      return false;
    };
    void (async () => load(attempt.signal))().then(
      value => { if (current()) accept(value); },
      () => { if (current()) failed(); },
    );
  }

  private verify(token: string): void {
    if (this.session.read() !== token) return this.problem(changed);
    this.check(signal => this.source.account(token, signal), profile => {
      if (profile === "expired") {
        this.recover("rejected", token);
        return;
      }
      this.join({ ...profile, avatarId: this.events.avatar(), token });
    }, () => this.problem("We couldn’t check your saved sign-in. Try again or use another account.", token));
  }

  discover(note?: string): void {
    this.check(signal => this.source.methods(signal), methods => {
      if (methods.type === "office" && !methods.guest && !methods.providers.length) {
        this.problem("Sign-in isn’t set up for this office. Contact your office administrator.");
      } else {
        this.render({ kind: "methods", methods, note });
      }
    }, () => this.problem(unavailable));
  }

  private join(profile: JoinSubmission): void {
    this.retryToken = undefined;
    this.render({ kind: "joining" });
    this.events.join(profile);
  }

  private owns(view: SignInScreen): boolean {
    if (this.screen !== view) return false;
    if (this.session.read() === this.expected) return true;
    this.problem(changed);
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

  hr(view: SignInScreen, identity: HrIdentity): void {
    if (view.kind !== "methods" || view.methods.type !== "hr" || !this.owns(view)) return;
    if (this.session.replace(this.expected, identity.token) === "changed") return this.problem(changed);
    this.join({ ...identity, avatarId: this.events.avatar() });
  }

  /** Login is no longer on screen. A stale response cannot reopen it. */
  hide(): void {
    this.active?.abort();
    this.active = undefined;
    this.retryToken = undefined;
    this.screen = undefined;
  }

  recover(reason: ExitReason, token?: string, linkedHr = false): void {
    this.hide();
    if (reason === "interrupted" && token) {
      this.expected = this.session.read();
      return this.problem("We couldn’t connect to the office. Try again or use another account.", token);
    }
    const result = token ? this.session.replace(token, null) : "saved";
    const note = result === "changed" ? changed : result === "volatile" ? storageWarning :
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
