// ---------------------------------------------------------------------------
// The Phaser office scene — pure rendering layer (plan rule: NO business logic).
//
// It renders the shared office map (floors, walls, furniture), draws every
// avatar (local + remote), runs Pokémon-Emerald-style grid-locked movement for
// the LOCAL avatar from keyboard input, and exposes imperative methods the UI
// bridge calls for remote players (add/remove/move/teleport/presence/bubble).
//
// The scene knows nothing about presence rules, meetings, the network, or the
// HUD. It receives facts (a presence STATE to pick an animation, a tile to walk
// to) and renders them. All callbacks back to the UI go through the options.
// ---------------------------------------------------------------------------

import Phaser from "phaser";
import { bindOfficeKeys } from "./keyboard-holds";
import { WalkInput } from "./walk-input";
import { bindAvatarPress } from "./avatar-press";
import { avatarAt } from "./avatar-hit";
import { createFloorLayer, floorKeys, floorTiles } from "./floor-tiles";
import { fitSign, portalSign, roomSign, signPlanner, signText } from "./room-signs";
import { wallFinish } from "./wall-faces";
import { AvatarLabels, type AvatarTag } from "./avatar-labels";
import type { Box } from "./label-layout";
import type { BadgeSymbol } from "./office-symbols";
import { InteractionPrompts, type StationAction } from "../interactions";
import type { TableChoices } from "../station-actions";
import { onFloor, type DisplayFloor } from "../floor-display";
import type { FloorFrame } from "../floor-view";
import {
  EMOTES,
  PresenceState,
  areaAt,
  buildOfficeMap,
  isWalkable,
  type Direction,
  type Floor,
  type PlayerSnapshot,
  type Portal,
} from "@pixeloffice/shared";
import { FloorFraming } from "./floor-camera";
import { LocalMoveOutput } from "./local-move-output";
import {
  ARROW_KEYS,
  BG_COLOR_NUM,
  CAMERA_ZOOM,
  DEPTH_AREA_LABEL,
  DEPTH_ENTITY_BASE,
  DEPTH_FLOOR,
  DEPTH_RUG,
  DEPTH_WALL,
  FLOOR_FADE_MS,
  INTERACT_KEY_CODE,
  PAN_MS,
  PAN_RESUME_MS,
  STEP_MS,
  WALK_KEYS,
  TILE,
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_TWEEN_MS,
} from "./constants";
import {
  TEX,
  animKey,
  buildAllTextures,
  frameIndex,
  SEATED_FRAME,
  installVariants,
  type SheetDir,
} from "./textures";
import { installOfficeSymbols } from "./symbol-texture";
import { availablePiece, furniturePlan } from "./furniture-plan";
import { chairTiles } from "./chair-poses";

/** Direction -> (dx,dy) in tiles. */
const DIR_VEC: Record<Direction, { dx: number; dy: number }> = {
  up: { dx: 0, dy: -1 },
  down: { dx: 0, dy: 1 },
  left: { dx: -1, dy: 0 },
  right: { dx: 1, dy: 0 },
};

/** Presence states that should play the idle ("anchored") pose, never walk. */
function poseDirFor(dir: Direction): SheetDir {
  return dir as SheetDir;
}

interface Avatar {
  snap: PlayerSnapshot;
  sprite: Phaser.GameObjects.Sprite;
  shadow: Phaser.GameObjects.Image; // soft ellipse under the feet
  nameTag: AvatarTag;
  /** In-flight grid step tween, if any (remote interpolation / local step). */
  stepTween?: Phaser.Tweens.Tween;
  /** Whether the avatar is mid-step (controls walk vs idle anim). */
  walking: boolean;
  /** A committed walk can outlast its tween until the terminal stop arrives. */
  pose: "walking" | "standing" | "seated";
}

export interface SceneCallbacks {
  onLocalMove(x: number, y: number, dir: Direction, moving: boolean): void;
  onPathOccupied?(active: boolean): void;
  onAreaChange(areaName: string): void;
  onInteractPrompt?(prompt: string | null, gameId?: string, action?: StationAction): void;
  canActivateStation?(action: StationAction): boolean;
  stationShortcut?(offer: TableChoices): StationAction | undefined;
  onTableChoices?(offer: TableChoices): void;
  /** Local user double-clicked their own avatar (open the profile modal). */
  onProfileOpen?(): void;
  preparePeerProfile?(peer: PlayerSnapshot): (() => void) | undefined;
  onLocateEnd?(): void;
}

const BADGE_FOR: Record<PresenceState, BadgeSymbol | undefined> = {
  [PresenceState.AVAILABLE]: undefined,
  [PresenceState.IN_MEETING]: "CALENDAR",
  [PresenceState.FOCUS]: "HEADPHONES",
  [PresenceState.BREAK]: "COFFEE",
  [PresenceState.AWAY]: "AWAY",
  [PresenceState.OFFLINE]: undefined,
  [PresenceState.UNKNOWN]: undefined,
};

export class OfficeScene extends Phaser.Scene {
  // The geometry currently being rendered. Defaults to the legacy single-floor
  // map (back-compat: a caller that never supplies a Floor keeps the old office).
  // A Floor is a structural superset of OfficeMap, so this holds either.
  private map!: DisplayFloor;
  private chairs = new Set<number>();
  /** Portals on the current floor (empty for a plain single-floor OfficeMap). */
  private portals: Portal[] = [];
  /** The current floor id (for the UI bridge / minimap). Defaults to "ground". */
  private floorId = "ground";
  private floorLayer?: Phaser.Tilemaps.Tilemap;
  // Non-tilemap world objects have separate lifetimes from avatars.
  private worldObjects: Phaser.GameObjects.GameObject[] = [];
  private flickerTimer?: Phaser.Time.TimerEvent;
  private avatars = new Map<string, Avatar>();
  private peerPress?: ReturnType<typeof bindAvatarPress<Avatar>>;
  private furnitureImages: Phaser.GameObjects.Image[] = [];
  private labels?: AvatarLabels;
  private selfId = "";
  private selfStart!: PlayerSnapshot;
  private cb!: SceneCallbacks;
  private prompts?: InteractionPrompts;
  private placedGames = false;

