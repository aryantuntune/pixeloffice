import { AVATAR_IDS, DEPARTMENTS, type UpdateProfilePayload } from "@pixeloffice/shared";
import type { AuthenticatedUser } from "../auth/auth-provider";
import type { DisplayProfile, UserProfile, UserRepository } from "../repositories/user.repository";

const MAX_NAME = 24;

/** Only an explicit, valid field can change the matching stored field. */
export function profileChanges(payload: UpdateProfilePayload): Partial<DisplayProfile> {
  const changes: Partial<DisplayProfile> = {};
  if (typeof payload?.name === "string") {
    const name = payload.name.trim().slice(0, MAX_NAME);
    if (name) changes.name = name;
  }
  if (payload?.department && DEPARTMENTS.includes(payload.department)) changes.department = payload.department;
  if (payload?.avatarId && AVATAR_IDS.includes(payload.avatarId)) changes.avatarId = payload.avatarId;
  return changes;
}

/** Keep private contact and account authority out of display updates. */
function display(id: string, stored: UserProfile): DisplayProfile {
  if (stored.id !== id) throw new Error("Profile identity mismatch");
  const { name, department, avatarId } = stored;
  return { name: name.trim().slice(0, MAX_NAME), department, avatarId };
}

/** One queue per account across rooms. A reconnect observes already accepted
 * edits, and slow writes cannot overtake later ones. Other accounts stay free. */
export class Profiles {
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly users: UserRepository) {}

  async enter(identity: AuthenticatedUser): Promise<AuthenticatedUser> {
    const { userId: id, name, department, avatarId } = identity;
    const defaults = { id, name, department, avatarId };
    const stored = await this.ordered(id, () => identity.anonymousDev
      ? this.users.save(defaults)
      : this.users.getOrInitialize(defaults));
    return { ...identity, ...display(id, stored) };
  }

  async edit(current: UserProfile, changes: Partial<DisplayProfile>): Promise<DisplayProfile> {
    const next = { ...current, ...changes };
    const stored = await this.ordered(current.id, () => this.users.save(next, changes));
    return display(current.id, stored);
  }

  private ordered<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(id);
    const result = previous ? previous.then(operation) : operation();
    // A failed edit must release the next writer, without swallowing its own error.
    const tail = result.then(() => {}, () => {});
    this.pending.set(id, tail);
    void tail.then(() => {
      if (this.pending.get(id) === tail) this.pending.delete(id);
    });
    return result;
  }
}
