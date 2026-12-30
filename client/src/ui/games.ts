import { paintPoolBallNumber } from "./pool-ball-art";
import type {
  ActiveGame,
  PongState,
  PoolState,
  PoolBall,
  PoolShotInput,
  CueCenter,
} from "@pixeloffice/shared";
import {
  POOL_TABLE_W,
  POOL_TABLE_H,
  POOL_BALL_R,
  POOL_POCKET_R,
  POOL_POCKETS,
  POOL_AI_SESSION_ID,
  PONG_COURT_W,
  PONG_COURT_H,
  PONG_BALL_R,
  PONG_PADDLE_W,
  PONG_PADDLE_H,
  PONG_PADDLE_1_FACE,
  PONG_PADDLE_2_FACE,
} from "@pixeloffice/shared";
import type { Store } from "./state";
import { PongControls } from "../pong-controls";
import { PongPaddles } from "../pong-paddles";
import { PoolControls } from "../pool-controls";
import { PoolReplay, samePoolSeats } from "../pool-replay";
import { poolKeyboard } from "./pool-keyboard";
import { revealFocusedControl } from "./control-visibility";
import type { HudCallbacks } from "./hud";
import { isBoardGame, mountBoardView, type BoardView } from "./board-games";

function pongBadge(side: "Left" | "Right") {
  const badge = document.createElement("div");
  badge.className = "game-player-badge " + (side === "Left" ? "p1" : "p2");
  const label = document.createElement("span");
  label.className = "pong-side";
  const name = document.createElement("bdi");
  name.className = "pong-name";
  const score = document.createElement("span");
  score.className = "game-score";
  badge.append(label, name, score);

  // The same names and scores can belong to a different pair next round.
  // Only update changed text, never rebuild the row for a simulation frame.
  let lastName: string | undefined, lastSelf: boolean | undefined, lastPoints: number | undefined;
  function update(player: ActiveGame["player1"], selfId: string, points: number) {
    const display = player?.name ?? "Waiting…";
    const self = player?.sessionId === selfId;
    if (lastSelf !== self) {
      badge.classList.toggle("self", self);
      label.textContent = self ? side + " · You" : side;
      lastSelf = self;
    }
    if (lastName !== display) name.textContent = display;
    if (lastPoints !== points) score.textContent = String(points);
    lastName = display;
    lastPoints = points;
  }
  return { badge, update };
}

export interface GameOverlayHandle {
  render(game: ActiveGame): void;
  destroy(): void;
}

export function mountGameOverlay(
  parent: HTMLElement,
  store: Store,
  callbacks: HudCallbacks
): GameOverlayHandle {
  const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialog = document.createElement("dialog");
  dialog.className = "game-dialog";
  dialog.setAttribute("closedby", "any");
  dialog.setAttribute("aria-labelledby", "game-dialog-title");
  parent.appendChild(dialog);

  // Fallback for click-outside dismissal
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    dialog.addEventListener("click", (e) => {
      if (e.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const clickInside = (
        rect.top <= e.clientY &&
        e.clientY <= rect.top + rect.height &&
        rect.left <= e.clientX &&
        e.clientX <= rect.left + rect.width
      );
      if (!clickInside) {
        closeAndLeave();
      }
    });
  }

  // A held Escape must not act as a new deliberate retry after the
  // board's no-ack cooldown. Other games keep their existing behavior.
  dialog.addEventListener("keydown", event => {
    if (boardView && event.repeat && event.key === "Escape") event.preventDefault();
    // A held key can follow focus from Shoot or Place cue to the next button.
    if (poolView && event.repeat && event.target instanceof HTMLButtonElement &&
        (event.key === "Enter" || event.key === " ")) event.preventDefault();
  }, true);

  // Handle ESC key or cancel event
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    closeAndLeave();
  });

  let shown = false;
  let destroyed = false;
  let renderGeneration = 0;
  function show() {
    if (shown || destroyed || !dialog.isConnected) return;
    shown = true;
    dialog.showModal();
    // The initial snapshot was applied while the dialog was still closed.
    poolView?.requestPaint();
  }

  let activeGameId: string | null = null;
  let poolView: PoolView | null = null;
  let pongView: PongView | null = null;
  let boardView: BoardView | null = null;
  const boardTurns = new Map<string, number>();
  function closeAndLeave() {
    if (destroyed || !activeGameId) return;
    const id = activeGameId, view = boardView, pool = poolView;
    pool?.beginLeave();
    if (view && !view.beginLeave()) return;
    // A focus listener may have changed the active table while disabling its
    // controls. Leave only the table on which the action was invoked.
    if (!destroyed && activeGameId === id && boardView === view && poolView === pool) callbacks.onLeaveGame(id);
  }


  function disposePoolView() {
    if (poolView) {
      poolView.destroy();
      poolView = null;
    }
  }

  function disposePongView() {
    if (pongView) {
      pongView.destroy();
      pongView = null;
    }
  }

  function disposeBoardView() {
    boardView?.destroy();
    boardView = null;
  }

  return {
    render(game: ActiveGame) {
      if (destroyed) return;
      // Pool tokens advance across stations within a room. A late update
      // from an old table must not redirect Leave or replace the current rack.
      if (game.type === "pool" && poolView?.turnId !== undefined &&
          game.turnId !== undefined && game.turnId < poolView.turnId) return;
      if (isBoardGame(game.type) && game.turnId !== undefined) {
        const previous = boardTurns.get(game.id);
        if (previous !== undefined && (game.turnId < previous ||
            (activeGameId !== game.id && game.turnId === previous))) return;
        boardTurns.set(game.id, game.turnId);
      }
      const generation = ++renderGeneration;
      activeGameId = game.id;

      // Keep the table, replay and pointer capture across renders.
      if (game.type === "pool") {
        disposePongView();
        disposeBoardView();
        if (!poolView) {
          dialog.innerHTML = "";
          poolView = mountPoolView(dialog, store, callbacks, () => closeAndLeave());
        }
        poolView.update(game);
        if (generation === renderGeneration) show();
        return;
      }
      disposePoolView();

      // --- PING-PONG: persistent, extrapolating PongView ------------------
      if (game.type === "ping-pong") {
        disposePoolView();
        disposeBoardView();
        if (!pongView) {
          dialog.innerHTML = "";
          pongView = mountPongView(dialog, store, callbacks, () => closeAndLeave());
        }
        pongView.update(game);
        if (generation === renderGeneration) show();
        return;
      }
      disposePongView();

      if (!isBoardGame(game.type)) return;
      let view = boardView;
      if (!view || view.id !== game.id || view.type !== game.type) {
        const hadBoardFocus = document.hasFocus() && dialog.contains(document.activeElement);
        disposeBoardView();
        dialog.replaceChildren();
        if (destroyed || generation !== renderGeneration || activeGameId !== game.id) return;
        view = boardView = mountBoardView(dialog, store, callbacks, game.id, game.type, closeAndLeave);
        if (shown && hadBoardFocus)
          dialog.querySelector<HTMLButtonElement>(".game-leave-btn")?.focus({ preventScroll: true });
      }
      // Native focus dispatches synchronously. A nested render or teardown
      // may have replaced this very view (even for the same legacy table).
      const owned = () => !destroyed && generation === renderGeneration &&
        boardView === view && activeGameId === game.id;
      if (!owned()) return;
      view.update(game);
      if (owned()) show();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      renderGeneration++;
      const restore = document.hasFocus() && dialog.contains(document.activeElement);
      disposeBoardView();
      disposePoolView();
      disposePongView();
      if (shown) dialog.close();
      dialog.remove();
      if (restore && origin?.isConnected &&
          (document.activeElement === document.body || document.activeElement === dialog)) {
        origin.focus({ preventScroll: true });
      }
    },
  };
}