  private cursors!: Record<Direction, Phaser.Input.Keyboard.Key>;
  private wasd!: Record<Direction, Phaser.Input.Keyboard.Key>;
  private officeShortcuts = true;
  /** While another control owns input, the local avatar ignores key presses. */
  private inputLocked = false;
  private floorPending = false;
  private floorGeneration = 0;
  private pendingFade?: {
    camera: Phaser.Cameras.Scene2D.Camera;
    atBlack: () => void;
    finishNow: () => void;
  };
  private lastArea = "Hallway";
  /** Timestamp of the last pointerdown on the self avatar (double-click detect). */
  private lastSelfClickAt = 0;
  /** Furniture pieces that flip between base/alt textures for a glow flicker. */
  private flickerPieces: { img: Phaser.GameObjects.Image; base: string; alt: string }[] = [];
  private releaseVariants?: () => void;
  private flickerOn = false;
  private steamEmitters: Phaser.GameObjects.Particles.ParticleEmitter[] = [];
  private reducedMotion = false;
  private npcVisible = true;
  private readonly framing = new FloorFraming();
  private locating?: { x: number; y: number; sessionId?: string; resume: Phaser.Time.TimerEvent };
  private keyE!: Phaser.Input.Keyboard.Key;
  private interaction?: { self: Avatar; action?: StationAction; revision: number; fromShortcut: boolean };
  private inputRevision = 0;
  private readonly moveOutput = new LocalMoveOutput(active => this.cb.onPathOccupied?.(active));
  readonly walk = new WalkInput(
    () => {
      const self = this.avatars.get(this.selfId);
      if (!self || this.inputLocked || this.floorPending || this.interaction || this.keyboardDirection()) return "locked";
      return self.walking ? "stepping" : "idle";
    },
    () => this.observeMovementKeys(),
  );
  private directionKeys: Phaser.Input.Keyboard.Key[] = [];

  constructor() {
    super({ key: "office" });
  }

  init(data: {
    self: PlayerSnapshot; cb: SceneCallbacks; floor?: DisplayFloor; waitForFloor?: boolean;
    reducedMotion?: boolean; placedGames?: boolean; officeShortcuts?: boolean;
  }): void {
    this.clearPendingInput();
    this.moveOutput.reset();
    this.selfStart = data.self;
    this.selfId = data.self.sessionId;
    this.cb = data.cb;
    this.placedGames = data.placedGames === true;
    this.reducedMotion = data.reducedMotion ?? false;
    this.officeShortcuts = data.officeShortcuts !== false;
    // A modern welcome has no geometry yet. Skip the starter map entirely
    // so that it cannot leak room labels, prompts, or a frame of wrong scenery.
    this.floorPending = data.waitForFloor ?? (!data.floor && data.self.floorId !== undefined);
    this.floorId = data.floor?.id ?? data.self.floorId ?? "ground";
    if (!this.floorPending) {
      this.map = data.floor ?? buildOfficeMap();
      this.prompts = new InteractionPrompts(this.map, this.cb.onInteractPrompt, this.placedGames);
      this.portals = data.floor?.portals ?? [];
    }
  }

  preload(): void {
    // All textures are generated at runtime (no asset files).
    buildAllTextures(this);
    installOfficeSymbols(this);
  }

  private refreshCameraBounds(): void {
    if (!this.map) return;
    const camera = this.cameras.main;
    const self = this.avatars.get(this.selfId);
    const resized = this.framing.update(
      camera, this.map.width * TILE, this.map.height * TILE, this.locating, this.labels?.obstacles, self?.snap,
    );
    if (!resized || this.locating) return;
    if (self) camera.centerOn(self.sprite.x, self.sprite.y);
  }

