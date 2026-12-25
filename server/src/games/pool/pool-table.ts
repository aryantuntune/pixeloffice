// ---------------------------------------------------------------------------
// Pool TABLE lifecycle (framework-free, pure decisions over a plain ActiveGame).
//
// The room owns the live ActiveGame object, presence locking, and broadcasting;
// it delegates the seat/rematch/leave DECISIONS here so the lifecycle is testable
// without Colyseus. Each function mutates the passed game in place (the room
// already treats `games.get(id)` as a mutable record) and returns a small result
// describing side effects the room must perform (lock/unlock presence, broadcast).
//
// Seating contract:
//   - First human -> seat 1 (player1). Group mode by default (status "waiting").
//   - "ai" from an empty table or the sole occupant -> bot in seat 2, play starts.
//   - Second HUMAN at a group (non-AI) table -> seat 2, play starts (re-rack).
//   - A human joining a SOLO-vs-AI table where the original human is the ONLY real
//     player MAY take over the AI seat (converting to a two-human game) so a human
//     is never wrongly stuck as a spectator while a real seat is effectively free.
//   - Otherwise (both seats are humans) -> spectator (no seat).
// ---------------------------------------------------------------------------

import {
  POOL_AI_SESSION_ID,
  type ActiveGame,
  type GamePlayer,
  type PoolState,
} from "@pixeloffice/shared";
import { freshPoolState } from "./pool-setup";

const POOL_AI_PLAYER: GamePlayer = {
  sessionId: POOL_AI_SESSION_ID,
  name: "Pool Bot",
  avatarId: "slate",
};

/** What the room must do after a lifecycle decision. */
export interface PoolLifecycleResult {
  /** The sessionId became a seated human and must be locked into FOCUS. */
  lock: string[];
  /** The sessionId left a seat and its FOCUS lock must be released. */
  unlock: string[];
  /** Broadcast the (mutated) game's GAME_UPDATE to everyone. */
  broadcast: boolean;
  /** Send the current game only to this sessionId (spectator catch-up). */
  spectator?: string;
}

function empty(): PoolLifecycleResult {
  return { lock: [], unlock: [], broadcast: false };
}

/** Re-rack a pool game with the current seats; player1 always breaks. */
export function rackPool(game: ActiveGame): void {
  game.winnerSessionId = null;
  game.score1 = 0;
  game.score2 = 0;
  game.state = freshPoolState(game.player1!.sessionId);
  game.status = "playing";
}

/**
 * Seat a joining human at a pool table. Mutates `game`; returns the side effects.
 */
export function joinPool(
  game: ActiveGame,
  player: GamePlayer,
  mode: "ai" | "group" | undefined,
): PoolLifecycleResult {
  const result = empty();
  const sid = player.sessionId;

  if (sid === POOL_AI_SESSION_ID || (mode !== undefined && mode !== "group" && mode !== "ai")) return result;
  const host = game.player1 ?? game.player2;
  const full = !!game.player1 && !!game.player2;

  if (mode === "ai") {
    // An explicit solo request never displaces a human or silently starts a group.
    if (full || (host && (host.sessionId !== sid ||
        (game.status !== "waiting" && game.status !== "gameover")))) return result;
    if (!host) result.lock.push(sid);
    game.player1 = host ?? player;
    game.player2 = { ...POOL_AI_PLAYER };
    game.vsAi = true;
    rackPool(game);
  } else if (!host) {
    game.player1 = player;
    game.vsAi = false;
    game.status = "waiting";
    result.lock.push(sid);
  } else {
    if (game.player1?.sessionId === sid || game.player2?.sessionId === sid) return result;
    if (full && !(game.vsAi && game.player2?.sessionId === POOL_AI_SESSION_ID)) {
      result.spectator = sid;
      return result;
    }
    // A forfeit may leave the winner in either seat. Keep their result until
    // this explicit join, then let them break the new rack.
    game.player1 = host;
    game.player2 = player;
    game.vsAi = false;
    result.lock.push(sid);
    rackPool(game);
  }
  result.broadcast = true;
  return result;
}

/**
 * Rematch / "Play again": valid only when the game is OVER and the requester is a
 * seated human, with BOTH seats filled. Re-racks the SAME seats and re-breaks.
 * Returns broadcast=false (no-op) when the request is not allowed.
 */
export function rematchPool(game: ActiveGame, sessionId: string): PoolLifecycleResult {
  const result = empty();
  if (sessionId === POOL_AI_SESSION_ID || game.status !== "gameover") return result;
  const isP1 = game.player1?.sessionId === sessionId;
  const isP2 = game.player2?.sessionId === sessionId;
  if (!isP1 && !isP2) return result;
  if (!game.player1 || !game.player2) return result;

  if (game.player1.sessionId !== POOL_AI_SESSION_ID) result.lock.push(game.player1.sessionId);
  if (game.player2.sessionId !== POOL_AI_SESSION_ID) result.lock.push(game.player2.sessionId);

  rackPool(game);
  result.broadcast = true;
  return result;
}

/**
 * A player leaves/forfeits a pool table. Frees their seat and normalizes the
 * table so it is NEVER left in a locked terminal state:
 *   - solo-vs-AI, the lone human leaves -> drop the AI seat, table goes idle.
 *   - two humans mid-game -> the remaining human wins by forfeit (gameover).
 *   - otherwise -> collapse to idle when empty, else keep the lone human waiting,
 *     always dropping any leftover AI seat so a new human can take seat 2.
 */
export function leavePool(game: ActiveGame, sessionId: string): PoolLifecycleResult {
  const result = empty();

  if (sessionId === POOL_AI_SESSION_ID) return result;
  if (game.player1?.sessionId === sessionId) game.player1 = null;
  else if (game.player2?.sessionId === sessionId) game.player2 = null;
  else return result;

  result.unlock.push(sessionId);
  result.broadcast = true;
  const remaining = game.player1 ?? game.player2;
  const human = remaining?.sessionId === POOL_AI_SESSION_ID ? null : remaining;
  game.vsAi = false;
  if (game.status === "playing" && human) {
    game.winnerSessionId = human.sessionId;
    game.status = "gameover";
    // Keep the original seats and result, but never replay the previous shot.
    const state = game.state as PoolState | null;
    if (state) delete state.trajectory;
    return result;
  }

  game.player1 = human;
  game.player2 = null;
  game.status = human ? "waiting" : "idle";
  game.state = null;
  game.winnerSessionId = null;
  return result;
}

/** True when the given pool state is mid-shot animation (input should be dropped). */
export function isPoolAnimating(state: PoolState | null): boolean {
  return !!state && state.animating;
}