// ===========================================================================
// Table Tennis / Pong view (persistent, smooth extrapolating canvas view).
// ===========================================================================

interface PongView {
  /** Apply a fresh ActiveGame snapshot (called on every render). */
  update(game: ActiveGame): void;
  /** Tear down the loop + listeners + DOM. */
  destroy(): void;
}

function mountPongView(
  dialog: HTMLDialogElement,
  store: Store,
  callbacks: HudCallbacks,
  leave: () => void,
): PongView {
  const header = document.createElement("div");
  header.className = "game-header";
  const title = document.createElement("h2");
  title.id = "game-dialog-title";
  title.className = "game-title";
  title.textContent = "Pong";
  const leaveBtn = document.createElement("button");
  leaveBtn.className = "game-leave-btn";
  leaveBtn.textContent = "Leave";
  leaveBtn.setAttribute("aria-label", "Leave game");
  leaveBtn.addEventListener("click", leave);
  header.append(title, leaveBtn);

  const scoreboard = document.createElement("div");
  scoreboard.className = "game-scoreboard";
  const left = pongBadge("Left");
  const right = pongBadge("Right");
  const vs = document.createElement("span");
  vs.className = "game-vs";
  vs.textContent = "VS";
  scoreboard.append(left.badge, vs, right.badge);

  const content = document.createElement("div");
  content.className = "game-content";

  const turnInfo = document.createElement("div");
  turnInfo.className = "game-turn-info";
  turnInfo.textContent = "Move with ↑ ↓ or W/S";

  const canvas = document.createElement("canvas");
  canvas.width = PONG_COURT_W;
  canvas.height = PONG_COURT_H;
  canvas.className = "pong-canvas";

  // Keep countdown text at a readable CSS size even on a very small court.
  const serve = document.createElement("span");
  serve.className = "pong-serve";
  let lastSeconds = 0;

  const lobby = document.createElement("div");
  lobby.className = "game-lobby";
  lobby.innerHTML = `
    <div class="lobby-spinner"></div>
    <p class="lobby-text">Waiting for an opponent to join...</p>
  `;

  const banner = document.createElement("div");
  banner.className = "game-over-banner";

  dialog.append(header, scoreboard, content);

  let currentGame: ActiveGame | null = null;
  let snap: PongState | null = null;
  let snapAt = 0;
  const paddles = new PongPaddles();
  let rafId: number | null = null;
  let lastStatus: string | null = null;

  const keys = new PongControls((id, dir, turnId) => callbacks.onGameInput(id, { dir }, turnId));
  const interrupt = () => keys.interrupt();
  const typing = (target: EventTarget | null) => target instanceof HTMLElement &&
    (target.isContentEditable || !!target.closest("input, textarea, select, [role=textbox]"));
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || document.hidden || !document.hasFocus() || !dialog.open ||
        !dialog.contains(document.activeElement) || dialog.closest("[hidden], [inert], [aria-hidden=true]") ||
        dialog.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false ||
        typing(event.target) || typing(document.activeElement)) return;
    if (keys.press(event)) event.preventDefault();
  };
  const onKeyUp = (event: KeyboardEvent) => keys.release(event);
  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !dialog.contains(next) || typing(next)) interrupt();
  };
  const onVisibility = () => { if (document.hidden) interrupt(); };
  dialog.addEventListener("keydown", onKeyDown);
  dialog.addEventListener("keyup", onKeyUp);
  dialog.addEventListener("focusout", onFocusOut);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("blur", interrupt);

  const ctx = canvas.getContext("2d");

  function draw() {
    rafId = null;
    if (!ctx || !snap || !currentGame || currentGame.status === "waiting") return;
    const live = currentGame.status === "playing";
    const now = live ? performance.now() : snapAt;
    const t = live ? Math.min(now - snapAt, 100) / 1000 : 0;

    const isServeFrozen = live && (snap.serveIn ?? 0) > 0;
    const baseBallX = snap?.ballX ?? PONG_COURT_W / 2;
    const baseBallY = snap?.ballY ?? PONG_COURT_H / 2;
    const velX = snap?.ballVelX ?? 0;
    const velY = snap?.ballVelY ?? 0;

    const renderX = isServeFrozen
      ? PONG_COURT_W / 2
      : Math.max(PONG_BALL_R, Math.min(PONG_COURT_W - PONG_BALL_R, baseBallX + velX * t));
    const renderY = isServeFrozen
      ? PONG_COURT_H / 2
      : Math.max(PONG_BALL_R, Math.min(PONG_COURT_H - PONG_BALL_R, baseBallY + velY * t));

    ctx.fillStyle = "#0e1116";
    ctx.fillRect(0, 0, PONG_COURT_W, PONG_COURT_H);

    // Dashed center line
    ctx.strokeStyle = "rgba(230, 236, 242, 0.15)";
    ctx.lineWidth = 4;
    ctx.setLineDash([10, 10]);
    ctx.beginPath();
    ctx.moveTo(PONG_COURT_W / 2, 0);
    ctx.lineTo(PONG_COURT_W / 2, PONG_COURT_H);
    ctx.stroke();
    ctx.setLineDash([]);

    // Paddles
    ctx.fillStyle = "#ef6258"; // Player 1 Red
    ctx.fillRect(PONG_PADDLE_1_FACE - PONG_PADDLE_W, paddles.left.at(now), PONG_PADDLE_W, PONG_PADDLE_H);

    ctx.fillStyle = "#3ecf6e"; // Player 2 Green
    ctx.fillRect(PONG_PADDLE_2_FACE, paddles.right.at(now), PONG_PADDLE_W, PONG_PADDLE_H);

    // Ball
    ctx.fillStyle = "#e6ecf2";
    ctx.beginPath();
    ctx.arc(renderX, renderY, PONG_BALL_R, 0, Math.PI * 2);
    ctx.fill();

    if (live) rafId = requestAnimationFrame(draw);
  }

  return {
    update(game: ActiveGame) {
      keys.update(game, store.get().selfId);
      currentGame = game;
      snapAt = performance.now();
      snap = paddles.receive(game, snapAt);
      if (snap && game.status === "playing") {
        if (rafId === null) rafId = requestAnimationFrame(draw);
      } else {
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = null;
        if (game.status === "gameover") draw();
      }

      const selfId = store.get().selfId;
      const isPlayer1 = game.player1?.sessionId === selfId;
      const isPlayer2 = game.player2?.sessionId === selfId;

      left.update(game.player1, selfId, game.score1);
      right.update(game.player2, selfId, game.score2);
      const seconds = game.status === "playing" ? Math.ceil((snap?.serveIn ?? 0) / 1000) : 0;
      if (seconds !== lastSeconds) {
        serve.textContent = seconds > 0 ? `Serve in ${seconds}…` : "";
        lastSeconds = seconds;
      }

      if (game.status !== lastStatus) {
        lastStatus = game.status;
        dialog.dataset.pong = game.status;
        content.innerHTML = "";

        if (game.status === "waiting") {
          content.appendChild(lobby);
        } else if (game.status === "playing") {
          content.append(turnInfo, canvas, serve);
        } else if (game.status === "gameover") {
          content.appendChild(canvas);

          const isWinner = game.winnerSessionId === selfId;
          const isLoser = (isPlayer1 || isPlayer2) && !isWinner && game.winnerSessionId !== null;
          const isDraw = game.winnerSessionId === null;

          banner.className = `game-over-banner ${isWinner ? "winner" : isLoser ? "loser" : "draw"}`;
          const titleText = isWinner ? "🏆 VICTORY!" : isLoser ? "💀 DEFEAT" : isDraw ? "🤝 DRAW!" : "🏁 GAME OVER";
          const winnerName = game.winnerSessionId === game.player1?.sessionId ? game.player1?.name : game.player2?.name;
          const subtitleText = isWinner
            ? "You won the match!"
            : isLoser
            ? "Better luck next time!"
            : isDraw
            ? "It's a tie!"
            : `${winnerName ?? "Someone"} won!`;

          const heading = document.createElement("h3");
          heading.className = "game-over-title";
          heading.textContent = titleText;
          const subtitle = document.createElement("p");
          subtitle.className = "game-over-subtitle";
          subtitle.textContent = subtitleText;
          banner.replaceChildren(heading, subtitle);
          content.appendChild(banner);
        }
      }
    },
    destroy() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      keys.retire();
      dialog.removeEventListener("keydown", onKeyDown);
      dialog.removeEventListener("keyup", onKeyUp);
      dialog.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", interrupt);
      delete dialog.dataset.pong;
      header.remove();
      scoreboard.remove();
      content.remove();
    },
  };
}
// ===========================================================================
// 8-Ball Pool view (server-authoritative; this is rendering + input ONLY).
//
// All physics/rules/AI live server-side; this view (a) draws the table + balls
// from PoolState, (b) replays the per-shot `trajectory` for smooth motion then
// settles on the authoritative rest `balls`, (c) captures a click-drag aim +
// power on the local player's turn and sends a PoolShotInput via onGameInput,
// and (d) lets the player re-spot the cue when ballInHand. Only an active
// trajectory needs more than one paint per change.
// ===========================================================================

