// A binding is a particular installation of a provider session, not just its
// opaque value: a reconnect may receive the same provider session ID again.
export interface GreytHrBinding {
  readonly sessionId: string;
}

export interface GreytHrSessionStore {
  set(userId: string, sessionId: string): void;
  /** The same handle until the binding is retired/replaced, even for the same session ID. */
  get(userId: string): GreytHrBinding | null;
  /** Retire only the binding which the caller actually observed. */
  deleteIfCurrent(userId: string, expected: GreytHrBinding): void;
}

export class InMemoryGreytHrSessionStore implements GreytHrSessionStore {
  private readonly sessions = new Map<string, GreytHrBinding>();

  set(userId: string, sessionId: string): void {
    this.sessions.set(userId, Object.freeze({ sessionId }));
  }

  get(userId: string): GreytHrBinding | null {
    return this.sessions.get(userId) ?? null;
  }

  deleteIfCurrent(userId: string, expected: GreytHrBinding): void {
    if (this.sessions.get(userId) === expected) this.sessions.delete(userId);
  }
}
