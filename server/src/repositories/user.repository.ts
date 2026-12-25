import type { AvatarId, Department } from "@pixeloffice/shared";

export interface UserProfile {
  id: string;
  name: string;
  department: Department;
  avatarId: AvatarId;
}

export interface StoredUser extends UserProfile {
  /** Current trusted invitation destination, never a key, role or public profile field. */
  email?: string;
}

export interface SignInAddress {
  /** Reserved before the provider call. Null only on a legacy store without invitation support. */
  revision: bigint | null;
  /** Explicit null retires the previous address, including for an addressless identity. */
  email: string | null;
}

export interface UserRepository {
  readonly supportsIndependentIdentities: boolean;
  /** Profile edits and socket joins can never supply, clear or restore an address. */
  save(profile: UserProfile): Promise<StoredUser>;
  /** Orders concurrent callbacks by admission to the store, independent of network completion. */
  beginSignIn(): Promise<bigint | null>;
  /** Finalize a successful provider exchange. Null rejects a superseded callback. */
  saveIdentity(profile: UserProfile, address: SignInAddress): Promise<StoredUser | null>;
  /** One committed view for all IDs. Never stitch together per-user reads. */
  invitationAddresses(ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  findById(id: string): Promise<StoredUser | null>;
  all(): Promise<StoredUser[]>;
}

/** A single ordinary delivery address. Keep provider spelling until delivery deduplication. */
export function invitationEmail(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 254 || /[\p{C}\s<>,;:"()\[\]\\]/u.test(value)) return null;
  const [local, domain, extra] = value.split("@");
  if (!local || local.length > 64 || extra !== undefined || !domain?.includes(".") ||
      local.startsWith(".") || local.endsWith(".") || local.includes("..") ||
      !domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
  return value;
}

export function validateSignIn(address: SignInAddress): asserts address is SignInAddress & { revision: bigint } {
  const { revision, email } = address;
  if (typeof revision !== "bigint" || revision <= 0n || revision > 9223372036854775807n ||
      (email !== null && !invitationEmail(email))) throw new Error("Invalid identity update");
}

function copyProfile({ id, name, department, avatarId }: UserProfile): UserProfile {
  return { id, name, department, avatarId };
}

export class InMemoryUserRepository implements UserRepository {
  private readonly users = new Map<string, StoredUser>();
  private readonly revisions = new Map<string, bigint>();
  private next = 0n;

  constructor(readonly supportsIndependentIdentities = true) {}

  async beginSignIn(): Promise<bigint> {
    return ++this.next;
  }

  async save(profile: UserProfile): Promise<StoredUser> {
    const email = this.users.get(profile.id)?.email;
    const user = { ...copyProfile(profile), ...(email ? { email } : {}) };
    this.users.set(user.id, user);
    return { ...user };
  }

  async saveIdentity(profile: UserProfile, address: SignInAddress): Promise<StoredUser | null> {
    validateSignIn(address);
    if ((this.revisions.get(profile.id) ?? 0n) >= address.revision) return null;
    const user = { ...copyProfile(this.users.get(profile.id) ?? profile),
      ...(address.email ? { email: address.email } : {}) };
    this.users.set(profile.id, user);
    this.revisions.set(profile.id, address.revision);
    return { ...user };
  }

  async invitationAddresses(ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const addresses = new Map<string, string>();
    // No yields between reads. Only saveIdentity can populate an address.
    for (const id of ids) {
      const email = this.users.get(id)?.email;
      if (email) addresses.set(id, email);
    }
    return addresses;
  }

  async findById(id: string): Promise<StoredUser | null> {
    const found = this.users.get(id);
    return found ? { ...found } : null;
  }

  async all(): Promise<StoredUser[]> {
    return Array.from(this.users.values(), user => ({ ...user }));
  }
}
