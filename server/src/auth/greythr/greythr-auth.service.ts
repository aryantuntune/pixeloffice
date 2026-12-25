// Orchestrates a greytHR sign-in: authenticate via the ESS client, map the
// department, upsert the user, and mint a PixelOffice JWT. Tracks the greytHR
// connection privately for one signed-in office session.

import { randomBytes } from "node:crypto";
import { greytHrTenant } from "./greythr-auth.config";
import { AVATAR_IDS, type AvatarId, type Department } from "@pixeloffice/shared";
import type { JwtService, Role } from "../jwt.service";
import type { StoredUser, UserRepository } from "../../repositories/user.repository";
import type { RolePolicy } from "../rbac";
import { mapGreytHrDepartment } from "./department-map";
import {
  GreytHrEssError,
  type GreytHrAccount,
  type GreytHrEssClient,
  type GreytHrLoginInput,
} from "../../integrations/greythr/greythr-ess.client";
import {
  InMemoryGreytHrSessionStore, greytHrOwner, type GreytHrOwner, type Attempt,
  type GreytHrSessionStore,
} from "./greythr-session.store";

/** Identity + display fields returned to the client after a greytHR login. */
export interface GreytHrLoginProfile {
  /** Stable PixelOffice user id ("greythr:<employeeNo>"). */
  userId: string;
  name: string;
  /** Office department the avatar is routed to (mapped + fallback-resolved). */
  department: Department;
  email: string;
  employeeNo: string | null;
  designation: string | null;
  reportingManager: string | null;
  isManager: boolean;
  /** Default avatar derived from the stable id (the client may override it). */
  defaultAvatarId: AvatarId;
  /** Whether the greytHR department mapped cleanly (false = used the default). */
  departmentMapped: boolean;
}

export interface GreytHrLoginOutput {
  /** PixelOffice JWT — the client stores it and joins the room with it. */
  token: string;
  profile: GreytHrLoginProfile;
}

export interface GreytHrAuthServiceOptions {
  client: GreytHrEssClient;
  jwt: JwtService;
  users: UserRepository;
  roles: RolePolicy;
  /** Department used when the greytHR label does not map onto DEPARTMENTS. */
  defaultDepartment: Department;
  /** Lower-cased allowed email domains; empty = no restriction (parity with OAuth). */
  allowedEmailDomains?: Set<string>;
  /** Per-login greytHR session store (shared with the attendance adapter). */
  sessions?: GreytHrSessionStore;
}

/** Login refused; carries an HTTP status for the route to return. */
export class GreytHrAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GreytHrAuthError";
  }
}

/** Deterministic avatar pick from a stable id (greytHR carries no avatar). */
function avatarForId(id: string): AvatarId {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return AVATAR_IDS[hash % AVATAR_IDS.length];
}

function emailDomainAllowed(email: string, allowed: Set<string>): boolean {
  if (allowed.size === 0) return true;
  const at = email.lastIndexOf("@");
  if (at === -1) return false;
  return allowed.has(email.slice(at + 1).toLowerCase());
}

export class GreytHrAuthService {
  private readonly sessions: GreytHrSessionStore;

  constructor(private readonly opts: GreytHrAuthServiceOptions) {
    this.sessions = opts.sessions ?? new InMemoryGreytHrSessionStore();
  }

  async loginWithCredentials(input: GreytHrLoginInput, signal?: AbortSignal): Promise<GreytHrLoginOutput> {
    const tenant = greytHrTenant(input.subdomain);
    if (!tenant) throw new GreytHrAuthError("greytHR tenant is not configured.", 503);
    const attempt = this.sessions.reserveLogin();
    if (!attempt) throw new GreytHrAuthError("greytHR sign-in is busy. Please try again.", 503);
    try {
      const revision = await this.opts.users.beginSignIn();
      this.active(signal);
      const { sessionId, account } = await this.guard(() => this.opts.client.login({ ...input, subdomain: tenant }));
      this.active(signal);
      return await this.finalizeAndTrack(account, sessionId, revision, tenant, attempt, signal);
    } finally { this.sessions.finish(attempt); }
  }

