import type { StudioLauncher } from "../ui/map-studio";
import type { MapDownloadProblem, MapDownloadResult } from "./map-download";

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

  /** Terminal only. Retire this admission before entering any browser prompt.
   * A reentrant welcome owns its own workspace and pending boot. */
  disconnect(offer: (retry: boolean) => boolean, notify: (problem: MapDownloadProblem) => void): void {
    const entry = this.detach();
    if (!entry) return;
    const replaced = () => !!(this.owner || this.pending);
    try {
      if (!entry.dirty || replaced()) return;
      for (const retry of [false, true]) {
        if (!offer(retry) || replaced()) return;
        let result: MapDownloadResult;
        try { result = entry.exportCopy(); }
        catch { result = "activation-uncertain"; }
        if (result === "requested" || replaced()) return;
        if (!retry && result === "preparation-failed") continue;
        notify(result);
        return;
      }
    } catch {
      // Unavailable browser prompts must not prevent recovery or trigger a download.
    } finally {
      try { entry.destroy(); } catch { /* Already detached. Continue terminal teardown. */ }
    }
  }

  clear(): void {
    this.detach()?.destroy();
  }

  private detach(): StudioLauncher | undefined {
    this.pending = undefined;
    const previous = this.owner;
    this.owner = undefined;
    if (previous) previous.room.current = undefined;
    return previous?.entry;
  }
}
