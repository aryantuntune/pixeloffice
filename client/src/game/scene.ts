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
import { createFloorLayer, floorKeys, floorTiles } from "./floor-tiles";
import { fitSign, portalSign, roomSign, signPlanner, signText } from "./room-signs";
import { wallFinish } from "./wall-faces";
import { InteractionPrompts } from "../interactions";
import type { DisplayFloor } from "../floor-display";
import type { FloorFrame } from "../floor-view";
import {
  EMOTE_EMOJI,
  PresenceState,
  areaAt,
  buildOfficeMap,
  isWalkable,
  type Direction,
  type Emote,
  type Floor,
  type OfficeMap,
  type PlayerSnapshot,
  type Portal,
} from "@pixeloffice/shared";
import { FloorFraming } from "./floor-camera";
import { LocalMoveOutput } from "./local-move-output";
import {
  BUBBLE_MAX_CHARS,
  BUBBLE_MS,
  CAMERA_ZOOM,
  DEPTH_AREA_LABEL,
  DEPTH_ENTITY_BASE,
  DEPTH_FLOOR,
  DEPTH_OVERLAY,
  DEPTH_RUG,
  DEPTH_WALL,
  EMOTE_MS,
  FLOOR_FADE_MS,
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
  installVariants,
  type SheetDir,
} from "./textures";
import { availablePiece, furniturePlan } from "./furniture-plan";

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
  nameTag: Phaser.GameObjects.Text;
  badge: Phaser.GameObjects.Container; // presence icon on a dark pill
  badgeBg: Phaser.GameObjects.Graphics;
  badgeIcon: Phaser.GameObjects.Text;
  bubble?: Phaser.GameObjects.Container;
  bubbleTimer?: Phaser.Time.TimerEvent;
  /** Active emote bubble (capped at one per avatar; replaced on a new emote). */
  emote?: Phaser.GameObjects.Container;
  emoteTimer?: Phaser.Time.TimerEvent;
  /** In-flight grid step tween, if any (remote interpolation / local step). */
  stepTween?: Phaser.Tweens.Tween;
  presence: PresenceState;
  /** Whether the avatar is mid-step (controls walk vs idle anim). */
  walking: boolean;
}

export interface SceneCallbacks {
  onLocalMove(x: number, y: number, dir: Direction, moving: boolean): void;
  onAreaChange(areaName: string): void;
  onInteractPrompt?(prompt: string | null, gameId?: string): void;
  /** Local user double-clicked their own avatar (open the profile modal). */
  onProfileOpen?(): void;
  onLocateEnd?(): void;
}

const BADGE_FOR: Record<PresenceState, string> = {
  [PresenceState.AVAILABLE]: "",
  [PresenceState.IN_MEETING]: "📅",
  [PresenceState.FOCUS]: "🎧",
  [PresenceState.BREAK]: "☕",
  [PresenceState.AWAY]: "💤",
  [PresenceState.OFFLINE]: "",
  [PresenceState.UNKNOWN]: "",
};

export class OfficeScene extends Phaser.Scene {
  // The geometry currently being rendered. Defaults to the legacy single-floor
  // map (back-compat: a caller that never supplies a Floor keeps the old office).
  // A Floor is a structural superset of OfficeMap, so this holds either.
  private map!: OfficeMap;
  /** Portals on the current floor (empty for a plain single-floor OfficeMap). */
  private portals: Portal[] = [];
  /** The current floor id (for the UI bridge / minimap). Defaults to "ground". */
  private floorId = "ground";
  private floorLayer?: Phaser.Tilemaps.Tilemap;
  // Non-tilemap world objects have separate lifetimes from avatars.
  private worldObjects: Phaser.GameObjects.GameObject[] = [];
  private flickerTimer?: Phaser.Time.TimerEvent;
  private avatars = new Map<string, Avatar>();
  private selfId = "";
  private selfStart!: PlayerSnapshot;
  private cb!: SceneCallbacks;
  private prompts?: InteractionPrompts;

  private cursors!: Phaser.Types.Input.Keyboard.CursorKeys;
  private wasd!: Record<"up" | "down" | "left" | "right", Phaser.Input.Keyboard.Key>;
  /** While true the local avatar ignores keyboard (chat input focused). */
  private inputLocked = false;
  private floorPending = false;
  private finishFade?: () => void;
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
  private readonly moveOutput = new LocalMoveOutput();
  private directionKeys: Phaser.Input.Keyboard.Key[] = [];

