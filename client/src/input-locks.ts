type Reason = "studio" | "whiteboard" | "chat" | "game" | "tablePicker" | "puzzle" | "profile" | "profileCard" | "admin" | "attendance"
  | "compactHud" | "hudMenu" | "teamFind" | "peerNotice" | "settingsGuide" | "desk" | "places";
interface GameInput { setInputLocked(locked: boolean): void }

/** Independent overlays can close in any order. Only Studio outlives a session. */
export class OfficeInputLocks {
  private readonly reasons = new Set<Reason>();
  private input?: GameInput;

  get locked() { return this.reasons.size > 0; }

  /** On compact screens the status menu also holds the layout lock. Both
   * can still be set when a self action takes over. */
  get canOpenDesk() {
    return [...this.reasons].every(reason => reason === "hudMenu" || reason === "compactHud");
  }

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
