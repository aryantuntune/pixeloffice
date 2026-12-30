import type { PlayerUpdatedPayload, ProfileSaveResultPayload, UpdateProfilePayload } from "@pixeloffice/shared";

type Display = Omit<PlayerUpdatedPayload, "sessionId">;
const messages: Record<ProfileSaveResultPayload["status"], string> = {
  saved: "Profile saved.",
  memory: "Profile saved until this office restarts.",
  guest: "Guest profile updated.",
  failed: "Couldn’t save your profile. Try again.",
};

/** A transport handoff is provisional. Only the latest request in this
 * session can settle it, and the roster changes only on PLAYER_UPDATED. */
export class ProfileSaves {
  private sequence = 0;
  private pending?: { id: number; timeout: ReturnType<typeof setTimeout>; dismiss: () => void };

  constructor(private readonly notify: (message: string) => () => void) {}

  submit(original: Display, draft: Display, send: (changes: UpdateProfilePayload) => boolean): void {
    const changes: UpdateProfilePayload = {};
    if (draft.name !== original.name) changes.name = draft.name;
    if (draft.department !== original.department) changes.department = draft.department;
    if (draft.avatarId !== original.avatarId) changes.avatarId = draft.avatarId;
    if (!Object.keys(changes).length) return;

    this.clear();
    const id = ++this.sequence;
    if (!send({ ...changes, requestId: id })) {
      this.notify("Couldn’t send your profile changes. Try again.");
      return;
    }
    const dismiss = this.notify("Saving profile…");
    const timeout = setTimeout(() => {
      this.clear();
      this.notify("Save unconfirmed. Check your profile before retrying.");
    }, 6000);
    this.pending = { id, timeout, dismiss };
  }

  receive(result: ProfileSaveResultPayload): void {
    if (!this.pending || this.pending.id !== result?.requestId) return;
    this.clear();
    this.notify(messages[result.status]);
  }

  clear(): void {
    if (!this.pending) return;
    clearTimeout(this.pending.timeout);
    this.pending.dismiss();
    this.pending = undefined;
  }
}
