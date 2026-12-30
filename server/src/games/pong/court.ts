import { PONG_WIN_SCORE, type ActiveGame, type PongState } from "@pixeloffice/shared";
import type { Prng } from "../pool/prng";
import { freshPongSim, stepPong, type PongDir, type PongSim } from "./pong-engine";

// Give both players time to orient when the second seat joins. Later
// serves keep the engine's shorter pause after a point.
const OPENING_SERVE_MS = 1500;

function snapshot(sim: PongSim): PongState {
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    ballX: round(sim.ballX), ballY: round(sim.ballY),
    paddle1Y: round(sim.paddle1Y), paddle2Y: round(sim.paddle2Y),
    ballVelX: round(sim.velX), ballVelY: round(sim.velY),
    serveIn: Math.round(sim.serveIn),
  };
}

/** Owned by one playing pair. Replacing either player discards this
 * simulation, including held controls and the previous serve deadline. */
export class Court {
  private readonly sim: PongSim;
  private readonly directions: [PongDir, PongDir] = [0, 0];
  private sinceUpdate = 0;

  constructor(readonly game: ActiveGame, private last: number, private readonly random: Prng) {
    this.sim = freshPongSim(random, 1);
    this.sim.serveIn = OPENING_SERVE_MS;
    game.state = snapshot(this.sim);
  }

  move(player: 1 | 2, command: unknown) {
    if (command !== "up" && command !== "down" && command !== "stop") return false;
    const value = command === "up" ? -1 : command === "down" ? 1 : 0;
    if (this.directions[player - 1] === value) return false;
    this.directions[player - 1] = value;
    return true;
  }

  /** Advance this table alone. True requests one wire update. */
  step(now: number): boolean {
    if (now <= this.last) return false;
    const dt = Math.min(now - this.last, 100);
    this.last = now;
    const { scored } = stepPong(this.sim, this.directions[0], this.directions[1], dt, this.random);
    const { game } = this;
    if (scored === 1) game.score1++;
    if (scored === 2) game.score2++;
    if (game.score1 >= PONG_WIN_SCORE || game.score2 >= PONG_WIN_SCORE) {
      game.status = "gameover";
      game.winnerSessionId = game.score1 >= PONG_WIN_SCORE ? game.player1!.sessionId : game.player2!.sessionId;
    }
    this.sinceUpdate += dt;
    if (!scored && this.sinceUpdate < 32) return false;
    this.sinceUpdate = 0;
    game.state = snapshot(this.sim);
    return true;
  }
}
