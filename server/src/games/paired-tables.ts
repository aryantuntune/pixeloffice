import {
  POOL_AI_SESSION_ID, type ActiveGame, type GameInputPayload, type GamePlayer, type GameType, type WindowWeaveState,
} from "@pixeloffice/shared";
import { playBoard, startBoard } from "./board-match";
import { Court } from "./pong/court";
import { makePrng, type Prng } from "./pool/prng";
import { makeWindowPuzzle, playWindowWeave } from "./window-weave";

type PairedType = Exclude<GameType, "pool">;
export interface PairedStation { id: string; type: PairedType }

// The match seed uses the wall-clock start. Only elapsed time drives play.
interface TableStart { wallMs: number; elapsedMs: number }

export interface TableChange {
  game: ActiveGame;
  entered?: string;
  left?: string;
}

export interface PairedTables {
  occupied(): IterableIterator<ActiveGame>;
  playingPong(): boolean;
  seat(sessionId: string): string | undefined;
  join(station: PairedStation, player: GamePlayer, start: TableStart): TableChange | null;
  leave(sessionId: string, id: string): TableChange | null;
  /** Null means no action. A paddle change is accepted before its next frame. */
  input(sessionId: string, payload: GameInputPayload, budget?: "control" | "release"): { update?: TableChange } | null;
  tick(elapsedMs: number): TableChange[];
  clear(): void;
}

export interface TableGames {
  create(): PairedTables;
  starter(id: string): PairedStation | undefined;
}

// Keep the current public entry points until a published station supplies
// the exact identity and kind. Never create a table from client input alone.
const starters = new Map<string, PairedType>([
  ["lounge:ping-pong", "ping-pong"],
  ["lounge:tic-tac-toe", "tic-tac-toe"],
  ["lounge:connect-four", "connect-four"],
]);

export class OfficeTableGames implements TableGames {
  create(): PairedTables { return new RoomTables(); }
  starter(id: string): PairedStation | undefined {
    const type = starters.get(id);
    return type && { id, type };
  }
}

// Each station has its own stream. Another table's turns and frames cannot
// consume this match's serves or puzzles.
function stationRandom(id: string, wallMs: number) {
  let seed = wallMs | 0;
  for (let i = 0; i < id.length; i++) seed = Math.imul(seed, 31) + id.charCodeAt(i);
  return makePrng(seed);
}

class RoomTables implements PairedTables {
  private readonly games = new Map<string, ActiveGame>();
  private readonly seats = new Map<string, string>();
  private readonly courts = new Map<string, Court>();
  private readonly puzzles = new Map<string, Prng>();
  private generation = 0;

  occupied() { return this.games.values(); }
  playingPong() { return this.courts.size > 0; }
  seat(sessionId: string) { return this.seats.get(sessionId); }

  join({ id, type }: PairedStation, player: GamePlayer, start: TableStart): TableChange | null {
    const sid = player.sessionId;
    if (sid === POOL_AI_SESSION_ID || this.seats.has(sid)) return null;
    if (type !== "ping-pong" && type !== "tic-tac-toe" && type !== "connect-four" && type !== "window-weave") return null;
    let game = this.games.get(id);
    if (!game) {
      game = {
        id, type, player1: player, player2: null, score1: 0, score2: 0,
        state: null, status: "waiting", winnerSessionId: null,
      };
      this.games.set(id, game);
    } else {
      if (game.type !== type || game.status !== "waiting" || game.player2) return null;
      game.player2 = player;
      game.status = "playing";
      if (type === "ping-pong") {
        this.courts.set(id, new Court(game, start.elapsedMs, stationRandom(id, start.wallMs)));
      } else if (type === "window-weave") {
        const random = stationRandom(id, start.wallMs);
        this.puzzles.set(id, random);
        game.state = makeWindowPuzzle(random).state;
      } else startBoard(game);
    }
    this.seats.set(sid, id);
    game.turnId = ++this.generation;
    return { game, entered: sid };
  }

  leave(sessionId: string, id: string): TableChange | null {
    if (typeof id !== "string" || this.seats.get(sessionId) !== id) return null;
    const game = this.games.get(id)!;
    this.seats.delete(sessionId);
    this.courts.delete(id);
    this.puzzles.delete(id);
    if (game.player1?.sessionId === sessionId) game.player1 = game.player2;
    game.player2 = null;
    game.state = null;
    game.score1 = game.score2 = 0;
    game.winnerSessionId = null;
    game.turnId = ++this.generation;
    game.status = game.player1 ? "waiting" : "idle";
    if (!game.player1) this.games.delete(id);
    return { game, left: sessionId };
  }

  input(sessionId: string, { gameId, input, turnId }: GameInputPayload, budget: "control" | "release" = "control") {
    if (typeof gameId !== "string" || this.seats.get(sessionId) !== gameId) return null;
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const game = this.games.get(gameId)!;
    if (turnId !== undefined && turnId !== game.turnId) return null;
    // A paid direction authorizes at most one stop, even if the last token
    // went to the key-down. Repeated stops are inert. Never admit a board move.
    if (budget === "release" && (game.type !== "ping-pong" || input.dir !== "stop")) return null;
    if (game.type === "window-weave") {
      const random = this.puzzles.get(gameId);
      if (!random || !game.state || turnId === undefined) return null;
      const role = game.player1?.sessionId === sessionId ? "rows" : "columns";
      const state = playWindowWeave(game.state as WindowWeaveState, role, input, random);
      if (!state) return null;
      game.state = state;
      game.status = state.turn === null ? "gameover" : "playing";
      // Both seats may vote on the same completed puzzle concurrently.
      // The first vote is idempotent for that seat. The restart retires it.
      if (!state.restartVote) game.turnId = ++this.generation;
      return { update: { game } };
    }
    if (game.status !== "playing") return null;
    if (game.type === "ping-pong") {
      const moved = this.courts.get(gameId)!.move(game.player1!.sessionId === sessionId ? 1 : 2, input.dir);
      return moved ? {} : null; // the room clock coalesces paddle updates
    }
    if (!playBoard(game, sessionId, input)) return null;
    game.turnId = ++this.generation;
    return { update: { game } };
  }

  tick(elapsedMs: number): TableChange[] {
    const updates: TableChange[] = [];
    for (const [id, court] of this.courts) {
      if (!court.step(elapsedMs)) continue;
      const game = court.game;
      if (game.status === "gameover") {
        this.courts.delete(id);
        game.turnId = ++this.generation;
      }
      updates.push({ game });
    }
    return updates;
  }

  clear() {
    this.seats.clear();
    this.games.clear();
    this.courts.clear();
    this.puzzles.clear();
  }
}
