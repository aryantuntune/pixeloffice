import type { StudioLauncher } from "../ui/map-studio";

/** The launcher survives a same-account reconnect. Its admission never does. */
export interface StudioRoom {
  current?: { readonly storeId?: string; readonly draftStoreId?: string };
}

/** A tokenless dev login gets a new synthetic user ID on each join, so its
 * connection owns the draft. A signed-in login must match both identities. */
export class StudioSession {
  private owner?: { connection: object; account: string | null; entry: StudioLauncher; room: StudioRoom };
  private pending?: object;

  get current() { return this.owner?.entry; }

  suspend(): void {
    this.pending = undefined;
    if (this.owner) {
      this.owner.room.current = undefined;
      this.owner.entry.setAvailable(false);
    }
  }

  /** Check ownership synchronously, before the renderer can fail or disconnect.
   * Only the matching completed boot may reveal an editor. */
  welcome(connection: object, account: string | null, allowed: boolean | undefined, storeId?: string, draftStoreId?: string) {
    this.suspend();
    if (allowed !== true || this.owner?.connection !== connection || this.owner.account !== account) {
      this.clear();
    }
    const attempt = this.pending = {};
    return (create: (room: Readonly<StudioRoom>) => StudioLauncher): void => {
      if (attempt !== this.pending) return;
      this.pending = undefined;
      if (allowed !== true) return;
      const current = { storeId, draftStoreId };
      if (this.owner) {
        this.owner.room.current = current;
        this.owner.entry.setAvailable(true);
        this.owner.entry.refreshArtwork();
      } else {
        const room = { current };
        this.owner = { connection, account, room, entry: create(room) };
      }
    };
  }

  disconnect(offerDownload: () => boolean): void {
    if (this.current?.dirty && offerDownload()) this.current.exportCopy();
    this.clear();
  }

  clear(): void {
    this.pending = undefined;
    if (this.owner) {
      this.owner.room.current = undefined;
      this.owner.entry.destroy();
    }
    this.owner = undefined;
  }
}
