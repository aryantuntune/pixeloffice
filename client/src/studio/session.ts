import type { StudioLauncher } from "../ui/map-studio";

/** Keep a draft through transport reconnects only. A tokenless dev login
 * gets a new synthetic user ID on each join, so its connection is the owner. */
export class StudioSession {
  private owner?: { connection: object; account: string | null; entry: StudioLauncher };

  get current() { return this.owner?.entry; }

  suspend(): void {
    this.current?.setAvailable(false);
  }

  welcome(connection: object, account: string | null, allowed: boolean | undefined, create: () => StudioLauncher): void {
    if (allowed !== true) return this.clear();
    if (this.owner?.connection === connection && this.owner.account === account) {
      this.owner.entry.setAvailable(true);
      this.owner.entry.refreshArtwork();
      return;
    }
    this.clear();
    this.owner = { connection, account, entry: create() };
  }

  clear(): void {
    this.current?.destroy();
    this.owner = undefined;
  }
}