  create(): void {
    this.cameras.main.setZoom(CAMERA_ZOOM);
    this.cameras.main.setBackgroundColor(BG_COLOR_NUM);
    this.refreshCameraBounds();
    this.events.on(Phaser.Scenes.Events.PRE_RENDER, this.refreshCameraBounds, this);
    // Camera PRE_RENDER runs after bounds, pan and follow have all settled.
    const camera = this.cameras.main;
    const labels = this.labels = new AvatarLabels(this);
    labels.setPending(this.floorPending);
    labels.setReduced(this.reducedMotion);
    const render = () => labels.render(camera, this.locating?.sessionId);
    const event = Phaser.Cameras.Scene2D.Events.PRE_RENDER;
    camera.on(event, render);
    if (this.cb?.preparePeerProfile) {
      this.peerPress = bindAvatarPress(this.game.canvas, (x, y) => this.pickPeer(x, y),
        avatar => this.cb.preparePeerProfile?.(avatar.snap));
    }
    const release = () => {
      this.peerPress?.destroy();
      this.peerPress = undefined;
      this.retireFloorFade();
      camera.off(event, render);
      this.events.off(Phaser.Scenes.Events.DESTROY, release);
      labels.destroy();
      this.labels = undefined;
      this.avatars.clear();
    };
    this.events.once(Phaser.Scenes.Events.DESTROY, release);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, release);
    // A game may be destroyed directly without a prior scene shutdown.
    this.events.once(Phaser.Scenes.Events.DESTROY, this.dropFloor, this);
    this.events.once(Phaser.Scenes.Events.DESTROY, this.retireOfficeKeys, this);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.events.off(Phaser.Scenes.Events.DESTROY, this.dropFloor, this);
      this.events.off(Phaser.Scenes.Events.DESTROY, this.retireOfficeKeys, this);
      this.retireOfficeKeys();
      this.events.off(Phaser.Scenes.Events.PRE_RENDER, this.refreshCameraBounds, this);
      this.framing.reset();
      this.locating = undefined;
      this.teardownWorld();
    });

    if (!this.floorPending) {
      this.drawWorld();
      const self = this.spawnAvatar(this.selfStart, true);
      this.cameras.main.startFollow(self.sprite, true, 0.15, 0.15);
      this.reportArea(self);
    }

    // Phaser's captures cancel browser defaults on window, even when a form
    // owns input. Observe only office keys and leave native editing intact.
    const kb = this.input.keyboard!;
    const directions = (codes: Record<Direction, number>) => ({
      up: kb.addKey(codes.up, false),
      down: kb.addKey(codes.down, false),
      left: kb.addKey(codes.left, false),
      right: kb.addKey(codes.right, false),
    });
    this.cursors = directions(ARROW_KEYS);
    this.wasd = directions(WALK_KEYS);
    this.keyE = kb.addKey(INTERACT_KEY_CODE, false);
    this.directionKeys = [
      this.cursors.up, this.cursors.down, this.cursors.left, this.cursors.right,
      this.wasd.up, this.wasd.down, this.wasd.left, this.wasd.right,
    ];
    // Reset an orphaned repeat before any direction observer reads it.
    bindOfficeKeys(this, [...this.directionKeys, this.keyE], () => {
      this.clearPendingInput();
      this.observeMovementKeys();
    });
    this.keyE.on("down", this.pressInteraction, this);
    for (const key of this.directionKeys) {
      key.on("down", this.observeMovementKeys, this);
      key.on("up", this.observeMovementKeys, this);
    }

    // The handle can accept an initial floor now.
    this.game.events.emit("office-ready");
  }

  update(): void {
    if (this.inputLocked || this.floorPending) return;

    const self = this.avatars.get(this.selfId);
    const press = this.interaction;
    this.interaction = undefined;
    const dir = self && !self.walking && !press
      ? this.walk.take(this.keyboardDirection()) : this.pollDirection();
    this.moveOutput.observe(dir);
    if (!self || self.walking) return;
    if (press) {
      if (press.self !== self || press.revision !== this.inputRevision) return;
      this.moveOutput.clearCue();
      this.settleLocal(self);
      // Settling can synchronously reset input, even if the same tile is
      // immediately restored. Every arrival also owns a new action object.
      const action = press.action;
      if (!action || press.revision !== this.inputRevision || this.avatars.get(this.selfId) !== self ||
          this.prompts?.actionAt(self.snap, action) !== action || this.cb.canActivateStation?.(action) === false) return;
      if ("choices" in action) this.cb.onTableChoices?.(action);
      else if ("department" in action) this.game.events.emit("whiteboard-interact", action.department);
      else if (this.prompts.beginJoin(action, performance.now())) {
        this.game.events.emit("lounge-game-interact", action.gameId);
      }
      return;
    }

    if (!dir) {
      // A release between tween completion and this frame still owes the
      // last committed tile its idle wire pose.
      this.settleLocal(self);
      return;
    }

    // Any local movement input cancels a pan-to-player and snaps the camera
    // back to following the local avatar (human agency: the user is in control).
    if (this.locating) this.resumeFollowSelf();

    const { dx, dy } = DIR_VEC[dir];
    const nx = self.snap.x + dx;
    const ny = self.snap.y + dy;
    const walkable = isWalkable(this.map, nx, ny);
    const occupant = walkable ? this.occupantAt(nx, ny) : undefined;
    if (!walkable || occupant) {
      // Keep checking the destination while held: a coworker can move away.
      // Face the obstacle once per deliberate hold/turn, including a stop
      // after a walking step in the same direction.
      const hidden = !this.npcVisible && occupant?.snap.isNpc === true;
      if (this.moveOutput.turnBlocked(self.snap.x, self.snap.y, dir, hidden)) {
        self.snap.dir = dir;
        this.applyFacing(self);
        this.cb.onLocalMove(self.snap.x, self.snap.y, dir, false);
      }
      return;
    }

    this.stepLocal(self, nx, ny, dir);
  }

  // -------------------------------------------------------------------------
  // World rendering
  // -------------------------------------------------------------------------

  /** Track a world-layer object so a floor swap can tear it down later. */
  private track<T extends Phaser.GameObjects.GameObject>(obj: T): T {
    this.worldObjects.push(obj);
    return obj;
  }

  private drawWorld(arrivals: FloorFrame["arrivals"] = []): void {
    const tiles = floorTiles(this.map);
    this.floorLayer = createFloorLayer(this, tiles);
    if (!this.floorLayer) {
      // A renderer that refuses the layer can still show the same office.
      tiles.forEach((row, y) => row.forEach((id, x) => {
        this.track(this.add.image(x * TILE, y * TILE, floorKeys[id]).setOrigin(0, 0).setDepth(DEPTH_FLOOR));
      }));
    }

    // Static, floor-bound signs: nearer the top edge where space permits.
    const signAt = signPlanner(this.map, this.portals, arrivals);
    for (const a of this.map.areas) {
      const { text, letterSpacing } = roomSign(a);
      const label = this.add.text(
        (a.x + a.w / 2) * TILE,
        (a.y + 0.45) * TILE,
        text,
        {
          fontFamily: "monospace",
          fontSize: "12px",
          letterSpacing,
          color: "#24332e",
          backgroundColor: "#e9e4ce",
          padding: { x: 5, y: 2 },
        },
      );
      const point = fitSign(label, a.w * TILE) ? signAt(a, label.width) : null;
      if (!point) { label.destroy(); continue; }
      label.setPosition(point.x, point.y).setOrigin(0.5, 0.5).setDepth(DEPTH_AREA_LABEL);
      this.track(label);
    }

    const finish = wallFinish(this.map);
    for (const w of this.map.walls) {
      const tex = finish(w.x, w.y);
      this.track(this.add.image(w.x * TILE, w.y * TILE, tex).setOrigin(0, 0).setDepth(DEPTH_WALL));
    }

    const { pieces, variants } = furniturePlan(this.map.furniture, this.prompts?.boardArtwork(this.map));
    const { release, unavailable } = installVariants(this, variants);
    this.releaseVariants = release;
    for (const piece of pieces) {
      const { frame, footprint, image, backing, ground, foot, steam } = availablePiece(piece, unavailable);
      const depth = ground ? DEPTH_RUG : DEPTH_ENTITY_BASE + piece.drawAt;
      if (backing !== undefined) {
        const { x, y, w, h } = footprint;
        const base = this.add.graphics().setDepth(depth);
        base.fillStyle(0x232632).fillRect(x, y, w, h);
        base.fillStyle(backing).fillRect(x + 2, y + 2, w - 4, h - 4);
        this.track(base);
      }
      const img = this.add.image(image.x, image.y, frame.key).setOrigin(0, 0).setDepth(depth);
      if (backing !== undefined) img.setDisplaySize(image.w, image.h);
      this.track(img);
      if (!ground) this.furnitureImages.push(img);
      if (frame.alt) this.flickerPieces.push({ img, base: frame.key, alt: frame.alt });
      if (steam && this.steamEmitters.length < 24) this.spawnSteam(steam.x, steam.y, foot);
    }

    // Portals: a soft glowing pad on the floor under each elevator/stairs tile so
    // the player can see where the inter-floor link is even if no elevator
    // furniture was seeded there. Walking onto it is a normal MOVE; the SERVER
    // performs the floor change (human agency — the game decides no floor logic).
    this.drawPortalPads(signAt);
    this.chairs = chairTiles(this.map, this.portals, pieces);
    this.labels?.setSigns(this.worldObjects.filter((object): object is Phaser.GameObjects.Text =>
      object instanceof Phaser.GameObjects.Text && object.depth === DEPTH_AREA_LABEL));

    // Drive the cheap 2-frame glow flicker on a slow shared timer.
    if (this.flickerPieces.length) {
      this.flickerTimer = this.time.addEvent({
        delay: 480,
        loop: true,
        paused: this.reducedMotion,
        callback: () => this.setFlicker(!this.flickerOn),
      });
    }
  }

  /** Draw a subtle glowing pad marker on each portal tile (under furniture). */
  private drawPortalPads(signAt: ReturnType<typeof signPlanner>): void {
    for (const p of this.portals) {
      const g = this.add.graphics();
      const cx = p.x * TILE + TILE / 2;
      const cy = p.y * TILE + TILE / 2;
      g.fillStyle(0xffd24a, 0.12);
      g.fillCircle(cx, cy, TILE * 0.46);
      g.lineStyle(1, 0xffd24a, 0.35);
      g.strokeCircle(cx, cy, TILE * 0.42);
      g.setDepth(DEPTH_RUG); // above the floor, below furniture/avatars
      this.track(g);
      // Real destination data only. A compact static enamel sign sits near
      // the lift; it never creates a hotspot, changes movement, or covers a person.
      const title = p.label || p.toFloorId;
      const short = signText(title, 23);
      const label = this.add.text(0, 0, short, { fontFamily: "sans-serif", fontSize: "10px",
        color: "#fff8df", backgroundColor: "#375249", padding: { x: 4, y: 2 } });
      const point = portalSign(signAt, this.map, p, label);
      if (!point) label.destroy();
      else this.track(label.setPosition(point.x,point.y).setOrigin(.5,.5).setDepth(DEPTH_AREA_LABEL));
    }
  }

  /** Toggle glowing-screen / LED furniture between its base + alt texture. */
  private setFlicker(on: boolean): void {
    if (this.flickerOn === on) return;
    this.flickerOn = on;
    for (const f of this.flickerPieces) f.img.setTexture(on ? f.alt : f.base);
  }

  /** Tiny capped steam wisps rising from a coffee machine tile. */
  private spawnSteam(x: number, y: number, foot: number): void {
    const emitter = this.add.particles(x, y, TEX.steam, {
      speedY: { min: -14, max: -8 },
      speedX: { min: -3, max: 3 },
      lifespan: 1400,
      frequency: 700, // capped + cheap: ~2 live wisps at a time
      scale: { start: 0.9, end: 0.2 },
      alpha: { start: 0.55, end: 0 },
      quantity: 1,
    });
    emitter.setDepth(DEPTH_ENTITY_BASE + foot + 2);
    this.steamEmitters.push(emitter);
    if (this.reducedMotion) emitter.stop();
  }

  /** One-shot dust puff burst at a tile centre (teleport feedback). */
  private dustPuff(tileX: number, tileY: number): void {
    if (this.reducedMotion) return; // decorative only
    const x = tileX * TILE + TILE / 2;
    const y = tileY * TILE + TILE / 2 + 6;
    const emitter = this.add.particles(x, y, TEX.dust, {
      speed: { min: 20, max: 50 },
      angle: { min: 200, max: 340 },
      lifespan: 420,
      scale: { start: 1, end: 0.2 },
      alpha: { start: 0.9, end: 0 },
      gravityY: 30,
      quantity: 8,
      emitting: false,
    });
    emitter.setDepth(DEPTH_ENTITY_BASE + (tileY + 1) * TILE + 3);
    emitter.explode(8);
    // Free the emitter shortly after its particles die.
    this.time.delayedCall(700, () => emitter.destroy());
  }

  // -------------------------------------------------------------------------
  // Avatars
  // -------------------------------------------------------------------------

  private pickPeer(x: number, y: number): Avatar | undefined {
    const camera = this.cameras.main;
    const self = this.avatars.get(this.selfId);
    if (!self || self.walking || this.inputLocked || this.floorPending || this.pendingFade ||
        !camera.visible || camera.fadeEffect.isRunning || camera.panEffect.isRunning ||
        camera.zoomEffect.isRunning) return;
    return avatarAt(this.avatars.values(), this.furnitureImages, this.selfId, camera, x, y);
  }

  private spawnAvatar(snap: PlayerSnapshot, isSelf: boolean): Avatar {
    const px = snap.x * TILE + TILE / 2;
    const py = snap.y * TILE + TILE / 2;

    // Soft drop shadow sits just below the feet, under the sprite.
    const shadow = this.add.image(px, py + 5, TEX.shadow);
    shadow.setOrigin(0.5, 0.5);

    const sprite = this.add.sprite(px, py, TEX.avatarSheet(snap.avatarId));
    sprite.setOrigin(0.5, 0.75); // feet near the tile centre
    sprite.setFrame(frameIndex(poseDirFor(snap.dir)));

    // Double-click the local avatar to open the profile modal.
    if (isSelf) {
      sprite.setInteractive({ useHandCursor: true });
      sprite.on("pointerdown", () => {
        const now = this.time.now;
        if (now - this.lastSelfClickAt < 350) {
          this.lastSelfClickAt = 0;
          this.cb.onProfileOpen?.();
        } else {
          this.lastSelfClickAt = now;
        }
      });
    }

    const nameTag = this.labels!.add(snap.sessionId, isSelf, snap.name, BADGE_FOR[snap.presence]);
    nameTag.setPosition(px, py);
    const avatar: Avatar = { snap: { ...snap }, sprite, shadow, nameTag, walking: false, pose: "standing" };
    this.avatars.set(snap.sessionId, avatar);
    this.applyDepth(avatar);
    this.applyFacing(avatar);
    this.refreshChair(snap.x, snap.y);
    // Newly joined NPCs respect the current hide-NPCs flag immediately.
    if (avatar.snap.isNpc && !this.npcVisible) this.applyAvatarVisibility(avatar, false);
    return avatar;
  }

  /** Show/hide every visual part of one avatar (sprite, shadow, tags, bubbles). */
  private applyAvatarVisibility(a: Avatar, visible: boolean): void {
    a.sprite.setVisible(visible);
    a.shadow.setVisible(visible);
    a.nameTag.setVisible(visible);
  }

  private applyDepth(a: Avatar): void {
    a.sprite.setDepth(DEPTH_ENTITY_BASE + a.sprite.y);
    a.shadow.setDepth(DEPTH_ENTITY_BASE + a.sprite.y - 1);
  }

  private canSit(a: Avatar): boolean {
    const { x, y, dir } = a.snap;
    if (this.floorPending || !this.chairs.size || dir !== "down" || !onFloor(this.map, a.snap) ||
        !this.chairs.has(y * this.map.width + x) ||
        a.sprite.x !== x * TILE + TILE / 2 || a.sprite.y !== y * TILE + TILE / 2) return false;
    for (const other of this.avatars.values()) {
      if (other !== a && other.snap.x === x && other.snap.y === y) return false;
    }
    return true;
  }

  private applyFacing(a: Avatar): void {
    if (a.walking) return;
    a.pose = this.canSit(a) ? "seated" : "standing";
    a.sprite.anims.stop();
    if (a.pose === "seated") {
      a.sprite.setFrame(SEATED_FRAME);
      return;
    }
    a.sprite.setFrame(frameIndex(poseDirFor(a.snap.dir)));
    a.sprite.play(animKey(a.snap.avatarId, poseDirFor(a.snap.dir), "idle"), true);
  }

  /** Only changes to occupants of a chair can affect another resting sprite. */
  private refreshChair(x: number, y: number) {
    if (!this.chairs.size || !this.chairs.has(y * this.map.width + x)) return;
    for (const a of this.avatars.values()) {
      if (a.snap.x !== x || a.snap.y !== y || a.pose === "walking") continue;
      if (this.canSit(a) !== (a.pose === "seated")) this.applyFacing(a);
    }
  }

  private moveTarget(a: Avatar, x: number, y: number) {
    const previous = { x: a.snap.x, y: a.snap.y };
    a.snap.x = x;
    a.snap.y = y;
    this.refreshChair(previous.x, previous.y);
    this.refreshChair(x, y);
  }

  private playWalk(a: Avatar) {
    a.pose = "walking";
    a.sprite.play(animKey(a.snap.avatarId, poseDirFor(a.snap.dir), "walk"), true);
  }

  private moveTags(a: Avatar): void {
    const px = a.sprite.x;
    const py = a.sprite.y;
    a.shadow.setPosition(px, py + 5);
    a.nameTag.setPosition(px, py);
  }

  // -------------------------------------------------------------------------
  // Local movement (grid-locked stepping)
  // -------------------------------------------------------------------------

  private pollDirection(): Direction | null {
    return this.walk.held(this.keyboardDirection());
  }

  private keyboardDirection(): Direction | null {
    const letters = this.officeShortcuts ? this.wasd : undefined;
    if (this.cursors.up.isDown || letters?.up.isDown) return "up";
    if (this.cursors.down.isDown || letters?.down.isDown) return "down";
    if (this.cursors.left.isDown || letters?.left.isDown) return "left";
    if (this.cursors.right.isDown || letters?.right.isDown) return "right";
    return null;
  }

  apiSetOfficeShortcuts(enabled: boolean): void {
    if (this.officeShortcuts === enabled) return;
    this.officeShortcuts = enabled;
    // Reset on both edges. A key held while disabled must also require a fresh press.
    this.keyE.reset();
    for (const key of Object.values(this.wasd)) key.reset();
    if (this.interaction?.fromShortcut) this.interaction = undefined;
    this.observeMovementKeys();
  }

  /** Phaser key events catch release/re-press between two render frames.
   * The combined direction (not the physical key) defines a continuous hold. */
  private observeMovementKeys(): void {
    if (this.inputLocked || this.floorPending) return;
    const dir = this.pollDirection();
    this.moveOutput.observe(dir);
    if (!dir) {
      const self = this.avatars.get(this.selfId);
      if (self) this.settleLocal(self);
    }
  }

  // Phaser clears JustDown on release. Keep a single accepted edge, even
  // if down and up both arrive before update. An empty tile only settles
  // movement. It cannot acquire a new prompt while waiting for that frame.
  private pressInteraction(): void {
    if (!this.officeShortcuts || !this.keyE.isDown || this.keyE.repeats !== 1) return;
    // The native edit owns this key even when it has no office input lock.
    const event = this.keyE.originalEvent;
    const target = event.target as HTMLElement | null;
    if (event.isComposing || target?.isContentEditable || target?.tagName === "INPUT" || target?.tagName === "TEXTAREA") return;
    this.queueInteraction();
  }

  /** A native control must still own the exact action at the current tile. */
  queueInteraction(expected?: StationAction): void {
    if (this.inputLocked || this.floorPending || this.interaction) return;
    const self = this.avatars.get(this.selfId);
    if (!self || self.walking) return;
    let action = this.prompts?.actionAt(self.snap, expected);
    if (expected && expected !== action) return;
    if (!expected && action && "choices" in action) {
      action = this.cb.stationShortcut ? this.cb.stationShortcut(action) : action.choices[0];
      if (!action || this.prompts?.actionAt(self.snap, action) !== action) return;
    }
    if (action && this.cb.canActivateStation?.(action) === false) return;
    this.interaction = { self, action, revision: this.inputRevision, fromShortcut: expected === undefined };
    this.walk.reset();
  }

  confirmStationJoin(gameId: string): void {
    this.prompts?.confirmJoin(gameId);
  }

  private clearPendingInput(): void {
    this.walk.reset();
    this.interaction = undefined;
    this.inputRevision++;
  }

  private resetOfficeKeys(): void {
    this.clearPendingInput();
    this.input?.keyboard?.resetKeys();
  }

  private retireOfficeKeys(): void {
    this.clearPendingInput();
    this.keyE?.off("down", this.pressInteraction, this);
    for (const key of this.directionKeys) {
      key.off("down", this.observeMovementKeys, this);
      key.off("up", this.observeMovementKeys, this);
    }
    this.directionKeys = [];
    this.moveOutput.reset();
  }

  private settleLocal(a: Avatar): void {
    if (this.floorPending || a.walking || this.avatars.get(this.selfId) !== a ||
        !this.moveOutput.settle()) return;
    this.applyFacing(a);
    this.cb.onLocalMove(a.snap.x, a.snap.y, a.snap.dir, false);
  }

  private stepLocal(a: Avatar, nx: number, ny: number, dir: Direction): void {
    this.prompts?.clear();
    a.snap.dir = dir;
    a.walking = true;
    this.playWalk(a);
    this.moveTarget(a, nx, ny);

    const tx = nx * TILE + TILE / 2;
    const ty = ny * TILE + TILE / 2;

    // Install the exact committed tween before notifying the UI/network.
    // A synchronous correction or teardown must retire this tween too.
    this.moveOutput.commitStep(dir);
    const tween = this.tweens.add({
      targets: a.sprite,
      x: tx,
      y: ty,
      duration: STEP_MS,
      ease: "Linear",
      onUpdate: () => {
        if (a.stepTween !== tween || this.avatars.get(this.selfId) !== a) return;
        this.applyDepth(a);
        this.moveTags(a);
      },
      onComplete: () => {
        if (a.stepTween !== tween || this.avatars.get(this.selfId) !== a) return;
        a.walking = false;
        a.stepTween = undefined;
        this.applyDepth(a);
        this.moveTags(a);
        // A late stop on the old floor must not overwrite the new landing.
        if (this.floorPending) return;
        this.reportArea(a);
        if (this.floorPending || this.avatars.get(this.selfId) !== a) return;
        // Keep the wire walking pose only while meaningful input continues.
        // The next update/key event can still settle a release at this edge.
        const dir = this.inputLocked ? null : this.pollDirection();
        this.moveOutput.observe(dir);
        if (!dir) this.settleLocal(a);
      },
    });
    a.stepTween = tween;
    // TILE coordinates, unchanged wire shape and step tempo.
    this.cb.onLocalMove(nx, ny, dir, true);
  }

  private reportArea(a: Avatar): void {
    if (this.floorPending || a.snap.sessionId !== this.selfId) return;
    const area = areaAt(this.map, a.snap.x, a.snap.y);
    const name = area?.name ?? "Hallway";
    if (name !== this.lastArea) {
      this.lastArea = name;
      this.cb.onAreaChange(name);
    }
    this.prompts?.arrive(a.snap);
  }

  private occupantAt(x: number, y: number): Avatar | undefined {
    for (const a of this.avatars.values()) {
      if (a.snap.x === x && a.snap.y === y) return a;
    }
  }

  // -------------------------------------------------------------------------
  // Public API for the UI bridge (remote players + self teleport/presence)
  // -------------------------------------------------------------------------

  setInputLocked(locked: boolean): void {
    if (locked === this.inputLocked) return;
    this.peerPress?.cancel();
    this.inputLocked = locked;
    this.moveOutput.observe(null);
    this.resetOfficeKeys();
    // The committed step (if still tweening) settles on completion; an idle
    // render must not leave the previous wire-moving pose active behind UI.
    if (locked) {
      const self = this.avatars.get(this.selfId);
      if (self) this.settleLocal(self);
    }
  }

  setFloorPending(pending: boolean): void {
    if (pending) this.peerPress?.cancel();
    // Another fetch can supersede a fade even while input is already locked.
    if (pending) this.retireFloorFade();
    // Drop key presses from both sides of a fetch/fade, including E pressed
    // while the next floor was still loading. Input may be absent at shutdown.
    if (pending !== this.floorPending) {
      this.floorPending = pending;
      this.moveOutput.reset();
      this.resetOfficeKeys();
      for (const a of this.avatars.values()) {
        if (a.pose !== "walking" && (a.pose === "seated" || this.canSit(a))) this.applyFacing(a);
      }
    }
    this.labels?.setPending(pending);
    if (pending) {
      if (this.locating) this.cancelLocate();
      this.prompts?.clear();
    } else {
      const self = this.avatars.get(this.selfId);
      if (self) this.reportArea(self);
    }
  }

  /** Detach the exact listener before resetting the effect. A fade-in has no
   * outstanding frame. Only a preference change consumes a pending swap. */
  private stopFloorFade() {
    const pending = this.pendingFade;
    this.pendingFade = undefined;
    if (pending) pending.camera.off(Phaser.Cameras.Scene2D.Events.FADE_OUT_COMPLETE, pending.atBlack);
    const effect = (pending?.camera ?? this.cameras?.main)?.fadeEffect;
    if (pending || effect?.isRunning || effect?.isComplete) effect?.reset();
    return pending;
  }

  private retireFloorFade(): void {
    this.floorGeneration++;
    this.stopFloorFade();
  }

  /** The bridge supplies the latest frame when the camera is ready to swap. */
  apiLoadFloor(read: () => FloorFrame | null, done: (built: boolean) => void): void {
    const generation = ++this.floorGeneration;
    const current = () => this.floorGeneration === generation;
    this.stopFloorFade();
    if (!current()) return;
    const cam = this.cameras.main;
    const swap = (animate: boolean) => {
      if (!current()) return;
      let built = false;
      try {
        const frame = read();
        if (frame && current()) {
          this.rebuildForFloor(frame.floor, frame.self, frame.others, frame.arrivals);
          built = true;
        }
      } catch {
        // The owning FloorView keeps input locked and offers its existing retry.
      }
      if (!current()) return;
      try {
        done(built);
      } catch (error) {
        if (animate && current()) cam.fadeEffect.reset();
        throw error;
      }
      // Acceptance may synchronously start another handoff or retire this scene.
      if (!animate || !current()) return;
      if (built && !this.reducedMotion) cam.fadeIn(FLOOR_FADE_MS, 14, 17, 22);
      else cam.fadeEffect.reset();
    };
    if (this.reducedMotion) return swap(false);
    const atBlack = () => {
      if (this.pendingFade?.atBlack !== atBlack) return;
      this.pendingFade = undefined;
      swap(true);
    };
    this.pendingFade = { camera: cam, atBlack, finishNow: () => swap(false) };
    try {
      cam.once(Phaser.Cameras.Scene2D.Events.FADE_OUT_COMPLETE, atBlack);
      cam.fadeOut(FLOOR_FADE_MS, 14, 17, 22);
    } catch (error) {
      if (this.pendingFade?.atBlack === atBlack) this.stopFloorFade();
      throw error;
    }
  }

  /** Tear down the old floor + every avatar, then rebuild for the new floor. */
  private rebuildForFloor(
    floor: Floor, self: PlayerSnapshot, others: PlayerSnapshot[], arrivals: FloorFrame["arrivals"],
  ): void {
    this.cancelLocate();
    // 1. Remove every avatar (local + remote) — they belong to the old floor.
    for (const sessionId of [...this.avatars.keys()]) this.apiRemovePlayer(sessionId);

    // 2. Tear down the old world layer (floors, walls, furniture, labels, pads).
    this.teardownWorld();

    // 3. Point the scene at the new floor geometry.
    this.map = floor;
    this.portals = floor.portals ?? [];
    this.floorId = floor.id;
    this.selfStart = self;
    this.lastArea = "__force__";
    this.prompts = new InteractionPrompts(floor, this.cb.onInteractPrompt, this.placedGames);

    // 4. Rebuild the world + camera bounds for the new floor.
    this.drawWorld(arrivals);
    this.refreshCameraBounds();

    // 5. Re-create the local avatar at the server-authoritative destination tile
    //    and snap the camera straight to it (no auto-walk — it just appears).
    this.spawnAvatar(self, true);
    const local = this.avatars.get(this.selfId)!;
    this.cameras.main.stopFollow();
    this.cameras.main.centerOn(local.sprite.x, local.sprite.y);
    this.cameras.main.startFollow(local.sprite, true, 0.15, 0.15);

    // 6. Add the co-located remote players already on the new floor.
    for (const p of others) this.apiAddPlayer(p);
  }

  private releaseFloorLayer(): void {
    this.floorLayer?.destroy();
    this.floorLayer = undefined;
  }

  private dropFloor(): void {
    this.walk.reset();
    this.moveOutput.reset();
    this.chairs.clear();
    this.prompts?.clear();
    this.prompts = undefined;
    this.releaseFloorLayer();
  }

  /** Destroy everything drawWorld() created so the next floor starts clean. */
  private teardownWorld(): void {
    this.peerPress?.cancel();
    this.furnitureImages = [];
    this.dropFloor();
    this.flickerTimer?.remove();
    this.flickerTimer = undefined;
    this.flickerPieces = [];
    this.flickerOn = false;
    for (const e of this.steamEmitters) e.destroy();
    this.steamEmitters = [];
    for (const obj of this.worldObjects) obj.destroy();
    this.worldObjects = [];
    this.labels?.setSigns([]);
    this.releaseVariants?.();
    this.releaseVariants = undefined;
  }

  apiAddPlayer(snap: PlayerSnapshot): void {
    if (snap.sessionId === this.selfId) return; // self is owned by the scene
    // A new join can reuse an ID after a floor rebuild. Retire the previous
    // sprite and all its effects, including callbacks waiting on the clock.
    if (this.avatars.has(snap.sessionId)) this.apiRemovePlayer(snap.sessionId);
    this.spawnAvatar(snap, false);
  }

  apiRemovePlayer(sessionId: string): void {
    if (sessionId === this.selfId) {
      this.moveOutput.reset();
      this.resetOfficeKeys();
      this.prompts?.clear();
    }
    if (this.locating?.sessionId === sessionId) this.resumeFollowSelf();
    const a = this.avatars.get(sessionId);
    if (!a) return;
    this.peerPress?.cancel(a);
    this.cancelStep(a);
    a.sprite.destroy();
    a.shadow.destroy();
    a.nameTag.destroy();
    this.avatars.delete(sessionId);
    this.refreshChair(a.snap.x, a.snap.y);
  }

  apiMovePlayer(sessionId: string, x: number, y: number, dir: Direction, moving: boolean): void {
    if (sessionId === this.selfId) return; // never override local input
    const a = this.avatars.get(sessionId);
    if (!a) return;
    a.snap.dir = dir;

    if (a.snap.x === x && a.snap.y === y) {
      // A duplicate moving target is not a second step or an early stop.
      if (moving) {
        if (a.pose !== "walking") this.playWalk(a);
        return;
      }
      // Stop/facing changes can arrive before the observer's interpolation
      // completes. Settle on the authoritative committed tile, not midway.
      a.walking = false;
      this.cancelStep(a);
      this.placeInstant(a, x, y);
      return;
    }

    this.peerPress?.cancel(a);
    a.walking = true;
    this.playWalk(a);
    this.moveTarget(a, x, y);

    const tx = x * TILE + TILE / 2;
    const ty = y * TILE + TILE / 2;
    this.cancelStep(a);
    const tween = this.tweens.add({
      targets: a.sprite,
      x: tx,
      y: ty,
      duration: STEP_MS,
      ease: "Linear",
      onUpdate: () => {
        if (a.stepTween !== tween || this.avatars.get(sessionId) !== a) return;
        this.applyDepth(a);
        this.moveTags(a);
      },
      onComplete: () => {
        if (a.stepTween !== tween || this.avatars.get(sessionId) !== a) return;
        a.stepTween = undefined;
        a.walking = false;
        this.applyDepth(a);
        this.moveTags(a);
        if (!moving) this.applyFacing(a);
      },
    });
    a.stepTween = tween;
  }

  apiTeleportPlayer(sessionId: string, x: number, y: number): void {
    const a = this.avatars.get(sessionId);
    if (!a) return;
    this.peerPress?.cancel(a);
    if (sessionId === this.selfId) {
      this.moveOutput.reset();
      this.resetOfficeKeys();
    }
    this.cancelStep(a);
    a.walking = false;
    // Dust puff at the departure tile and the arrival tile for a "poof" feel.
    this.dustPuff(a.snap.x, a.snap.y);
    this.moveTarget(a, x, y);
    this.placeInstant(a, x, y);
    this.dustPuff(x, y);
    if (sessionId === this.selfId) {
      this.lastArea = "__force__";
      this.reportArea(a);
    }
  }

  private cancelStep(a: Avatar): void {
    const step = a.stepTween;
    a.stepTween = undefined;
    step?.stop();
  }

  private placeInstant(a: Avatar, x: number, y: number): void {
    a.sprite.setPosition(x * TILE + TILE / 2, y * TILE + TILE / 2);
    this.applyDepth(a);
    this.moveTags(a);
    this.applyFacing(a);
  }

  apiSetPresence(sessionId: string, state: PresenceState): void {
    const a = this.avatars.get(sessionId);
    if (!a) return;
    this.setPresenceBadge(a, state);
  }

  apiPanToPlayer(sessionId: string): void {
    if (this.floorPending) return;
    const a = this.avatars.get(sessionId);
    if (!a) return;
    this.locate(a.sprite.x, a.sprite.y, sessionId);
  }

  /**
   * Camera-only pan to the nearest portal (elevator) on the CURRENT floor, then
   * resume following self. Never moves the avatar (human agency — the player
   * still has to walk into the elevator themselves). No-op when this floor has
   * no portals. Returns true if a portal was found and panned to.
   */
  apiPanToNearestPortal(): boolean {
    if (this.floorPending || this.portals.length === 0) return false;
    const self = this.avatars.get(this.selfId);
    const fromX = self?.snap.x ?? this.selfStart.x;
    const fromY = self?.snap.y ?? this.selfStart.y;
    let nearest = this.portals[0];
    let best = Infinity;
    for (const p of this.portals) {
      const d = Math.abs(p.x - fromX) + Math.abs(p.y - fromY);
      if (d < best) {
        best = d;
        nearest = p;
      }
    }
    this.locate(nearest.x * TILE + TILE / 2, nearest.y * TILE + TILE / 2);
    return true;
  }

  private locate(x: number, y: number, sessionId?: string): void {
    this.moveOutput.clearCue();
    this.cancelLocate();
    const camera = this.cameras.main;
    camera.stopFollow();
    if (this.reducedMotion) camera.centerOn(x, y);
    else camera.pan(x, y, PAN_MS, "Sine.easeInOut");
    this.locating = { x, y, sessionId, resume: this.time.delayedCall(PAN_RESUME_MS, () => this.resumeFollowSelf()) };
  }

  private cancelLocate(): void {
    if (this.locating?.sessionId) this.cb.onLocateEnd?.();
    this.locating?.resume.remove();
    this.locating = undefined;
    this.cameras.main.panEffect.reset();
  }

  private resumeFollowSelf(): void {
    this.cancelLocate();
    const self = this.avatars.get(this.selfId);
    if (!self) return;
    this.cameras.main.startFollow(self.sprite, true, 0.15, 0.15);
  }

  apiSetZoom(zoom: number): void {
    if (!Number.isFinite(zoom)) return;
    this.peerPress?.cancel();
    const camera = this.cameras.main;
    const next = Phaser.Math.Clamp(zoom, ZOOM_MIN, ZOOM_MAX);
    if (this.reducedMotion) {
      camera.setZoom(next);
      this.refreshCameraBounds();
    } else {
      // Phaser owns a single zoom effect. The latest request supersedes it.
      camera.zoomTo(next, ZOOM_TWEEN_MS, "Sine.easeInOut", true);
    }
  }

  apiSetNpcVisibility(visible: boolean): void {
    if (this.npcVisible !== visible) this.moveOutput.clearCue();
    this.npcVisible = visible;
    const target = this.locating?.sessionId;
    if (!visible && target && this.avatars.get(target)?.snap.isNpc) this.resumeFollowSelf();
    for (const a of this.avatars.values()) {
      if (a.snap.isNpc) this.applyAvatarVisibility(a, visible);
    }
  }

  apiSetLabelObstacles(rects: Box[]): void {
    this.labels?.setPanels(rects);
  }

  apiSetReducedMotion(on: boolean): void {
    this.reducedMotion = on;
    const pending = on ? this.stopFloorFade() : undefined;
    if (on) {
      const camera = this.cameras.main;
      if (camera.zoomEffect.isRunning) {
        const target = camera.zoomEffect.destination;
        camera.zoomEffect.reset();
        camera.setZoom(target);
        this.refreshCameraBounds();
      }
      if (camera.panEffect.isRunning) {
        const { x, y } = camera.panEffect.destination;
        camera.panEffect.reset();
        camera.centerOn(x, y);
      }
    }
    this.labels?.setReduced(on);
    if (this.flickerTimer) this.flickerTimer.paused = on;
    if (on) this.setFlicker(false);
    for (const emitter of this.steamEmitters) {
      if (on) emitter.stop(true);
      else emitter.start();
    }
    pending?.finishNow();
  }

  /** The floor id currently rendered (for the UI minimap / floor readout). */
  apiCurrentFloorId(): string {
    return this.floorId;
  }

  private setPresenceBadge(a: Avatar, state: PresenceState): void {
    a.snap.presence = state;
    a.nameTag.update(a.snap.name, BADGE_FOR[state]);
  }

  apiShowBubble(sessionId: string, text: string): void {
    this.avatars.get(sessionId)?.nameTag.show("speech", text);
  }

  apiShowEmote(sessionId: string, emote: string): void {
    const symbol = EMOTES.find(key => key === emote);
    if (symbol) this.avatars.get(sessionId)?.nameTag.show("reaction", symbol);
  }

  /** Apply a profile change (name / department / avatar) to a player avatar. */
  apiUpdatePlayer(
    sessionId: string,
    profile: { name: string; department: PlayerSnapshot["department"]; avatarId: PlayerSnapshot["avatarId"] },
  ): void {
    const a = this.avatars.get(sessionId);
    if (!a) return;
    this.peerPress?.cancel(a);
    a.snap.name = profile.name;
    a.snap.department = profile.department;
    const avatarChanged = a.snap.avatarId !== profile.avatarId;
    a.snap.avatarId = profile.avatarId;

    a.nameTag.update(profile.name, BADGE_FOR[a.snap.presence]);

    if (avatarChanged) {
      // Swap the avatar sheet and re-apply the current pose/animation.
      a.sprite.anims.stop();
      a.sprite.setTexture(TEX.avatarSheet(profile.avatarId));
      if (a.pose === "walking") this.playWalk(a);
      else this.applyFacing(a);
    }
  }
}
