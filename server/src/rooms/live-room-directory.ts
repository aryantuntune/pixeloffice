import type { PlayerSnapshot, ToastPayload } from "@pixeloffice/shared";

export interface LiveRoomSnapshot {
  revision: number;
  players: readonly PlayerSnapshot[];
}

export interface ToastEnqueue {
  attempted: number;
  accepted: number;
}

export interface LiveRoomAdapter {
  /** Fresh, synchronous snapshot of welcomed humans and ambient actors. */
  officeSnapshot(): LiveRoomSnapshot;
  /** One attempt per currently eligible human, not delivery acknowledgement. */
  enqueueOfficeToast(toast: ToastPayload): ToastEnqueue;
}

interface Registration {
  adapter: LiveRoomAdapter;
  key: number;
}

export interface OfficeRosterRow {
  /** Process-local discriminator, never a session/identity credential. */
  roomKey: number;
  player: PlayerSnapshot;
}

/** One office in a single process, not a tenant directory or interprocess
 * transport. Holds only live adapters; all snapshots are transient. */
export class LiveRoomDirectory {
  private readonly live = new Map<LiveRoomAdapter, Registration>();
  private sequence = 0;

  register(adapter: LiveRoomAdapter): () => void {
    const entry = { adapter, key: ++this.sequence };
    this.live.set(adapter, entry);
    return () => {
      if (this.live.get(adapter) === entry) this.live.delete(adapter);
    };
  }

  /** Null denotes incomplete membership/geometry, never an empty office.
   * A retired registration cannot contribute rows, even if it retired
   * synchronously during a snapshot. New/replaced, unsampled registrations
   * make the result incomplete rather than silently omitted. */
  roster(revision: number): OfficeRosterRow[] | null {
    const snapshots = new Map<Registration, LiveRoomSnapshot>();
    for (const entry of [...this.live.values()]) {
      if (this.live.get(entry.adapter) !== entry) continue;
      try {
        const { revision, players } = entry.adapter.officeSnapshot();
        snapshots.set(entry, { revision, players: [...players] });
      } catch { /* A still-live failed adapter is incomplete. */ }
    }
    const rows: OfficeRosterRow[] = [];
    for (const entry of this.live.values()) {
      const snapshot = snapshots.get(entry);
      if (!snapshot || snapshot.revision !== revision) return null;
      for (const player of snapshot.players) rows.push({ roomKey: entry.key, player });
    }
    return rows;
  }

  private uniqueHuman(sessionId: string, revision: number): OfficeRosterRow | null {
    const matches = this.roster(revision)?.filter(row => row.player.sessionId === sessionId);
    return matches?.length === 1 && !matches[0].player.isNpc ? matches[0] : null;
  }

  /** For JWT-bound HR and future explicitly authorized private lookups. No
   * inference from names/account patterns; collisions and incomplete membership
   * fail closed. Callers must still authenticate and bind the subject. */
  human(sessionId: string, revision: number): PlayerSnapshot | null {
    return this.uniqueHuman(sessionId, revision)?.player ?? null;
  }

  /** The existing Calendar connect caller does not bind the acting account
   * yet. Retain its prior newest-room restriction until #120 rather than
   * expanding session-ID-only authority with this directory. */
  legacyCalendarHuman(sessionId: string, revision: number): PlayerSnapshot | null {
    const row = this.uniqueHuman(sessionId, revision);
    return row?.roomKey === this.sequence ? row.player : null;
  }

  /** Broadcast only once per current registration. A local failure cannot
   * prevent trying the other rooms. Never automatically retry. */
  enqueueToast(toast: ToastPayload): ToastEnqueue & { partial: boolean } {
    let attempted = 0, accepted = 0, failed = false;
    for (const entry of [...this.live.values()]) {
      if (this.live.get(entry.adapter) !== entry) continue;
      try {
        const result = entry.adapter.enqueueOfficeToast(toast);
        if (!Number.isSafeInteger(result.attempted) || !Number.isSafeInteger(result.accepted) ||
            result.accepted < 0 || result.attempted < result.accepted) {
          failed = true;
          continue;
        }
        attempted += result.attempted;
        accepted += result.accepted;
      } catch { failed = true; }
    }
    return { attempted, accepted, partial: failed || attempted !== accepted };
  }
}