interface PoolView {
  readonly turnId: number | undefined;
  beginLeave(): void;
  requestPaint(): void;
  /** Apply a fresh ActiveGame snapshot (called on every render). */
  update(game: ActiveGame): void;
  /** Retire pending work and listeners. */
  destroy(): void;
}

/** Pixel scale: table units -> px. 200x100 tu * 3 = 600x300 px playfield. */
const POOL_SCALE = 3;
const POOL_PAD = 22; // px cushion/rail border around the playfield
const POOL_CANVAS_W = POOL_TABLE_W * POOL_SCALE + POOL_PAD * 2;
const POOL_CANVAS_H = POOL_TABLE_H * POOL_SCALE + POOL_PAD * 2;

/** Solid ball face colors by id (1..7 solids, 8 black, 9..15 stripe base). */
const POOL_BALL_COLORS: Record<number, string> = {
  1: "#f2c200", // yellow
  2: "#1f6fd8", // blue
  3: "#ef6258", // red
  4: "#7a52c7", // purple
  5: "#e8801f", // orange
  6: "#2f9e57", // green
  7: "#9c3b34", // maroon
  8: "#15181d", // black (eight)
  9: "#f2c200",
  10: "#1f6fd8",
  11: "#ef6258",
  12: "#7a52c7",
  13: "#e8801f",
  14: "#2f9e57",
  15: "#9c3b34",
};

