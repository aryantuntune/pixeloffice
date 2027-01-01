// ---------------------------------------------------------------------------
// Public game-layer entry point. This is the ONLY surface the UI layer touches
// (CONTRACT.md: game <-> UI boundary). It boots a Phaser game with the office
// scene and returns an imperative handle the UI bridge drives from network
// messages. The game owns the local avatar; the UI never reaches into Phaser.
//
// Pure rendering layer: NO network, NO presence/meeting business logic here.
// ---------------------------------------------------------------------------

import Phaser from "phaser";
import type { Direction, PlayerSnapshot, PresenceState } from "@pixeloffice/shared";
import { BG_COLOR_NUM } from "./constants";
import { OfficeScene } from "./scene";
import type { WalkControls } from "./walk-input";
import type { DisplayFloor } from "../floor-display";
import type { FloorRenderer } from "../floor-view";
import type { PlayRect } from "../office-viewport";
import type { StationAction } from "../interactions";
import type { TableChoices } from "../station-actions";

export interface OfficeGameHandle extends FloorRenderer {
  readonly walk: WalkControls;
  addPlayer(p: PlayerSnapshot): void; // remote players only
  removePlayer(sessionId: string): void;
  /** Apply a profile change (name/department/avatar) to any player, incl. self. */
  updatePlayer(
    sessionId: string,
    profile: { name: string; department: PlayerSnapshot["department"]; avatarId: PlayerSnapshot["avatarId"] },
  ): void;
  movePlayer(sessionId: string, x: number, y: number, dir: Direction, moving: boolean): void;
  teleportPlayer(sessionId: string, x: number, y: number): void; // may target self
  setPresence(sessionId: string, state: PresenceState): void; // also accepts self sessionId
  showChatBubble(sessionId: string, text: string): void; // also accepts self sessionId
  /** Lock keyboard movement while the user is typing in the HUD (chat focus). */
  setInputLocked(locked: boolean): void;
  queueStationAction(action: StationAction): void;
  confirmStationJoin(gameId: string): void;
  /** Pop an emote bubble above an avatar's name tag (also accepts self sessionId). */
  showEmote(sessionId: string, emote: string): void;
  /** Smooth-pan the camera to an avatar, then resume following self. Never moves avatars. */
  panToPlayer(sessionId: string): void;
  /**
   * Smooth-pan the camera to the nearest elevator/portal on the CURRENT floor,
   * then resume following self. Camera-only — never moves the avatar (the player
   * must still walk into the elevator). No-op (returns false) on a floor with no
   * portals.
   */
  panToNearestPortal(): boolean;
  /** Refresh parent size/position after responsive HUD bounds change. */
  refreshViewport(): void;
  /** Desktop HUD panels, measured only when their layout changes. */
  setLabelObstacles(rects: PlayRect[]): void;
  /** Set the camera zoom (clamped to ZOOM_MIN..ZOOM_MAX) with a smooth tween. */
  setZoom(zoom: number): void;
  /** Show/hide every NPC avatar (sprite, shadow, tag, badge, bubbles). */
  setNpcVisibility(visible: boolean): void;
  /** When on, skip decorative tweens (emote bounce, camera pan, dust, steam). */
  setReducedMotion(on: boolean): void;
  setOfficeShortcuts(enabled: boolean): void;
  /** The floor id currently being rendered (for a minimap / floor readout). */
  currentFloorId(): string;
  /** Read a generated sprite for a local plan view. */
  texture(key: string): HTMLCanvasElement | null;
  destroy(): void;
}

export interface CreateGameOptions {
  parent: HTMLElement;
  self: PlayerSnapshot; // the game creates and controls the local avatar itself
  /** Legacy geometry may arrive up front. Otherwise defer drawing until the first accepted frame. */
  floor?: DisplayFloor;
  waitForFloor?: boolean;
  placedGames?: boolean;
  /** Read at scene start in case the preference changed while Phaser booted. */
  initialReducedMotion?(): boolean;
  initialOfficeShortcuts?(): boolean;
  onLocalMove(x: number, y: number, dir: Direction, moving: boolean): void;
  /** Transient local feedback only. No occupant details or coordinates. */
  onPathOccupied?(active: boolean): void;
  onAreaChange?(areaName: string): void; // local player entered a named area ("Hallway" when none)
  onInteractPrompt?(prompt: string | null, gameId?: string, action?: StationAction): void;
  canActivateStation?(action: StationAction): boolean;
  stationShortcut?(offer: TableChoices): StationAction | undefined;
  onTableChoices?(offer: TableChoices): void;
  onGameInteract?(gameId: string): void;
  /** Local player activated a department's white table. */
  onWhiteboardInteract?(department: string): void;
  /** The local user double-clicked their own avatar (open the profile modal). */
  onProfileOpen?(): void;
  /** Capture the exact visible teammate and current owner before the native click. */
  preparePeerProfile?(peer: PlayerSnapshot): (() => void) | undefined;
  onLocateEnd?(): void;
}

