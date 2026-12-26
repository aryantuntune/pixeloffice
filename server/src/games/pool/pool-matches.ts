import {
  POOL_AI_SESSION_ID, type ActiveGame, type GameInputPayload, type GamePlayer, type JoinGamePayload,
  type PoolShotInput, type PoolState,
} from "@pixeloffice/shared";
import type { Defer, PendingTurn, PoolOpponent } from "./pool-opponent";
import { parsePoolShot, playPoolShot, preparePoolState } from "./pool-shot";
import { joinPool, leavePool, rematchPool, type PoolLifecycleResult } from "./pool-table";

/** A trusted station, resolved by the office before asking for a seat. */
export interface PoolStation { id: string; type: "pool" }

export interface PoolUpdate {
  game: ActiveGame;
  lock: string[];
  unlock: string[];
}

// Only the caller's accepted command counts. A published update can also
// come from a bot, or retain both players when just one asked for a rematch.
type CommandResult = "accepted" | undefined;

export interface PoolMatches {
  occupied(): Iterable<ActiveGame>;
  seat(sessionId: string): string | undefined;
  join(station: PoolStation, player: GamePlayer, choice: Pick<JoinGamePayload, "mode" | "turnId">,
    now: number): "joined" | "full" | "ignored";
  leave(sessionId: string, id: string): CommandResult;
  input(sessionId: string, command: GameInputPayload, now: number): CommandResult | "invalid-placement";
  dispose(): void;
}

type Publish = (update: PoolUpdate) => void;

export interface PoolGames {
  starter(id: string): PoolStation | undefined;
  create(wait: Defer, publish: Publish): PoolMatches;
}

export class OfficePoolGames implements PoolGames {
  constructor(private readonly opponent: PoolOpponent) {}

  // Keep the public alias until the published station index resolves joins.
  starter(id: string): PoolStation | undefined {
    return id === "lounge:pool" ? { id, type: "pool" } : undefined;
  }

  create(wait: Defer, publish: Publish): PoolMatches {
    return new RoomPools(this.opponent, wait, publish);
  }
}

interface Table {
  game: ActiveGame;
  seed: number;
  pending?: PendingTurn;
}

function newTable(id: string): Table {
  return {
    game: {
      id, type: "pool", player1: null, player2: null, score1: 0, score2: 0,
      winnerSessionId: null, state: null, status: "idle",
    },
    seed: 0,
  };
}

// Other tables' turns, leave/rejoin order and bot callbacks cannot consume
// this rack's random stream. The turn fence below is independent of the seed.
function rackSeed(id: string, now: number): number {
  let seed = now | 0;
  for (let i = 0; i < id.length; i++) seed = Math.imul(seed, 31) + id.charCodeAt(i);
  return seed | 0;
}

function cancel(table: Table): void {
  const pending = table.pending;
  table.pending = undefined;
  pending?.clear();
}

class RoomPools implements PoolMatches {
  private readonly tables = new Map<string, Table>();
  private readonly seats = new Map<string, string>();
  private disposed = false;
  // Do not reuse a turn token when the same station is vacated and reopened.
  private turn = 0;

  constructor(
    private readonly opponent: PoolOpponent,
    private readonly wait: Defer,
    private readonly publish: Publish,
  ) {}

  *occupied() {
    for (const table of this.tables.values()) yield table.game;
  }

  seat(sessionId: string) { return this.seats.get(sessionId); }

  join({ id }: PoolStation, player: GamePlayer, { mode, turnId }: Pick<JoinGamePayload, "mode" | "turnId">,
    now: number): "joined" | "full" | "ignored" {
    const existing = this.tables.get(id);
    const seat = this.seat(player.sessionId);
    if (this.disposed || (seat !== undefined && seat !== id) ||
        (turnId !== undefined && turnId !== existing?.game.turnId)) return "ignored";

    const table = existing ?? newTable(id);
    const result = joinPool(table.game, player, mode);
    if (result.spectator) return "full";
    if (!result.broadcast) return "ignored";
    this.tables.set(id, table);
    this.transition(table, result, now);
    return "joined";
  }

  leave(sessionId: string, id: string): CommandResult {
    const table = this.tables.get(id);
    if (!table || this.seat(sessionId) !== id) return;
    return this.transition(table, leavePool(table.game, sessionId));
  }

  input(sessionId: string, { gameId, turnId, input }: GameInputPayload, now: number): CommandResult | "invalid-placement" {
    const table = this.tables.get(gameId);
    if (!table || this.seat(sessionId) !== gameId || !input || typeof input !== "object" ||
        Array.isArray(input)) return;
    const { game } = table;
    if (turnId !== undefined && turnId !== game.turnId) return;
    if (input.rematch === true) {
      return this.transition(table, rematchPool(game, sessionId), now);
    }

    const state = game.state as PoolState | null;
    if (game.status !== "playing" || !state || state.animating || state.currentTurn !== sessionId) return;
    const shot = parsePoolShot(input);
    if (!shot) return;
    const prepared = preparePoolState(state, input);
    if (!prepared) return "invalid-placement";
    this.shoot(table, sessionId, shot, prepared);
    return "accepted";
  }

  dispose(): void {
    this.disposed = true;
    for (const table of this.tables.values()) cancel(table);
    this.tables.clear();
    this.seats.clear();
  }

  private transition(table: Table, result: PoolLifecycleResult, now?: number): CommandResult {
    // A rejected leave or rematch must never cancel a real player's bot turn.
    if (!result.broadcast) return;
    const { game } = table;
    cancel(table);
    for (const sid of result.lock) this.seats.set(sid, game.id);
    for (const sid of result.unlock) this.seats.delete(sid);
    if (game.status === "idle") this.tables.delete(game.id);
    if (game.status === "playing" && now !== undefined) table.seed = rackSeed(game.id, now);
    game.turnId = ++this.turn;
    this.publish({ game, lock: result.lock, unlock: result.unlock });
    return "accepted";
  }

  private shoot(table: Table, shooter: string, shot: PoolShotInput, prepared: PoolState): void {
    const { game } = table;
    const trajectory = playPoolShot(game, shooter, shot, prepared);
    game.turnId = ++this.turn;
    const state = game.state as PoolState;
    if (game.status === "playing" && game.vsAi && state.currentTurn === POOL_AI_SESSION_ID) {
      this.planTurn(table, state);
    }
    // Keep only the resting rack. The trajectory belongs to this delivery.
    this.publish({ game: { ...game, state: { ...state, trajectory } }, lock: [], unlock: [] });
  }

  private planTurn(table: Table, state: PoolState): void {
    // Keep the original state as the turn fence. Plan and execute against
    // exactly the same cue position, even when the head spot is occupied.
    const prepared = preparePoolState(state);
    if (!prepared) return;
    const { game } = table;
    const turn = game.turnId;
    const seed = (table.seed + 0x9e3779b1) | 0;
    const pending = this.opponent.plan(prepared, seed, this.wait, shot => {
      if (this.disposed || this.tables.get(game.id) !== table || table.pending !== pending) return;
      table.pending = undefined;
      if (game.turnId !== turn || game.state !== state || game.status !== "playing" ||
          !game.vsAi || game.player2?.sessionId !== POOL_AI_SESSION_ID ||
          state.currentTurn !== POOL_AI_SESSION_ID) return;
      table.seed = seed;
      this.shoot(table, POOL_AI_SESSION_ID, shot, prepared);
    });
    table.pending = pending;
  }
}
