import type { AvatarId, Department } from "@pixeloffice/shared";
import type { QueryResultRow } from "pg";
import {
  invitationEmail, validateSignIn, type DisplayProfile, type SignInAddress, type StoredUser, type UserProfile, type UserRepository,
} from "./user.repository";

/** Both the production pool and a transaction-bound test client implement this. */
export interface UserQueries {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string, params?: readonly unknown[],
  ): Promise<{ rows: R[] }>;
}

interface UserRow {
  id: string;
  email: string | null;
  display_name: string;
  department: Department;
  avatar_id: AvatarId;
}

export class PostgresUserRepository implements UserRepository {
  private readonly columns: string;

  constructor(private readonly db: UserQueries, readonly supportsIndependentIdentities: boolean) {
    // A legacy address has no attestation. Even migrated rows remain unavailable
    // until a fresh verified sign-in. Never surface a raw historical address.
    const contact = supportsIndependentIdentities
      ? "CASE WHEN invitation_revision > 0 THEN email END" : "NULL::text";
    this.columns = `id, ${contact} AS email, display_name, department, avatar_id`;
  }

  async beginSignIn(): Promise<bigint | null> {
    if (!this.supportsIndependentIdentities) return null;
    // One DB-wide, non-cycling counter, CACHE 1. Gaps are expected on failure.
    const { rows } = await this.db.query<{ revision: string }>(
      "SELECT pg_catalog.nextval('users_invitation_revision_seq'::pg_catalog.regclass)::text AS revision",
    );
    return BigInt(rows[0].revision);
  }

  async getOrInitialize(defaults: UserProfile): Promise<StoredUser> {
    const { rows } = await this.db.query<UserRow>(
      `INSERT INTO users (id, display_name, department, avatar_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING
       RETURNING ${this.columns}`,
      [defaults.id, defaults.name, defaults.department, defaults.avatarId],
    );
    if (rows[0]) return rowToUser(rows[0]);
    // A conflicting insert can commit after the INSERT's snapshot. A fresh
    // statement sees that winner without touching its display fields or timestamp.
    const existing = await this.findById(defaults.id);
    if (!existing) throw new Error("Profile unavailable after initialization");
    return existing;
  }

  async save(profile: UserProfile, changes: Partial<DisplayProfile> = profile): Promise<StoredUser> {
    const { rows } = await this.db.query<UserRow>(
      `INSERT INTO users (id, display_name, department, avatar_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         display_name = COALESCE($5, users.display_name),
         department   = COALESCE($6, users.department),
         avatar_id    = COALESCE($7, users.avatar_id),
         updated_at   = now()
       RETURNING ${this.columns}`,
      [profile.id, profile.name, profile.department, profile.avatarId,
        changes.name ?? null, changes.department ?? null, changes.avatarId ?? null],
    );
    return rowToUser(rows[0]);
  }

  async saveIdentity(profile: UserProfile, address: SignInAddress): Promise<StoredUser | null> {
    if (!this.supportsIndependentIdentities) {
      if (address.revision !== null) throw new Error("Identity storage changed");
      return this.getOrInitialize(profile);
    }
    validateSignIn(address);
    // The conflict branch keeps any simultaneous profile edit. A newer clear
    // fences a late set too, so a departed address cannot reappear.
    const { rows } = await this.db.query<UserRow>(
      `INSERT INTO users (id, display_name, department, avatar_id, email, invitation_revision)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         email = EXCLUDED.email, invitation_revision = EXCLUDED.invitation_revision, updated_at = now()
       WHERE users.invitation_revision IS NULL OR users.invitation_revision < EXCLUDED.invitation_revision
       RETURNING ${this.columns}`,
      [profile.id, profile.name, profile.department, profile.avatarId, address.email, address.revision.toString()],
    );
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async invitationAddresses(ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const addresses = new Map<string, string>();
    if (!this.supportsIndependentIdentities || !ids.length) return addresses;
    // One SELECT, one MVCC snapshot, including the organizer.
    const { rows } = await this.db.query<{ id: string; email: string }>(
      `SELECT id, email FROM users
        WHERE id = ANY($1::text[]) AND invitation_revision > 0 AND email IS NOT NULL`, [ids],
    );
    for (const row of rows) {
      const email = invitationEmail(row.email);
      if (email) addresses.set(row.id, email);
    }
    return addresses;
  }

  async findById(id: string): Promise<StoredUser | null> {
    const { rows } = await this.db.query<UserRow>(
      `SELECT ${this.columns} FROM users WHERE id = $1`, [id],
    );
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async all(): Promise<StoredUser[]> {
    const { rows } = await this.db.query<UserRow>(`SELECT ${this.columns} FROM users ORDER BY display_name ASC`);
    return rows.map(rowToUser);
  }
}

function rowToUser(row: UserRow): StoredUser {
  const email = invitationEmail(row.email);
  return { id: row.id, name: row.display_name, department: row.department, avatarId: row.avatar_id,
    ...(email ? { email } : {}) };
}