export function createOfficeGame(opts: CreateGameOptions): Promise<OfficeGameHandle> {
  return new Promise((resolve) => {
    const scene = new OfficeScene();

    const game = new Phaser.Game({
      type: Phaser.AUTO,
      parent: opts.parent,
      backgroundColor: BG_COLOR_NUM,
      pixelArt: true,
      roundPixels: true,
      // Native taps need a click. Phaser's touch capture suppresses it, and
      // enabling both touch and compatibility mouse input doubles self presses.
      input: { touch: false },
      scale: {
        mode: Phaser.Scale.RESIZE,
        autoCenter: Phaser.Scale.CENTER_BOTH,
      },
      render: { antialias: false },
      // No scene in the config: scenes given here auto-start with empty data,
      // which would run init() before we can hand it the self snapshot.
    });

    const callbacks = {
      onPathOccupied: opts.onPathOccupied,
      onLocalMove: opts.onLocalMove,
      onAreaChange: (areaName: string) => opts.onAreaChange?.(areaName),
      onInteractPrompt: opts.onInteractPrompt,
      canActivateStation: opts.canActivateStation,
      stationShortcut: opts.stationShortcut,
      onTableChoices: opts.onTableChoices,
      onProfileOpen: () => opts.onProfileOpen?.(),
      preparePeerProfile: opts.preparePeerProfile,
      onLocateEnd: () => opts.onLocateEnd?.(),
    };

    // Listen for interact event from the scene and bridge it to the UI
    game.events.on("lounge-game-interact", (gameId: string) => {
      opts.onGameInteract?.(gameId);
    });
    game.events.on("whiteboard-interact", (department: string) => {
      opts.onWhiteboardInteract?.(department);
    });

    // Resolve only once the scene's create() has built the local avatar, so the
    // UI bridge can safely target self (teleport/presence) from the first message.
    game.events.once("office-ready", () => {
      resolve(makeHandle(game, scene));
    });

    // Add the scene WITHOUT auto-start, then start it with the local snapshot
    // + callbacks so init() always receives its data.
    game.events.once(Phaser.Core.Events.READY, () => {
      game.scene.add("office", scene, false);
      game.scene.start("office", {
        self: opts.self, cb: callbacks, floor: opts.floor, waitForFloor: opts.waitForFloor,
        placedGames: opts.placedGames,
        reducedMotion: opts.initialReducedMotion?.(),
        officeShortcuts: opts.initialOfficeShortcuts?.(),
      });
    });
  });
}

function makeHandle(game: Phaser.Game, scene: OfficeScene): OfficeGameHandle {
  return {
    walk: scene.walk,
    addPlayer(p) {
      scene.apiAddPlayer(p);
    },
    removePlayer(sessionId) {
      scene.apiRemovePlayer(sessionId);
    },
    updatePlayer(sessionId, profile) {
      scene.apiUpdatePlayer(sessionId, profile);
    },
    movePlayer(sessionId, x, y, dir, moving) {
      scene.apiMovePlayer(sessionId, x, y, dir, moving);
    },
    teleportPlayer(sessionId, x, y) {
      scene.apiTeleportPlayer(sessionId, x, y);
    },
    setPresence(sessionId, state) {
      scene.apiSetPresence(sessionId, state);
    },
    showChatBubble(sessionId, text) {
      scene.apiShowBubble(sessionId, text);
    },
    setInputLocked(locked) {
      scene.setInputLocked(locked);
    },
    queueStationAction(action) {
      scene.queueInteraction(action);
    },
    confirmStationJoin(gameId) {
      scene.confirmStationJoin(gameId);
    },
    showEmote(sessionId, emote) {
      scene.apiShowEmote(sessionId, emote);
    },
    panToPlayer(sessionId) {
      scene.apiPanToPlayer(sessionId);
    },
    panToNearestPortal() {
      return scene.apiPanToNearestPortal();
    },
    refreshViewport() {
      // Also refresh when only the parent position changes; pointer mapping
      // must use the new canvas origin, not the former full-screen offset.
      if (game.scale.getParentBounds()) game.scale.refresh();
    },
    setZoom(zoom) {
      scene.apiSetZoom(zoom);
    },
    setLabelObstacles(rects) {
      scene.apiSetLabelObstacles(rects.map(r => ({
        x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top,
      })));
    },
    setNpcVisibility(visible) {
      scene.apiSetNpcVisibility(visible);
    },
    setReducedMotion(on) {
      scene.apiSetReducedMotion(on);
    },
    setOfficeShortcuts(enabled) {
      scene.apiSetOfficeShortcuts(enabled);
    },
    setFloorPending(pending) {
      scene.setFloorPending(pending);
    },
    setActiveFloor(read, done) {
      scene.apiLoadFloor(read, done);
    },
    texture(key) {
      const image = game.textures.exists(key) ? game.textures.get(key).getSourceImage() : null;
      return image instanceof HTMLCanvasElement ? image : null;
    },
    currentFloorId() {
      return scene.apiCurrentFloorId();
    },
    destroy() {
      // Explicitly release the WebGL context. Phaser's WebGLRenderer.destroy()
      // nulls its GL wrappers but never calls loseContext(), so the orphaned
      // context only frees on (non-deterministic) GC. Browsers cap live WebGL
      // contexts (~16 in Chrome); since we destroy+recreate the whole game on
      // every reconnect, accumulating contexts can force-lose the live one and
      // break rendering. Capture gl BEFORE destroy (which nulls renderer.gl).
      const renderer = game.renderer as unknown as { gl?: WebGLRenderingContext | null };
      const gl = renderer?.gl ?? null;
      game.destroy(true);
      if (gl) {
        const ext = gl.getExtension("WEBGL_lose_context");
        ext?.loseContext();
      }
    },
  };
}