  /** A refresh is not an identity write. Install only for the live initiating owner. */
  async reconnect(owner: GreytHrOwner, input: GreytHrLoginInput, signal?: AbortSignal): Promise<void> {
    if (owner.tenant !== input.subdomain) throw new GreytHrAuthError("Sign in again to reconnect.", 403);
    const attempt = this.sessions.beginReconnect(owner);
    if (!attempt) throw new GreytHrAuthError("Cannot reconnect this sign-in. Sign in again or retry later.", 409);
    try {
      this.active(signal);
      const { sessionId, account } = await this.guard(() => this.opts.client.login(input));
      this.active(signal);
      const { employeeNo } = this.accountIdentity(account);
      if (owner.userId !== `greythr:${employeeNo}`) {
        throw new GreytHrAuthError("Those credentials belong to a different greytHR account.", 403);
      }
      if (!this.sessions.completeReconnect(owner, attempt, sessionId)) {
        throw new GreytHrAuthError("Reconnect superseded. Please sign in again or retry.", 409);
      }
    } finally { this.sessions.finish(attempt); }
  }

  /** Retire locally. The proxy does not guarantee unique revocation handles:
   * never revoke a possibly shared provider session. */
  logout(owner: GreytHrOwner): void { this.sessions.retire(owner); }

  private active(signal?: AbortSignal): void {
    if (signal?.aborted) throw new GreytHrAuthError("Sign-in interrupted. Please try again.", 409);
  }

  /** Run a greytHR call and translate its typed errors into auth errors. */
  private async guard<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof GreytHrEssError) {
        throw new GreytHrAuthError(this.publicMessage(err), this.statusFor(err));
      }
      throw new GreytHrAuthError("greytHR sign-in failed", 502);
    }
  }

  /** Map the account onto an identity + JWT, then remember the greytHR session. */
  private async finalizeAndTrack(
    account: GreytHrAccount,
    sessionId: string,
    revision: bigint | null, tenant: string, attempt: Attempt, signal?: AbortSignal,
  ): Promise<GreytHrLoginOutput> {
    const out = await this.finalize(account, revision, tenant);
    this.active(signal);
    const owner = greytHrOwner(this.opts.jwt.verify(out.token), tenant);
    if (!owner || !this.sessions.installLogin(owner, attempt, sessionId)) {
      throw new GreytHrAuthError("Sign-in unavailable. Please try again.", 503);
    }
    return out;
  }

  private accountIdentity(account: GreytHrAccount) {
    const employeeNo = account.employeeNo ?? (account.loginId ?? null);
    if (!employeeNo) {
      throw new GreytHrAuthError("greytHR account is missing an employee id", 502);
    }
    const name = account.name?.trim() || employeeNo;
    const email = account.email ?? "";

    if (
      email &&
      this.opts.allowedEmailDomains &&
      !emailDomainAllowed(email, this.opts.allowedEmailDomains)
    ) {
      throw new GreytHrAuthError("This email domain is not allowed to sign in", 403);
    }

    return { employeeNo, name, email };
  }

  private async finalize(account: GreytHrAccount, revision: bigint | null, tenant: string): Promise<GreytHrLoginOutput> {
    const { employeeNo, name, email } = this.accountIdentity(account);
    const mapped = mapGreytHrDepartment(account.department);
    const department: Department = mapped ?? this.opts.defaultDepartment;

    const userId = `greythr:${employeeNo}`;
    const defaultAvatarId = avatarForId(userId);

    const user: StoredUser = {
      id: userId,
      name: name.slice(0, 24),
      department,
      avatarId: defaultAvatarId,
    };
    // The ESS profile carries a contact hint, without mailbox verification.
    if (!await this.opts.users.saveIdentity(user, { revision, email: null })) {
      throw new GreytHrAuthError("Sign-in superseded. Please try again.", 409);
    }

    const role: Role = this.opts.roles.greytHr(email, account.isManager === true);

    // department is signed as the initial value; the client may override it.
    const token = this.opts.jwt.sign({
      sub: userId,
      email,
      name: user.name,
      role,
      department,
      hrTenant: tenant, hrLoginId: randomBytes(32).toString("base64url"),
    });

    return {
      token,
      profile: {
        userId,
        name: user.name,
        department,
        email,
        employeeNo,
        designation: account.designation,
        reportingManager: account.reportingManager,
        isManager: account.isManager,
        defaultAvatarId,
        departmentMapped: mapped !== null,
      },
    };
  }

  private statusFor(err: GreytHrEssError): number {
    switch (err.kind) {
      case "credentials":
      case "unauthorized":
        return 401;
      case "bad_request":
        return 400;
      case "timeout":
      case "network":
        return 504;
      default:
        return 502;
    }
  }

  /** Keep upstream/internal detail out of the client-facing message. */
  private publicMessage(err: GreytHrEssError): string {
    switch (err.kind) {
      case "credentials":
        return "Invalid greytHR Employee No or password.";
      case "bad_request":
        return "Check your greytHR login details.";
      case "timeout":
      case "network":
        return "Could not reach greytHR. Please try again.";
      default:
        return "greytHR sign-in failed. Please try again.";
    }
  }
}