  constructor() {
    super({ key: "office" });
  }

  init(data: { self: PlayerSnapshot; cb: SceneCallbacks; floor?: DisplayFloor; waitForFloor?: boolean }): void {
    this.moveOutput.reset();
    this.selfStart = data.self;
    this.selfId = data.self.sessionId;
    this.cb = data.cb;
    // A modern welcome has no geometry yet. Skip the starter map entirely
    // so that it cannot leak room labels, prompts, or a frame of wrong scenery.
    this.floorPending = data.waitForFloor ?? (!data.floor && data.self.floorId !== undefined);
    this.floorId = data.floor?.id ?? data.self.floorId ?? "ground";
    if (!this.floorPending) {
      this.map = data.floor ?? buildOfficeMap();
      this.prompts = new InteractionPrompts(this.map, this.cb.onInteractPrompt);
      this.portals = data.floor?.portals ?? [];
    }
  }

  preload(): void {
    // All textures are generated at runtime (no asset files).
    buildAllTextures(this);
  }

  private refreshCameraBounds(): void {
    if (!this.map) return;
    const camera = this.cameras.main;
    const resized = this.framing.update(camera, this.map.width * TILE, this.map.height * TILE, this.locating);
    if (!resized || this.locating) return;
    const self = this.avatars.get(this.selfId)?.sprite;
    if (self) camera.centerOn(self.x, self.y);
  }

