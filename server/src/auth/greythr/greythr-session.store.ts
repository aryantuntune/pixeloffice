import type { VerifiedSession } from "../jwt.service";

/** Private, verified login ownership. Stable employee identity alone is not authority. */
export interface GreytHrOwner {
  readonly userId: string;
  readonly loginId: string;
  readonly tenant: string;
  readonly expiresAt: number;
}

export function greytHrOwner(session: VerifiedSession, tenant: string): GreytHrOwner | undefined {
  const expiresAt = session.exp * 1000;
  if (!session.sub.startsWith("greythr:") || !session.hrLoginId || !tenant || session.hrTenant !== tenant ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return;
  return { userId: session.sub, loginId: session.hrLoginId, tenant, expiresAt };
}

export interface GreytHrBinding { readonly sessionId: string }
export type Attempt = object;
interface Slot {
  owner: GreytHrOwner;
  retired: boolean;
  binding?: GreytHrBinding;
  attempt?: Attempt;
}

export interface GreytHrSessionStore {
  reserveLogin(): Attempt | undefined;
  installLogin(owner: GreytHrOwner, attempt: Attempt, sessionId: string): boolean;
  beginReconnect(owner: GreytHrOwner): Attempt | undefined;
  completeReconnect(owner: GreytHrOwner, attempt: Attempt, sessionId: string): boolean;
  finish(attempt: Attempt): void;
  get(owner: GreytHrOwner): GreytHrBinding | null;
  deleteIfCurrent(owner: GreytHrOwner, expected: GreytHrBinding): void;
  retire(owner: GreytHrOwner): void;
  prune(): void;
}

function equal(a: GreytHrOwner, b: GreytHrOwner): boolean {
  return a.userId === b.userId && a.loginId === b.loginId && a.tenant === b.tenant && a.expiresAt === b.expiresAt;
}

export class InMemoryGreytHrSessionStore implements GreytHrSessionStore {
  private readonly slots = new Map<string, Slot>();
  private readonly initial = new Set<Attempt>();
  private readonly reconnects = new Map<Attempt, Slot>();
  // At capacity an unknown post-restart logout cannot get an individual
  // retirement marker. Refuse unknown owners until that token expires.
  private denyUnknownUntil = 0;

  constructor(private readonly now = Date.now, private readonly capacity = 4096, private readonly workLimit = 64) {}

  private valid(owner: GreytHrOwner): boolean { return owner.expiresAt > this.now(); }
  private expire(id: string, slot: Slot): void {
    slot.retired = true;
    slot.binding = undefined;
    slot.attempt = undefined;
    this.slots.delete(id);
  }
  prune(): void {
    for (const [id, slot] of this.slots) if (!this.valid(slot.owner)) this.expire(id, slot);
  }
  private room(): boolean {
    this.prune();
    return this.slots.size + this.initial.size < this.capacity;
  }
  private permitsWork(): boolean { return this.initial.size + this.reconnects.size < this.workLimit; }
  private slot(owner: GreytHrOwner, create = false): Slot | undefined {
    if (!this.valid(owner)) {
      const slot = this.slots.get(owner.loginId);
      if (slot && equal(slot.owner, owner)) this.expire(owner.loginId, slot);
      return;
    }
    const previous = this.slots.get(owner.loginId);
    if (previous) return equal(previous.owner, owner) ? previous : undefined;
    if (!create || this.now() < this.denyUnknownUntil || !this.room()) return;
    const slot = { owner: { ...owner }, retired: false };
    this.slots.set(owner.loginId, slot);
    return slot;
  }
  reserveLogin(): Attempt | undefined {
    if (!this.permitsWork() || !this.room()) return;
    const attempt = {};
    this.initial.add(attempt);
    return attempt;
  }
  installLogin(owner: GreytHrOwner, attempt: Attempt, sessionId: string): boolean {
    if (!this.initial.has(attempt) || !this.valid(owner) || this.slots.has(owner.loginId) || !sessionId) return false;
    this.initial.delete(attempt);
    this.slots.set(owner.loginId, { owner: { ...owner }, retired: false, binding: Object.freeze({ sessionId }) });
    return true;
  }
  beginReconnect(owner: GreytHrOwner): Attempt | undefined {
    if (!this.permitsWork()) return;
    const slot = this.slot(owner, true);
    if (!slot || slot.retired) return;
    const attempt = {};
    slot.attempt = attempt;
    this.reconnects.set(attempt, slot);
    return attempt;
  }
  completeReconnect(owner: GreytHrOwner, attempt: Attempt, sessionId: string): boolean {
    const slot = this.slot(owner);
    if (!slot || slot.retired || slot.attempt !== attempt || this.reconnects.get(attempt) !== slot || !sessionId) return false;
    slot.binding = Object.freeze({ sessionId });
    slot.attempt = undefined;
    return true;
  }
  finish(attempt: Attempt): void {
    this.initial.delete(attempt);
    const slot = this.reconnects.get(attempt);
    if (slot?.attempt === attempt) slot.attempt = undefined;
    this.reconnects.delete(attempt);
  }
  get(owner: GreytHrOwner): GreytHrBinding | null {
    const slot = this.slot(owner);
    return !slot || slot.retired ? null : slot.binding ?? null;
  }
  deleteIfCurrent(owner: GreytHrOwner, expected: GreytHrBinding): void {
    const slot = this.slot(owner);
    if (slot?.binding === expected) slot.binding = undefined;
  }
  retire(owner: GreytHrOwner): void {
    if (!this.valid(owner)) return;
    const slot = this.slot(owner, true);
    if (!slot) {
      this.denyUnknownUntil = Math.max(this.denyUnknownUntil, owner.expiresAt);
      return;
    }
    slot.retired = true;
    slot.binding = undefined;
    slot.attempt = undefined;
  }
}