function mountPoolView(
  dialog: HTMLDialogElement,
  store: Store,
  callbacks: HudCallbacks,
  leave: () => void
): PoolView {
  // --- DOM shell ----------------------------------------------------------
  const header = document.createElement("div");
  header.className = "game-header";
  const title = document.createElement("h2");
  title.id = "game-dialog-title";
  title.className = "game-title";
  title.textContent = "8-Ball Pool";
  const leaveBtn = document.createElement("button");
  leaveBtn.className = "game-leave-btn";
  leaveBtn.setAttribute("aria-label", "Leave game");
  leaveBtn.textContent = "✕";
  leaveBtn.title = "Leave Game";
  leaveBtn.addEventListener("click", leave);
  header.append(title, leaveBtn);

  const scoreboard = document.createElement("div");
  scoreboard.className = "game-scoreboard pool-scoreboard";

  const turn = document.createElement("div");
  turn.className = "pool-turn";
  const banner = document.createElement("div");
  banner.className = "game-turn-info pool-banner";
  banner.id = "pool-turn-status";
  banner.setAttribute("role", "status");
  const reposition = document.createElement("button");
  reposition.className = "pool-reposition";
  reposition.type = "button";
  reposition.textContent = "Reposition";
  reposition.hidden = true;
  turn.append(banner, reposition);

  // Chooser (idle / waiting-as-host entry menu).
  const chooser = document.createElement("div");
  chooser.className = "pool-chooser";

  // Play area: canvas + power meter.
  const playArea = document.createElement("div");
  playArea.className = "pool-play";

  const tableWrap = document.createElement("div");
  tableWrap.className = "pool-table-wrap";
  const canvas = document.createElement("canvas");
  canvas.width = POOL_CANVAS_W;
  canvas.height = POOL_CANVAS_H;
  canvas.className = "pool-canvas";
  canvas.setAttribute("aria-label", "Pool table");
  canvas.tabIndex = -1;
  tableWrap.appendChild(canvas);

  const powerWrap = document.createElement("div");
  powerWrap.className = "pool-power";
  const powerFill = document.createElement("i");
  powerWrap.appendChild(powerFill);
  const powerLabel = document.createElement("span");
  powerLabel.className = "pool-power-label";

  playArea.append(tableWrap, powerWrap, powerLabel);

  // Potted tray.
  const tray = document.createElement("div");
  tray.className = "pool-tray";

  // Gameover banner.
  const overBanner = document.createElement("div");
  overBanner.className = "game-over-banner pool-over";
  overBanner.style.display = "none";

  const keyboard = poolKeyboard(leaveBtn, {
    current: () => canShoot() && Number.isSafeInteger(game?.turnId) ? controls : null,
    cancelGesture,
    changed: refreshControls,
    shoot: () => {
      if (game && controls && canShoot()) submitShot(game, controls.shoot());
    },
  });
  dialog.append(header, scoreboard, turn, chooser, playArea, tray, keyboard.root, overBanner);

  const ctx = canvas.getContext("2d");

  // --- Mutable view state -------------------------------------------------
  let game: ActiveGame | null = null;
  let pending: { id: number } | undefined;
  let lastTs: number | undefined;
  const replay = new PoolReplay();
  const reducedMotion = () => document.body.classList.contains("reduced-motion");
  // The ball positions currently being PAINTED (interpolated during replay,
  // else the authoritative rest positions).
  let renderBalls: PoolBall[] = [];

  let controls: PoolControls | null = null;
  let submitted: ReturnType<typeof setTimeout> | undefined;
  let uncertain = false;
  let leaving = false;

  function selfId(): string {
    return store.get().selfId;
  }
  function poolState(): PoolState | null {
    return (game?.state as PoolState | undefined) ?? null;
  }
  function isSeated(): boolean {
    return (
      game?.player1?.sessionId === selfId() ||
      game?.player2?.sessionId === selfId()
    );
  }
  function isMyTurn(): boolean {
    const s = poolState();
    return !!s && s.currentTurn === selfId() && isSeated();
  }
  function canShoot(): boolean {
    const s = poolState();
    return !!s && !!game?.player1 && !!game.player2 && isMyTurn() && !s.animating && game.status === "playing" && !replay.active &&
      !document.hidden && !leaving && submitted === undefined;
  }

  function refreshControls() {
    renderBanner();
    syncPowerMeter();
    requestPaint();
  }

  function clearSubmission() {
    clearTimeout(submitted);
    submitted = undefined;
    uncertain = false;
  }

  // Only a new authoritative turn or an explicit retry can submit another
  // shot. A lost response unlocks the controls without sending anything.
  function submitShot(owner: ActiveGame, input: PoolShotInput | null) {
    if (!input || game !== owner || !canShoot() || !dialog.open || !canvas.isConnected) return;
    uncertain = false;
    submitted = setTimeout(() => {
      if (game !== owner || leaving) return;
      submitted = undefined;
      uncertain = true;
      refreshControls();
    }, 4000);
    refreshControls();
    if (game === owner && !leaving) callbacks.onGameInput(owner.id, input, owner.turnId);
  }

  // --- Geometry helpers (tu <-> px) --------------------------------------
  function tuToPx(x: number, y: number): { px: number; py: number } {
    return { px: POOL_PAD + x * POOL_SCALE, py: POOL_PAD + y * POOL_SCALE };
  }
  // A drag owns one CSS-to-table transform. A moved or rescaled table must
  // never turn a stationary press into a placement or a shot.
  let dragRect: DOMRect | undefined;
  function tablePoint(e: PointerEvent, rect: DOMRect): CueCenter {
    const cx = (e.clientX - rect.left) * canvas.width / rect.width;
    const cy = (e.clientY - rect.top) * canvas.height / rect.height;
    return { x: (cx - POOL_PAD) / POOL_SCALE, y: (cy - POOL_PAD) / POOL_SCALE };
  }

  function sameTable(rect: DOMRect): boolean {
    return !!dragRect && rect.left === dragRect.left && rect.top === dragRect.top &&
      rect.width === dragRect.width && rect.height === dragRect.height;
  }

  // --- Pointer ownership --------------------------------------------------
  function release(id: number) {
    // Browsers can already have revoked capture on cancellation.
    try { canvas.releasePointerCapture(id); } catch { /* already released */ }
  }
  function resetGesture() {
    const id = controls?.pointerId;
    dragRect = undefined;
    controls?.cancel();
    if (id !== undefined) release(id);
    renderBanner();
    syncPowerMeter();
  }
  function cancelGesture() {
    const changed = !!controls?.preview || !!controls?.candidate || controls?.pointerId !== undefined;
    resetGesture();
    if (changed) requestPaint();
  }
  const onPointerDown = (e: PointerEvent) => {
    if (controls?.pointerId !== undefined) return cancelGesture();
    if (!canShoot() || e.button !== 0 || e.isPrimary === false) return;
    if (keyboard.open) {
      keyboard.reset();
      controls?.cancel();
    }
    const rect = canvas.getBoundingClientRect();
    if (!controls?.begin(e.pointerId, tablePoint(e, rect))) return;
    dragRect = rect;
    try { canvas.setPointerCapture(e.pointerId); } catch { return cancelGesture(); }
    renderBanner();
    syncPowerMeter();
    requestPaint();
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!controls || !canShoot() || keyboard.open) return;
    const owner = controls.pointerId;
    if (owner === undefined ? e.buttons !== 0 : owner !== e.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    if (owner !== undefined && !sameTable(rect)) return cancelGesture();
    const { preview, candidate } = controls;
    controls.move(e.pointerId, tablePoint(e, rect));
    if (preview?.angleRad !== controls.preview?.angleRad || preview?.power !== controls.preview?.power ||
        candidate?.center.x !== controls.candidate?.center.x || candidate?.center.y !== controls.candidate?.center.y) {
      requestPaint();
    }
    if (controls.pointerId === e.pointerId) {
      renderBanner();
      syncPowerMeter();
    }
  };
  const onPointerUp = (e: PointerEvent) => {
    if (!game || !controls || controls.pointerId !== e.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    if (!sameTable(rect)) return cancelGesture();
    const current = game;
    // End ownership first. The resulting lostpointercapture must not undo
    // a placement or deliver an input to a replacement table.
    dragRect = undefined;
    const input = controls.end(e.pointerId, tablePoint(e, rect));
    release(e.pointerId);
    renderBanner();
    syncPowerMeter();
    requestPaint();
    submitShot(current, input);
  };
  const onPointerCancel = (e: PointerEvent) => {
    if (controls?.pointerId === e.pointerId) cancelGesture();
  };
  const onOtherPointer = (e: PointerEvent) => {
    if (e.target !== canvas && controls?.pointerId !== undefined) cancelGesture();
  };
  const onPointerLeave = () => {
    if (!keyboard.open && controls?.pointerId === undefined && controls?.preview) {
      controls.cancel();
      requestPaint();
    }
  };
  const interruptDrag = () => {
    if (controls?.pointerId !== undefined) cancelGesture();
  };
  const onBlur = () => {
    if (keyboard.open) keyboard.reset();
    cancelGesture();
  };
  const onVisibilityChange = () => {
    if (document.hidden) {
      stopPaint();
      onBlur();
      finishReplay();
    } else refreshControls();
  };
  // Settings owns the effective preference, including an explicit override of
  // the system setting. Observe it only for the lifetime of the open table.
  const motion = new MutationObserver(() => {
    if (!reducedMotion() || !replay.active) return;
    stopPaint();
    finishReplay();
    requestPaint();
  });
  motion.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  const onResize = () => {
    interruptDrag();
    requestPaint();
    if (keyboard.open) revealFocusedControl(dialog);
  };
  const onFocus = (event: FocusEvent) => {
    if (event.target instanceof HTMLElement && event.target.matches(":focus-visible")) {
      revealFocusedControl(dialog);
    }
  };
  const onReposition = () => {
    if (!canShoot() || !controls || controls.pointerId !== undefined) return;
    if (controls.canKeepPosition) controls.keepPosition();
    else controls.reposition();
    refreshControls();
  };

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("lostpointercapture", onPointerCancel);
  canvas.addEventListener("contextrestored", requestPaint);
  canvas.addEventListener("blur", interruptDrag);
  canvas.addEventListener("focusout", interruptDrag);
  reposition.addEventListener("click", onReposition);
  dialog.addEventListener("focusin", onFocus);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("resize", onResize);
  window.addEventListener("pointerdown", onOtherPointer, true);
  window.addEventListener("blur", onBlur);

  // --- Paint ownership ----------------------------------------------------
  function visible() {
    return game?.status === "playing" && !document.hidden && dialog.open && canvas.isConnected;
  }
  function stopPaint() {
    if (pending) cancelAnimationFrame(pending.id);
    pending = undefined;
    lastTs = undefined;
  }
  function requestPaint() {
    if (pending || !visible()) return;
    // A cancelled callback already dispatched by the browser cannot consume
    // the next table's request, even if its numeric ID is reused.
    const frame = pending = { id: 0 };
    frame.id = requestAnimationFrame(ts => {
      if (pending !== frame) return;
      pending = undefined;
      if (!visible()) {
        lastTs = undefined;
        return;
      }
      const owner = game;
      const dt = lastTs === undefined ? 0 : Math.max(0, (ts - lastTs) / 1000);
      advanceAnimation(dt);
      if (game !== owner || !visible()) return;
      lastTs = replay.active ? ts : undefined;
      paint();
      if (replay.active) requestPaint();
    });
  }

  function advanceAnimation(dt: number) {
    const frame = replay.advance(dt);
    if (!frame) return;
    renderBalls = frame.balls;
    if (frame.settled) {
      renderTray(renderBalls);
      if (!replay.active) renderBanner();
    }
  }

  function finishReplay() {
    if (!replay.active) return;
    replay.clear();
    renderBalls = poolState()?.balls.map(ball => ({ ...ball })) ?? [];
    renderTray(renderBalls);
    renderBanner();
  }

  function paint() {
    if (!ctx) return;
    ctx.clearRect(0, 0, POOL_CANVAS_W, POOL_CANVAS_H);

    // Rail / cushion frame.
    ctx.fillStyle = "#3a2417";
    roundRect(ctx, 4, 4, POOL_CANVAS_W - 8, POOL_CANVAS_H - 8, 14);
    ctx.fill();

    // Felt.
    const feltX = POOL_PAD;
    const feltY = POOL_PAD;
    const feltW = POOL_TABLE_W * POOL_SCALE;
    const feltH = POOL_TABLE_H * POOL_SCALE;
    ctx.fillStyle = "#11623a";
    roundRect(ctx, feltX, feltY, feltW, feltH, 6);
    ctx.fill();
    // Subtle felt shading.
    ctx.strokeStyle = "rgba(0,0,0,0.25)";
    ctx.lineWidth = 2;
    roundRect(ctx, feltX, feltY, feltW, feltH, 6);
    ctx.stroke();

    // Pockets.
    for (const p of POOL_POCKETS) {
      const { px, py } = tuToPx(p.x, p.y);
      ctx.beginPath();
      ctx.fillStyle = "#05080a";
      ctx.arc(px, py, POOL_POCKET_R * POOL_SCALE, 0, Math.PI * 2);
      ctx.fill();
    }

    const active = canShoot() ? controls : null;
    const hand = poolState()?.ballInHand ? active : null;
    if (active?.origin && active.preview) {
      drawAimGuide(active.origin, active.preview.angleRad, active.preview.power);
    }
    for (const ball of renderBalls) {
      if (ball.pocketed || (ball.id === 0 && hand)) continue;
      drawBall(ball);
    }
    if (hand?.origin) {
      drawBall({ ...hand.origin, id: 0, kind: "cue" });
    } else if (hand?.candidate && Number.isFinite(hand.candidate.center.x) && Number.isFinite(hand.candidate.center.y)) {
      const { center, issue } = hand.candidate;
      const { px, py } = tuToPx(center.x, center.y);
      const r = POOL_BALL_R * POOL_SCALE;
      ctx.save();
      ctx.beginPath();
      ctx.strokeStyle = issue ? "#ffcf81" : "#fff";
      ctx.lineWidth = 2;
      if (!issue) ctx.setLineDash([4, 3]);
      ctx.arc(px, py, r, 0, Math.PI * 2);
      if (issue) {
        ctx.fillStyle = "rgba(50,22,12,.84)";
        ctx.fill();
        ctx.moveTo(px - 4, py - 4);
        ctx.lineTo(px + 4, py + 4);
        ctx.moveTo(px + 4, py - 4);
        ctx.lineTo(px - 4, py + 4);
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawAimGuide(cue: CueCenter, ang: number, power: number) {
    if (!ctx) return;
    const { px, py } = tuToPx(cue.x, cue.y);
    const len = (POOL_TABLE_W * POOL_SCALE) * (0.25 + 0.55 * power);
    // A held pull may paint just once. Give its dashes the rounded ends
    // previously inherited from the cue stick on the following frame.
    if (power > 0) ctx.lineCap = "round";
    ctx.beginPath();
    ctx.setLineDash([6, 6]);
    ctx.strokeStyle = "rgba(255,255,255,0.85)";
    ctx.lineWidth = 2;
    ctx.moveTo(px, py);
    ctx.lineTo(px + Math.cos(ang) * len, py + Math.sin(ang) * len);
    ctx.stroke();
    ctx.setLineDash([]);
    // Cue-stick stub behind the ball (opposite the shot direction), scaled by pull.
    if (power > 0) {
      const back = (POOL_BALL_R * 2 + power * POOL_TABLE_W * 0.45) * POOL_SCALE;
      ctx.beginPath();
      ctx.strokeStyle = "#d9b27a";
      ctx.lineWidth = 5;
      ctx.moveTo(px - Math.cos(ang) * (POOL_BALL_R * POOL_SCALE + 4), py - Math.sin(ang) * (POOL_BALL_R * POOL_SCALE + 4));
      ctx.lineTo(px - Math.cos(ang) * back, py - Math.sin(ang) * back);
      ctx.stroke();
    }
  }

  function drawBall(b: Pick<PoolBall, "id" | "kind" | "x" | "y">) {
    if (!ctx) return;
    const { px, py } = tuToPx(b.x, b.y);
    const r = POOL_BALL_R * POOL_SCALE;
    ctx.save();
    // Shadow.
    ctx.beginPath();
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.arc(px + 1.5, py + 2, r, 0, Math.PI * 2);
    ctx.fill();

    if (b.kind === "cue") {
      ctx.fillStyle = "#f4f1e8";
    } else {
      ctx.fillStyle = POOL_BALL_COLORS[b.id] ?? "#cccccc";
    }
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();

    // Stripe band.
    if (b.kind === "stripe") {
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = "#f4f1e8";
      ctx.fillRect(px - r, py - r * 0.45, r * 2, r * 0.9);
      ctx.fillStyle = POOL_BALL_COLORS[b.id] ?? "#cccccc";
      ctx.fillRect(px - r, py - r * 0.45, r * 2, 0); // no-op keep base
      ctx.restore();
    }

    // Number circle for non-cue balls.
    if (b.kind !== "cue") {
      paintPoolBallNumber(ctx, px, py, r, b.id);
    }
    // Highlight.
    ctx.beginPath();
    ctx.fillStyle = "rgba(255,255,255,0.35)";
    ctx.arc(px - r * 0.32, py - r * 0.32, r * 0.28, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // --- Banner / scoreboard / chooser DOM ---------------------------------
  function groupOf(id: string): "solid" | "stripe" | null {
    const s = poolState();
    return (s?.assignedGroups[id] as "solid" | "stripe" | undefined) ?? null;
  }

  function renderScoreboard() {
    if (!game) return;
    const p1 = game.player1;
    const p2 = game.player2;
    const me = selfId();
    const g1 = p1 ? groupOf(p1.sessionId) : null;
    const g2 = p2 ? groupOf(p2.sessionId) : null;
    scoreboard.innerHTML = "";
    const badge = (p: typeof p1, isSelf: boolean, grp: "solid" | "stripe" | null) => {
      const div = document.createElement("div");
      div.className = `game-player-badge ${isSelf ? "self" : ""}`;
      const name = document.createElement("span");
      name.className = "pool-pname";
      name.textContent = p ? (p.sessionId === POOL_AI_SESSION_ID ? "🤖 " + p.name : p.name) : "Waiting…";
      div.appendChild(name);
      if (grp) {
        const chip = document.createElement("span");
        chip.className = `pool-group-chip ${grp}`;
        chip.textContent = grp === "solid" ? "● Solids" : "◍ Stripes";
        div.appendChild(chip);
      }
      return div;
    };
    const vs = document.createElement("span");
    vs.className = "game-vs";
    vs.textContent = "VS";
    scoreboard.append(
      badge(p1, p1?.sessionId === me, g1),
      vs,
      badge(p2, p2?.sessionId === me, g2)
    );
  }

  function renderBanner() {
    const s = poolState();
    keyboard.sync();
    if (!game || game.status !== "playing" || !s) return;
    const ready = canShoot();
    const hand = ready && s.ballInHand ? controls : null;
    const problem = hand?.candidate?.issue;
    turn.classList.toggle("in-hand", !!hand);
    reposition.hidden = !hand?.origin && !hand?.canKeepPosition;
    const action = hand?.canKeepPosition ? "Keep position" : "Reposition";
    if (reposition.textContent !== action) reposition.textContent = action;
    banner.classList.toggle("active", ready);
    banner.classList.toggle("invalid", !!problem);
    const grp = groupOf(selfId());
    const prefix = !isSeated() ? "Spectating. " : grp
      ? `You are ${grp === "solid" ? "Solids ●" : "Stripes ◍"}. ` : "Table is open. ";

    let message: string;
    if (leaving) {
      message = "Leaving the table…";
    } else if (submitted !== undefined) {
      message = "Shot sent. Waiting for the table…";
    } else if (uncertain && !keyboard.open && !controls?.preview && !problem) {
      message = "Shot unconfirmed. Aim again to retry.";
    } else if (s.animating || replay.active) {
      message = "Balls rolling…";
    } else if (s.currentTurn === POOL_AI_SESSION_ID) {
      message = "🤖 Pool Bot is thinking…";
    } else if (hand) {
      if (problem === "ball") message = "Move clear of the other balls.";
      else if (problem === "pocket") message = "Move away from the pocket.";
      else if (problem === "rail") message = "Keep the cue inside the rails.";
      else if (keyboard.open) message = hand.origin ? "Choose angle and power, then shoot." : "Choose a clear cue position.";
      else message = hand.origin
        ? "Ball in hand. Pull back to aim, release to shoot."
        : "Ball in hand. Drag to place the cue.";
    } else if (keyboard.open) {
      message = "Choose angle and power, then shoot.";
    } else if (isMyTurn()) {
      message = "Your shot — drag back from the cue ball to aim & set power, release to shoot.";
    } else {
      const other = game.player1?.sessionId === s.currentTurn ? game.player1?.name : game.player2?.name;
      message = `${other ?? "Opponent"}'s shot…`;
    }
    const text = hand ? message : prefix + message;
    if (banner.textContent !== text) banner.textContent = text;
  }

  function renderTray(balls: PoolBall[]) {
    tray.innerHTML = "";
    const potted = balls.filter((b) => b.pocketed && b.id !== 0);
    if (potted.length === 0) {
      tray.style.display = "none";
      return;
    }
    tray.style.display = "flex";
    const label = document.createElement("span");
    label.className = "pool-tray-label";
    label.textContent = "Potted:";
    tray.appendChild(label);
    for (const b of potted.sort((a, c) => a.id - c.id)) {
      const dot = document.createElement("span");
      dot.className = `pool-tray-ball ${b.kind}`;
      dot.style.setProperty("--bc", POOL_BALL_COLORS[b.id] ?? "#ccc");
      dot.textContent = String(b.id);
      tray.appendChild(dot);
    }
  }

  function renderChooser() {
    chooser.innerHTML = "";
    if (!game) return;
    // Show the entry chooser only to seat-1 host while waiting for an opponent
    // (i.e. they joined the idle table in the default GROUP mode). This lets
    // them pick: keep waiting for a friend, or switch to solo-vs-Bot.
    const me = selfId();
    const isHost = game.player1?.sessionId === me && !game.player2;
    const waitingGroup = game.status === "waiting" && isHost && !game.vsAi;
    if (!waitingGroup) {
      chooser.style.display = "none";
      return;
    }
    chooser.style.display = "flex";

    const intro = document.createElement("p");
    intro.className = "pool-chooser-intro";
    intro.textContent = "How do you want to play?";
    chooser.appendChild(intro);

    const row = document.createElement("div");
    row.className = "pool-chooser-row";

    const aiBtn = document.createElement("button");
    aiBtn.className = "pool-choose-btn primary";
    aiBtn.innerHTML = "🤖<span>Play vs Bot</span>";
    const { id, turnId } = game;
    aiBtn.addEventListener("click", () => callbacks.onJoinGame?.(id, "ai", turnId));

    const friendBtn = document.createElement("button");
    friendBtn.className = "pool-choose-btn";
    friendBtn.innerHTML = "👥<span>Play with a friend</span>";
    friendBtn.title = "Wait for a second player to walk up and join";
    friendBtn.disabled = true; // already in this (default) mode; just keep waiting

    row.append(aiBtn, friendBtn);
    chooser.appendChild(row);

    const wait = document.createElement("div");
    wait.className = "pool-chooser-wait";
    wait.innerHTML = `<span class="lobby-spinner small"></span> Waiting for a friend to join…`;
    chooser.appendChild(wait);
  }

  function renderOver() {
    if (!game || game.status !== "gameover") {
      overBanner.style.display = "none";
      return;
    }
    overBanner.style.display = "flex";
    overBanner.innerHTML = "";
    const me = selfId();
    const h = document.createElement("h3");
    if (game.winnerSessionId === me) {
      h.textContent = "VICTORY!";
      h.style.color = "#3ecf6e";
      h.className = "banner-victory";
    } else if (game.winnerSessionId == null) {
      h.textContent = "GAME OVER";
      h.style.color = "#e6ecf2";
    } else {
      h.textContent = "DEFEAT";
      h.style.color = "#ef6258";
    }
    const reason = document.createElement("div");
    reason.className = "game-over-stats";
    const s = poolState();
    const r = s?.lastEvent?.reason;
    const forfeit = !game.player1 || !game.player2;
    reason.textContent = forfeit
      ? "Your opponent left. Wait for a friend or start a new rack with the bot."
      : r === "illegal-8-loss" ? "The 8-ball was sunk illegally."
      : r === "win" ? "8-ball sunk cleanly." : "";

    const actions = document.createElement("div");
    actions.className = "pool-over-actions";

    // Keep the result visible and retryable until the server accepts a new rack.
    if (isSeated() && (!forfeit || callbacks.onJoinGame)) {
      const { id, turnId } = game;
      const again = document.createElement("button");
      again.className = "game-over-btn primary";
      again.textContent = forfeit ? "Play vs Bot" : "Play again";
      again.addEventListener("click", () => {
        if (forfeit) callbacks.onJoinGame?.(id, "ai", turnId);
        else callbacks.onGameInput(id, { rematch: true }, turnId);
      });
      actions.appendChild(again);
    }

    const btn = document.createElement("button");
    btn.className = "game-over-btn";
    btn.textContent = "Return to Office";
    btn.addEventListener("click", leave);
    actions.appendChild(btn);

    overBanner.append(h, reason, actions);
  }

  function syncPowerMeter() {
    const aimPower = controls?.preview?.power ?? 0;
    const show = canShoot() && !!controls?.preview && (controls.pointerId !== undefined || controls.keyboardActive);
    powerWrap.style.visibility = show ? "visible" : "hidden";
    powerLabel.style.visibility = show ? "visible" : "hidden";
    const pct = Math.round(Math.max(0, Math.min(1, aimPower)) * 100);
    powerFill.style.setProperty("--pool-power", `${pct}%`);
    powerLabel.textContent = `Power ${pct}%`;
  }

  // The banner, chooser and tray can change without changing table pixels.
  function syncDom() {
    if (!game) return;
    const playing = game.status === "playing";
    playArea.style.display = playing ? "flex" : "none";
    turn.hidden = !playing;
    renderScoreboard();
    renderBanner();
    renderChooser();
    renderTray(renderBalls);
    renderOver();
    syncPowerMeter();
  }

  function update(next: ActiveGame) {
    if (next === game) return;
    if (game && samePoolSeats(game, next) && game.turnId === next.turnId && (leaving || submitted !== undefined)) return;
    const wasPlaying = replay.active;
    const result = replay.receive(game, next, !document.hidden && !reducedMotion());
    if (result === "ignore") return;
    clearSubmission();
    leaving = false;
    const replace = !game || !samePoolSeats(game, next) || game.turnId !== next.turnId || wasPlaying;
    const previous = poolState();
    const origin = controls?.origin;
    const clearAim = !!controls?.preview || !!controls?.candidate;
    // A queued shot must not reset the current frame or its clock.
    if (replace && result !== "queue") stopPaint();
    resetGesture();
    game = next;
    const s = poolState();
    controls = game.status === "playing" && s && isMyTurn() ? new PoolControls(s) : null;
    const balls = s?.balls ?? [];
    const moved = balls.length !== renderBalls.length || balls.some((b, i) => {
      const old = renderBalls[i];
      return old.id !== b.id || old.kind !== b.kind || old.x !== b.x || old.y !== b.y || old.pocketed !== b.pocketed;
    });
    if (!replay.active && moved) renderBalls = balls.map(b => ({ ...b }));
    syncDom();
    const cueChanged = origin?.x !== controls?.origin?.x || origin?.y !== controls?.origin?.y ||
      previous?.ballInHand !== s?.ballInHand || previous?.animating !== s?.animating;
    if (replace || replay.active || moved || clearAim || cueChanged) requestPaint();
  }

  return {
    update,
    requestPaint,
    get turnId() { return game?.turnId; },
    beginLeave() {
      leaving = true;
      clearSubmission();
      stopPaint();
      finishReplay();
      cancelGesture();
    },
    destroy() {
      clearSubmission();
      leaving = true;
      stopPaint();
      resetGesture();
      controls = null;
      game = null;
      replay.clear();
      motion.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("lostpointercapture", onPointerCancel);
      canvas.removeEventListener("contextrestored", requestPaint);
      canvas.removeEventListener("blur", interruptDrag);
      canvas.removeEventListener("focusout", interruptDrag);
      reposition.removeEventListener("click", onReposition);
      dialog.removeEventListener("focusin", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointerdown", onOtherPointer, true);
      window.removeEventListener("blur", onBlur);
    },
  };
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
