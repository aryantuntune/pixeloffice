import type { ActiveGame, PoolBall, PoolState } from "@pixeloffice/shared";

type Frames = NonNullable<PoolState["trajectory"]>;
interface Shot {
  frames: Frames;
  rest: PoolBall[];
  ballInHand: boolean;
}

const FPS = 120;
const MAX_SHOTS = 3;
const MAX_FRAMES = 1024;
const MAX_SECONDS = MAX_FRAMES / FPS;

export function samePoolSeats(a: ActiveGame, b: ActiveGame): boolean {
  return a.id === b.id && a.status === b.status && !!a.vsAi === !!b.vsAi &&
    a.player1?.sessionId === b.player1?.sessionId && a.player2?.sessionId === b.player2?.sessionId;
}

function continues(previous: Shot, start: Frames[number]): boolean {
  if (previous.rest.length !== start.length) return false;
  const positions = new Map(start.map(ball => [ball.id, ball]));
  return previous.rest.every(ball => {
    const first = positions.get(ball.id);
    if (!first) return false;
    // The next shooter may deliberately move the cue after a foul.
    if (ball.id === 0 && previous.ballInHand) return true;
    return first.pocketed === ball.pocketed && first.x === ball.x && first.y === ball.y;
  });
}

function interpolate(shot: Shot, progress: number): PoolBall[] {
  const index = Math.floor(progress);
  const fraction = progress - index;
  const next = new Map(shot.frames[index + 1].map(ball => [ball.id, ball]));
  return shot.frames[index].map(a => {
    const b = next.get(a.id) ?? a;
    const kind = shot.rest.find(ball => ball.id === a.id)?.kind ?? "solid";
    return {
      id: a.id, kind,
      x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction,
      vx: 0, vy: 0, pocketed: a.pocketed && b.pocketed,
    };
  });
}

/** Presentation only. Each shot owns the rest it ends on. The room can
 * already have advanced the authoritative turn while these frames play. */
export class PoolReplay {
  private shots: Shot[] = [];
  private progress = 0;
  private elapsed = 0;

  get active(): boolean { return this.shots.length > 0; }

  clear(): void {
    this.shots = [];
    this.progress = 0;
    this.elapsed = 0;
  }

  /** Accept only ordered, continuous shots for the same rack. Replacing the
   * table, reaching a terminal state or overflowing the budget snaps to rest. */
  receive(previous: ActiveGame | null, next: ActiveGame, visible: boolean): "start" | "queue" | "snap" | "ignore" {
    const state = next.state as PoolState | null;
    const frames = state?.trajectory;
    const same = previous && samePoolSeats(previous, next);
    if (same && next.turnId !== undefined && next.turnId === previous.turnId &&
        frames && (previous.state as PoolState | null)?.trajectory) {
      return "ignore";
    }

    const last = this.shots.at(-1);
    const used = this.shots.reduce((sum, shot) => sum + shot.frames.length, 0);
    if (!visible || !state || !frames || frames.length < 2 || next.status !== "playing" ||
        !next.player1 || !next.player2 || !Number.isSafeInteger(next.turnId) ||
        (previous && (!same || previous.turnId === undefined || next.turnId === previous.turnId)) ||
        this.shots.length >= MAX_SHOTS || used + frames.length > MAX_FRAMES ||
        (last && !continues(last, frames[0]))) {
      this.clear();
      return "snap";
    }

    this.shots.push({
      frames: frames.map(frame => frame.map(ball => ({ ...ball }))),
      rest: state.balls.map(ball => ({ ...ball })),
      ballInHand: state.ballInHand,
    });
    return last ? "queue" : "start";
  }

  advance(seconds: number): { balls: PoolBall[]; settled: boolean } | undefined {
    const shot = this.shots[0];
    if (!shot) return;
    this.elapsed += seconds;
    if (this.elapsed > MAX_SECONDS) {
      const balls = this.shots[this.shots.length - 1].rest;
      this.clear();
      return { balls, settled: true };
    }
    this.progress += Math.min(seconds, .05) * FPS;
    if (this.progress < shot.frames.length - 1) {
      return { balls: interpolate(shot, this.progress), settled: false };
    }
    this.shots.shift();
    this.progress = 0;
    if (!this.active) this.elapsed = 0;
    return { balls: shot.rest, settled: true };
  }
}