  create(): void {
    this.cameras.main.setZoom(CAMERA_ZOOM);
    this.cameras.main.setBackgroundColor("#0e1116");
    this.refreshCameraBounds();
    this.events.on(Phaser.Scenes.Events.PRE_RENDER, this.refreshCameraBounds, this);
    // A game may be destroyed directly without a prior scene shutdown.
    this.events.once(Phaser.Scenes.Events.DESTROY, this.dropFloor, this);
    this.events.once(Phaser.Scenes.Events.DESTROY, this.retireDirectionKeys, this);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.events.off(Phaser.Scenes.Events.DESTROY, this.dropFloor, this);
      this.events.off(Phaser.Scenes.Events.DESTROY, this.retireDirectionKeys, this);
      this.retireDirectionKeys();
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

    // Input.
    const kb = this.input.keyboard!;
    this.cursors = kb.createCursorKeys();
    // The cursor preset also captures Space on window, even while walking is
    // locked. Leave native keydown/keyup activation to focused DOM controls.
    kb.removeCapture?.(Phaser.Input.Keyboard.KeyCodes.SPACE);
    this.wasd = {
      up: kb.addKey(WALK_KEYS.up),
      down: kb.addKey(WALK_KEYS.down),
      left: kb.addKey(WALK_KEYS.left),
      right: kb.addKey(WALK_KEYS.right),
    };
    this.keyE = kb.addKey(Phaser.Input.Keyboard.KeyCodes.E);
    this.directionKeys = [
      this.cursors.up, this.cursors.down, this.cursors.left, this.cursors.right,
      this.wasd.up, this.wasd.down, this.wasd.left, this.wasd.right,
    ];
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
    const interact = Phaser.Input.Keyboard.JustDown(this.keyE);
    const dir = this.pollDirection();
    this.moveOutput.observe(dir);
    if (!self || self.walking) return;
    if (interact) {
      const { x, y } = self.snap;
      this.settleLocal(self);
      // A synchronous correction/retirement during the idle notification
      // cannot transfer this explicit E press to a different tile/session.
      if (this.inputLocked || this.floorPending || this.avatars.get(this.selfId) !== self ||
          self.snap.x !== x || self.snap.y !== y) return;
      const action = this.prompts?.actionAt(self.snap);
      if (action && "department" in action) this.game.events.emit("whiteboard-interact", action.department);
      else if (action) this.game.events.emit("lounge-game-interact", action.gameId);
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
    if (!isWalkable(this.map, nx, ny) || this.tileOccupied(nx, ny)) {
      // Keep checking the destination while held: a coworker can move away.
      // Face the obstacle once per deliberate hold/turn, including a stop
      // after a walking step in the same direction.
      if (this.moveOutput.turnBlocked(self.snap.x, self.snap.y, dir)) {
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

    const { pieces, variants } = furniturePlan(this.map.furniture);
    const { release, unavailable } = installVariants(this, variants);
    this.releaseVariants = release;
    for (const piece of pieces) {
      const { frame, footprint, image, backing, ground, foot, steam } = availablePiece(piece, unavailable);
      const depth = ground ? DEPTH_RUG : DEPTH_ENTITY_BASE + foot;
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
      if (frame.alt) this.flickerPieces.push({ img, base: frame.key, alt: frame.alt });
      if (steam && this.steamEmitters.length < 24) this.spawnSteam(steam.x, steam.y, foot);
    }

    // Portals: a soft glowing pad on the floor under each elevator/stairs tile so
    // the player can see where the inter-floor link is even if no elevator
    // furniture was seeded there. Walking onto it is a normal MOVE; the SERVER
    // performs the floor change (human agency — the game decides no floor logic).
    this.drawPortalPads(signAt);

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

    const nameTag = this.add.text(px, py - TILE * 0.95, isSelf ? `${snap.name} (you)` : snap.name, {
      fontFamily: "monospace",
      fontSize: "11px",
      color: isSelf ? "#ffe9a8" : "#e6ecf2",
      stroke: "#11151b",
      strokeThickness: 3,
    });
    nameTag.setOrigin(0.5, 1).setDepth(DEPTH_OVERLAY);

    // Presence badge: an icon on a small dark pill for readability.
    const badgeIcon = this.add.text(0, 0, BADGE_FOR[snap.presence], { fontSize: "12px" });
    badgeIcon.setOrigin(0.5, 0.5);
    const badgeBg = this.add.graphics();
    const badge = this.add.container(px + nameTag.displayWidth / 2 + 10, py - TILE * 0.95 - 6, [badgeBg, badgeIcon]);
    badge.setDepth(DEPTH_OVERLAY);

    const avatar: Avatar = {
      snap: { ...snap },
      sprite,
      shadow,
      nameTag,
      badge,
      badgeBg,
      badgeIcon,
      presence: snap.presence,
      walking: false,
    };
    this.drawBadgePill(avatar);
    this.avatars.set(snap.sessionId, avatar);
    this.applyDepth(avatar);
    this.applyPresenceAnim(avatar);
    // Newly joined NPCs respect the current hide-NPCs flag immediately.
    if (avatar.snap.isNpc && !this.npcVisible) this.applyAvatarVisibility(avatar, false);
    return avatar;
  }

  /** Show/hide every visual part of one avatar (sprite, shadow, tags, bubbles). */
  private applyAvatarVisibility(a: Avatar, visible: boolean): void {
    a.sprite.setVisible(visible);
    a.shadow.setVisible(visible);
    a.nameTag.setVisible(visible);
    // The badge has its own empty-state visibility; only force-show when the
    // presence actually has an icon, otherwise keep it hidden.
    a.badge.setVisible(visible && BADGE_FOR[a.presence] !== "");
    a.bubble?.setVisible(visible);
    a.emote?.setVisible(visible);
  }

  /** Redraw the dark pill behind the presence icon, or hide it when empty. */
  private drawBadgePill(a: Avatar): void {
    a.badgeBg.clear();
    const icon = BADGE_FOR[a.presence];
    // A hidden NPC's badge must stay hidden even when presence (and thus the
    // pill) is redrawn; otherwise it would reappear above an invisible avatar.
    const hiddenNpc = a.snap.isNpc === true && !this.npcVisible;
    a.badge.setVisible(icon !== "" && !hiddenNpc);
    if (icon === "") return;
    const w = a.badgeIcon.width + 8;
    const h = a.badgeIcon.height + 4;
    a.badgeBg.fillStyle(0x11151b, 0.78);
    a.badgeBg.fillRoundedRect(-w / 2, -h / 2, w, h, h / 2);
    a.badgeBg.lineStyle(1, 0x2a323d, 0.9);
    a.badgeBg.strokeRoundedRect(-w / 2, -h / 2, w, h, h / 2);
  }

  private applyDepth(a: Avatar): void {
    a.sprite.setDepth(DEPTH_ENTITY_BASE + a.sprite.y);
    a.shadow.setDepth(DEPTH_ENTITY_BASE + a.sprite.y - 1);
    a.nameTag.setDepth(DEPTH_OVERLAY + a.sprite.y);
    a.badge.setDepth(DEPTH_OVERLAY + a.sprite.y);
  }

  private applyFacing(a: Avatar): void {
    if (a.walking) return;
    a.sprite.anims.stop();
    a.sprite.setFrame(frameIndex(poseDirFor(a.snap.dir)));
    this.applyPresenceAnim(a);
  }

  /** Idle posture by presence: FOCUS/BREAK/MEETING play their loop, else static. */
  private applyPresenceAnim(a: Avatar): void {
    if (a.walking) return;
    // Presence is purely cosmetic here; the scene plays the avatar idle anim.
    a.sprite.play(animKey(a.snap.avatarId, poseDirFor(a.snap.dir), "idle"), true);
  }

  private moveTags(a: Avatar): void {
    const px = a.sprite.x;
    const py = a.sprite.y;
    a.shadow.setPosition(px, py + 5);
    a.nameTag.setPosition(px, py - TILE * 0.95);
    a.badge.setPosition(px + a.nameTag.displayWidth / 2 + 10, py - TILE * 0.95 - 6);
    if (a.bubble) a.bubble.setPosition(px, py - TILE * 1.35);
    if (a.emote) a.emote.setPosition(px, py - TILE * 1.3);
  }

  // -------------------------------------------------------------------------
  // Local movement (grid-locked stepping)
  // -------------------------------------------------------------------------

  private pollDirection(): Direction | null {
    if (this.cursors.up.isDown || this.wasd.up.isDown) return "up";
    if (this.cursors.down.isDown || this.wasd.down.isDown) return "down";
    if (this.cursors.left.isDown || this.wasd.left.isDown) return "left";
    if (this.cursors.right.isDown || this.wasd.right.isDown) return "right";
    return null;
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

  private retireDirectionKeys(): void {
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
    a.snap.x = nx;
    a.snap.y = ny;
    a.snap.dir = dir;
    a.walking = true;
    a.sprite.play(animKey(a.snap.avatarId, poseDirFor(dir), "walk"), true);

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

  private tileOccupied(x: number, y: number): boolean {
    for (const a of this.avatars.values()) {
      if (a.snap.x === x && a.snap.y === y) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Public API for the UI bridge (remote players + self teleport/presence)
  // -------------------------------------------------------------------------

  setInputLocked(locked: boolean): void {
    if (locked === this.inputLocked) return;
    this.inputLocked = locked;
    this.moveOutput.observe(null);
    this.input?.keyboard?.resetKeys();
    // The committed step (if still tweening) settles on completion; an idle
    // render must not leave the previous wire-moving pose active behind UI.
    if (locked) {
      const self = this.avatars.get(this.selfId);
      if (self) this.settleLocal(self);
    }
  }

  setFloorPending(pending: boolean): void {
    // Drop key presses from both sides of a fetch/fade, including E pressed
    // while the next floor was still loading. Input may be absent at shutdown.
    if (pending !== this.floorPending) {
      this.floorPending = pending;
      this.moveOutput.reset();
      this.input?.keyboard?.resetKeys();
    }
    if (pending) {
      if (this.locating) this.cancelLocate();
      this.prompts?.clear();
    } else {
      const self = this.avatars.get(this.selfId);
      if (self) this.reportArea(self);
    }
  }

  /** The bridge supplies the latest frame when the camera is ready to swap. */
  apiLoadFloor(read: () => FloorFrame | null, done: (built: boolean) => void): void {
    const cam = this.cameras.main;
    const event = Phaser.Cameras.Scene2D.Events.FADE_OUT_COMPLETE;
    if (this.finishFade) {
      cam.off(event, this.finishFade);
      this.finishFade = undefined;
    }
    const swap = () => {
      try {
        const frame = read();
        if (!frame) return done(false);
        this.rebuildForFloor(frame.floor, frame.self, frame.others, frame.arrivals);
      } catch {
        done(false);
        return;
      }
      done(true);
    };
    if (this.reducedMotion) {
      cam.fadeEffect.reset();
      swap();
      return;
    }
    this.finishFade = () => {
      this.finishFade = undefined;
      swap();
      cam.fadeIn(FLOOR_FADE_MS, 14, 17, 22);
    };
    cam.once(event, this.finishFade);
    cam.fadeOut(FLOOR_FADE_MS, 14, 17, 22);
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
    this.prompts = new InteractionPrompts(floor, this.cb.onInteractPrompt);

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
    this.moveOutput.reset();
    this.prompts?.clear();
    this.prompts = undefined;
    this.releaseFloorLayer();
  }

  /** Destroy everything drawWorld() created so the next floor starts clean. */
  private teardownWorld(): void {
    this.dropFloor();
    this.flickerTimer?.remove();
    this.flickerTimer = undefined;
    this.flickerPieces = [];
    this.flickerOn = false;
    for (const e of this.steamEmitters) e.destroy();
    this.steamEmitters = [];
    for (const obj of this.worldObjects) obj.destroy();
    this.worldObjects = [];
    this.releaseVariants?.();
    this.releaseVariants = undefined;
  }

  apiAddPlayer(snap: PlayerSnapshot): void {
    if (snap.sessionId === this.selfId) return; // self is owned by the scene
    const existing = this.avatars.get(snap.sessionId);
    if (existing) {
      existing.snap = { ...snap };
      this.placeInstant(existing, snap.x, snap.y);
      this.setPresenceBadge(existing, snap.presence);
      this.applyAvatarVisibility(existing, !existing.snap.isNpc || this.npcVisible);
      return;
    }
    this.spawnAvatar(snap, false);
  }

  apiRemovePlayer(sessionId: string): void {
    if (sessionId === this.selfId) {
      this.moveOutput.reset();
      this.input?.keyboard?.resetKeys();
    }
    if (this.locating?.sessionId === sessionId) this.resumeFollowSelf();
    const a = this.avatars.get(sessionId);
    if (!a) return;
    this.cancelStep(a);
    a.bubbleTimer?.remove();
    a.bubble?.destroy();
    a.emoteTimer?.remove();
    a.emote?.destroy();
    a.sprite.destroy();
    a.shadow.destroy();
    a.nameTag.destroy();
    a.badge.destroy(); // destroys child graphics + icon
    this.avatars.delete(sessionId);
  }

  apiMovePlayer(sessionId: string, x: number, y: number, dir: Direction, moving: boolean): void {
    if (sessionId === this.selfId) return; // never override local input
    const a = this.avatars.get(sessionId);
    if (!a) return;
    a.snap.dir = dir;

    if (a.snap.x === x && a.snap.y === y) {
      // A duplicate moving target is not a second step or an early stop.
      if (moving) return;
      // Stop/facing changes can arrive before the observer's interpolation
      // completes. Settle on the authoritative committed tile, not midway.
      a.walking = false;
      this.cancelStep(a);
      this.placeInstant(a, x, y);
      return;
    }

    a.snap.x = x;
    a.snap.y = y;
    a.walking = true;
    a.sprite.play(animKey(a.snap.avatarId, poseDirFor(dir), "walk"), true);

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
    if (sessionId === this.selfId) {
      this.moveOutput.reset();
      this.input?.keyboard?.resetKeys();
    }
    this.cancelStep(a);
    a.walking = false;
    // Dust puff at the departure tile and the arrival tile for a "poof" feel.
    this.dustPuff(a.snap.x, a.snap.y);
    a.snap.x = x;
    a.snap.y = y;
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
    this.npcVisible = visible;
    const target = this.locating?.sessionId;
    if (!visible && target && this.avatars.get(target)?.snap.isNpc) this.resumeFollowSelf();
    for (const a of this.avatars.values()) {
      if (a.snap.isNpc) this.applyAvatarVisibility(a, visible);
    }
  }

  apiSetReducedMotion(on: boolean): void {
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
    this.reducedMotion = on;
    if (this.flickerTimer) this.flickerTimer.paused = on;
    if (on) this.setFlicker(false);
    for (const emitter of this.steamEmitters) {
      if (on) emitter.stop(true);
      else emitter.start();
    }
  }

  /** The floor id currently rendered (for the UI minimap / floor readout). */
  apiCurrentFloorId(): string {
    return this.floorId;
  }

  private setPresenceBadge(a: Avatar, state: PresenceState): void {
    a.presence = state;
    a.snap.presence = state;
    a.badgeIcon.setText(BADGE_FOR[state]);
    this.drawBadgePill(a);
  }

  apiShowBubble(sessionId: string, text: string): void {
    const a = this.avatars.get(sessionId);
    if (!a) return;
    a.bubbleTimer?.remove();
    a.bubble?.destroy();

    const clipped = text.length > BUBBLE_MAX_CHARS ? text.slice(0, BUBBLE_MAX_CHARS - 1) + "…" : text;
    const label = this.add.text(0, 0, clipped, {
      fontFamily: "monospace",
      fontSize: "11px",
      color: "#16202b",
      wordWrap: { width: 160 },
      align: "center",
    });
    label.setOrigin(0.5, 0.5);
    const pad = 5;
    const bg = this.add.graphics();
    const w = label.width + pad * 2;
    const h = label.height + pad * 2;
    bg.fillStyle(0xf4f6f8, 0.96);
    bg.fillRoundedRect(-w / 2, -h / 2, w, h, 5);
    bg.fillTriangle(-5, h / 2 - 1, 5, h / 2 - 1, 0, h / 2 + 6);

    const container = this.add.container(a.sprite.x, a.sprite.y - TILE * 1.35, [bg, label]);
    container.setDepth(DEPTH_OVERLAY + 1);
    a.bubble = container;
    a.bubbleTimer = this.time.delayedCall(BUBBLE_MS, () => {
      container.destroy();
      a.bubble = undefined;
      a.bubbleTimer = undefined;
    });
  }

  /** Float a small cloud of the emoji up from the avatar's head, drifting apart
   *  and fading into thin air (Google Meet / Zoom / YouTube-Live reaction style). */
  apiShowEmote(sessionId: string, emote: string): void {
    const a = this.avatars.get(sessionId);
    if (!a) return;
    const glyph = EMOTE_EMOJI[emote as Emote] ?? emote;
    const font = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
    const baseX = a.sprite.x;
    const baseY = a.sprite.y - TILE * 0.9;
    const count = this.reducedMotion ? 1 : 6;

    for (let i = 0; i < count; i++) {
      // Stagger spawns so they rise as a stream rather than a single clump.
      this.time.delayedCall(i * 90, () => {
        if (!this.avatars.has(sessionId)) return;
        const startX = baseX + (Math.random() - 0.5) * 26;
        const label = this.add.text(startX, baseY, glyph, {
          fontFamily: font,
          fontSize: `${16 + Math.round(Math.random() * 12)}px`,
        });
        label.setOrigin(0.5, 0.5).setDepth(DEPTH_OVERLAY + 2);

        const rise = 80 + Math.random() * 70;
        const drift = (Math.random() - 0.5) * 60;
        const dur = EMOTE_MS * (0.6 + Math.random() * 0.4);

        if (this.reducedMotion) {
          this.tweens.add({
            targets: label,
            y: baseY - rise,
            alpha: 0,
            duration: dur,
            onComplete: () => label.destroy(),
          });
          return;
        }

        // Pop in, rise + drift outward, then dissolve in the final stretch.
        label.setScale(0.3);
        this.tweens.add({ targets: label, scale: 1, duration: 180, ease: "Back.easeOut" });
        this.tweens.add({
          targets: label,
          x: startX + drift,
          y: baseY - rise,
          duration: dur,
          ease: "Sine.easeOut",
        });
        this.tweens.add({
          targets: label,
          alpha: 0,
          delay: dur * 0.45,
          duration: dur * 0.55,
          onComplete: () => label.destroy(),
        });
      });
    }
  }

  /** Apply a profile change (name / department / avatar) to a player avatar. */
  apiUpdatePlayer(
    sessionId: string,
    profile: { name: string; department: PlayerSnapshot["department"]; avatarId: PlayerSnapshot["avatarId"] },
  ): void {
    const a = this.avatars.get(sessionId);
    if (!a) return;
    const isSelf = sessionId === this.selfId;
    a.snap.name = profile.name;
    a.snap.department = profile.department;
    const avatarChanged = a.snap.avatarId !== profile.avatarId;
    a.snap.avatarId = profile.avatarId;

    a.nameTag.setText(isSelf ? `${profile.name} (you)` : profile.name);

    if (avatarChanged) {
      // Swap the avatar sheet and re-apply the current pose/animation.
      a.sprite.anims.stop();
      a.sprite.setTexture(TEX.avatarSheet(profile.avatarId));
      a.sprite.setFrame(frameIndex(poseDirFor(a.snap.dir)));
      if (a.walking) {
        a.sprite.play(animKey(profile.avatarId, poseDirFor(a.snap.dir), "walk"), true);
      } else {
        this.applyPresenceAnim(a);
      }
    }
    // Name width may have changed; reposition the name tag + presence badge.
    this.moveTags(a);
  }
}
