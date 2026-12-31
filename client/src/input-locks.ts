type Reason = "studio" | "whiteboard" | "chat" | "game" | "puzzle" | "profile" | "profileCard" | "admin" | "attendance"
  | "compactHud" | "hudMenu" | "teamFind" | "peerNotice" | "settingsGuide" | "places";
interface GameInput { setInputLocked(locked: boolean): void }

/** Independent overlays can close in any order. Only Studio outlives a session. */
export class OfficeInputLocks {
  private readonly reasons = new Set<Reason>();
  private input?: GameInput;

  get locked() { return this.reasons.size > 0; }

  attach(input: GameInput) {
    this.input = input;
    input.setInputLocked(this.locked);
  }

  detach() {
    this.input = undefined;
    for (const reason of this.reasons) if (reason !== "studio") this.reasons.delete(reason);
  }

  set(reason: Reason, open: boolean) {
    const wasLocked = this.locked;
    if (open) this.reasons.add(reason);
    else this.reasons.delete(reason);
    if (wasLocked !== this.locked) this.input?.setInputLocked(this.locked);
  }
}
