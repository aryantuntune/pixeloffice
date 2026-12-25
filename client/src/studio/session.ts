import type { StudioLauncher } from "../ui/map-studio";

/** A tokenless dev login gets a new synthetic user ID on each join, so its
 * connection owns the draft. A signed-in login must match both identities. */
export class StudioSession {
  private owner?: { connection: object; account: string | null; entry: StudioLauncher };
  private pending?: object;

  get current() { return this.owner?.entry; }

  suspend(): void {
    this.pending = undefined;
    this.current?.setAvailable(false);
  }

  /** Check ownership synchronously, before the renderer can fail or disconnect.
   * Only the matching completed boot may reveal an editor. */
  welcome(connection: object, account: string | null, allowed: boolean | undefined) {
    this.suspend();
    if (allowed !== true || this.owner?.connection !== connection || this.owner.account !== account) {
      this.clear();
    }
    const attempt = this.pending = {};
    return (create: () => StudioLauncher): void => {
      if (attempt !== this.pending) return;
      this.pending = undefined;
      if (allowed !== true) return;
      if (this.owner) {
        this.owner.entry.setAvailable(true);
        this.owner.entry.refreshArtwork();
      } else {
        this.owner = { connection, account, entry: create() };
      }
    };
  }

  disconnect(offerDownload: () => boolean): void {
    if (this.current?.dirty && offerDownload()) this.current.exportCopy();
    this.clear();
  }

  clear(): void {
    this.pending = undefined;
    this.current?.destroy();
    this.owner = undefined;
  }
}
