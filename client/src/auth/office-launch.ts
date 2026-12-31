import type { JoinSubmission } from "./sign-in";

type StartOffice = (profile: JoinSubmission) => void;
export type InstallOffice = () => StartOffice;

interface LaunchOptions {
  readSession(): string | null;
  load(): Promise<InstallOffice>;
  interrupted(token?: string): void;
  unavailable(): void;
}

/** Sign-in owns the profile decision. The runtime owns the connection once
 * started. During the import, only this tab's current decision can start it. */
export class OfficeLaunch {
  private loading?: Promise<InstallOffice>;
  private start?: StartOffice;
  private pending?: JoinSubmission;
  private paused?: { token?: string };

  constructor(private readonly options: LaunchOptions) {}

  async submit(submission: JoinSubmission): Promise<void> {
    if (this.pending || this.paused) return;
    // Give a repeated decision its own identity, even with the same profile.
    const profile = { ...submission };
    const sameSession = () => this.options.readSession() === (profile.token ?? null);
    if (!sameSession()) return this.options.interrupted(profile.token);

    if (!this.start) {
      this.pending = profile;
      let load: Promise<InstallOffice> | undefined;
      try {
        load = this.loading ??= this.options.load();
        const install = await load;
        if (this.pending !== profile) return;
        if (!sameSession()) return this.options.interrupted(profile.token);
        this.start = install();
      } catch {
        if (this.loading === load) this.loading = undefined;
        if (this.pending !== profile) return;
        if (!sameSession()) return this.options.interrupted(profile.token);
        return this.options.unavailable();
      } finally {
        if (this.pending === profile) this.pending = undefined;
      }
    }
    this.start(profile);
  }

  suspend(): void {
    if (!this.pending) return;
    this.paused = { token: this.pending.token };
    this.pending = undefined;
  }

  restore(): void {
    if (!this.paused) return;
    const { token } = this.paused;
    this.paused = undefined;
    this.options.interrupted(token);
  }
}
