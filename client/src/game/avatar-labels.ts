import type { Emote } from "@pixeloffice/shared";
import type Phaser from "phaser";
import { BUBBLE_MS, DEPTH_OVERLAY, EMOTE_MS, TILE } from "./constants";
import { layoutLabels, type Box, type LabelInput, type Placement, type Size } from "./label-layout";
import { shortenName, speechLines } from "./label-text";
import { SYMBOL_SHEET, type BadgeSymbol, type OfficeSymbol } from "./office-symbols";

type Text = Phaser.GameObjects.Text;
type Group = Phaser.GameObjects.Container;
type Ink = Phaser.GameObjects.Graphics;
type Camera = Phaser.Cameras.Scene2D.Camera;

interface Effect extends Size {
  content: Text | Phaser.GameObjects.Image;
  timer: Phaser.Time.TimerEvent;
  tween?: Phaser.Tweens.Tween;
}

const FONT = '"Segoe UI",Arial,sans-serif';
const PAPER = 0xfff9e9, EDGE = 0x192923, AMBER = 0xffd47c, MINT = 0x97edcc;
const mid = (r: Box) => Math.round(r.y + r.h / 2);

// One-pixel ink edge, notched corners and an inset highlight. The stroke is
// *inside* the measured footprint, including on the small fallback marker.
function panel(g: Ink, { x, y, w, h }: Box, fill: number, edge = EDGE) {
  g.fillStyle(edge).fillRect(x + 2, y, w - 4, h).fillRect(x, y + 2, w, h - 4);
  g.fillStyle(fill).fillRect(x + 2, y + 1, w - 4, h - 2).fillRect(x + 1, y + 2, w - 2, h - 4);
}

function tick(g: Ink, { x, y, w, h }: Box, fill: number, split: boolean) {
  // Two outlined segments distinguish Locate from Self even at 3px wide.
  const height = split ? (h - 2) / 2 : h;
  function segment(top: number) {
    g.fillStyle(EDGE).fillRect(x, top, w, height);
    g.fillStyle(fill).fillRect(x + 1, top + 1, w - 2, height - 2);
  }
  segment(y);
  if (split) segment(y + height + 2);
}

/** A label belongs to exactly one sprite instance. Delayed effects are
 * replaceable slots, never looked up by a potentially reused session ID. */
export class AvatarTag implements LabelInput {
  private full: Text;
  private small?: Text;
  private smallSize?: Size | null;
  private icon?: Phaser.GameObjects.Image;
  private worldX = 0;
  private worldY = 0;
  private suffix: string;
  private shown = true;
  body: Box = { x: 0, y: 0, w: 0, h: 0 };
  name: Size;
  located = false;
  previous?: Placement["anchor"];
  speech?: Effect;
  reaction?: Effect;

  constructor(private board: AvatarLabels, readonly key: string, readonly self: boolean,
    private title: string, private badge?: BadgeSymbol) {
    this.suffix = self ? " (you)" : "";
    this.full = this.nameText(this.title + this.suffix);
    if (badge) this.icon = board.symbol(board.names, badge);
    this.name = this.size(this.full);
  }

  private nameText(value: string) {
    return this.board.text(this.board.names, value, { fontFamily: FONT, fontStyle: "bold",
      fontSize: "13px", color: this.self ? "#ffdf96" : "#fffdf4", padding: { y: 1 } });
  }

  private size(text: Text): Size {
    const width = this.icon ? this.icon.width + 8 : 0;
    const height = this.icon ? this.icon.height + 6 : 0;
    return { w: text.width + 14 + width, h: Math.max(22, text.height + 4, height) };
  }

  short() {
    // A 60px plate fits the gap between desks three tiles apart at 1×
    // (two half-sprites, clearances and an 8px pointer). Keep room for
    // the local owner’s suffix and badge on narrow screens.
    const limit = this.self ? 92 : 60;
    if (this.name.w <= limit) return;
    if (this.smallSize === undefined) {
      const max = limit - (this.name.w - this.full.width);
      const value = shortenName(this.title, this.suffix, s => this.full.context.measureText(s).width, max);
      if (value) {
        this.small = this.nameText(value);
        this.smallSize = this.size(this.small);
      } else this.smallSize = null;
    }
    return this.smallSize ?? undefined;
  }

  update(name: string, badge?: BadgeSymbol) {
    if (name === this.title && badge === this.badge) return;
    this.title = name;
    this.small?.destroy();
    this.small = undefined;
    this.smallSize = undefined;
    this.full.setText(name + this.suffix);
    if (this.badge !== badge) {
      this.badge = badge;
      if (!badge) {
        this.icon?.destroy();
        this.icon = undefined;
      } else if (this.icon) this.icon.setFrame(badge);
      else this.icon = this.board.symbol(this.board.names, badge);
    }
    this.name = this.size(this.full);
    this.board.invalidate();
  }

  setPosition(x: number, y: number) {
    if (this.worldX === x && this.worldY === y) return;
    this.worldX = x;
    this.worldY = y;
    if (this.shown) this.board.invalidate();
  }

  setVisible(show: boolean) {
    this.shown = show;
    if (!show) this.clearEffects();
    this.board.invalidate();
  }

  private clear(kind: "speech" | "reaction") {
    const effect = this[kind];
    if (!effect) return;
    this[kind] = undefined;
    effect.timer.remove();
    effect.tween?.stop();
    effect.content.destroy();
    this.board.invalidate();
  }

  clearEffects() {
    this.clear("speech");
    this.clear("reaction");
    this.previous = undefined;
  }

  stopMotion() {
    const effect = this.reaction;
    if (!effect?.tween) return;
    effect.tween.stop();
    effect.tween = undefined;
    effect.content.setScale(1);
  }

  show(...[kind, value]: ["speech", string] | ["reaction", Emote]) {
    if (!this.shown || this.board.pending) return;
    this.clear(kind);
    const chat = kind === "speech";
    const content = chat
      ? this.board.text(this.board.messages, value, { fontFamily: FONT, fontSize: "14px", color: "#172e27",
          lineSpacing: 3, align: "center", wordWrap: { callback: (s: string, t: Text) =>
            speechLines(s, line => t.context.measureText(line).width) } })
      : this.board.symbol(this.board.reactions, value);
    const timer = this.board.scene.time.delayedCall(chat ? BUBBLE_MS : EMOTE_MS, () => {
      if (this[kind]?.content === content) this.clear(kind);
    });
    const effect: Effect = { content, timer, w: content.width + (chat ? 18 : 10), h: content.height + 10 };
    this[kind] = effect;
    if (!chat && !this.board.reduced) {
      // One anchored reaction. Its small overshoot stays inside the reserve.
      effect.tween = this.board.scene.tweens.add({
        targets: content, scale: { from: 0.55, to: 1 }, duration: 240, ease: "Back.easeOut",
        onComplete: () => { effect.tween = undefined; },
      });
    }
    this.board.invalidate();
  }

  project(view: Size, zx: number, zy: number, ox: number, oy: number) {
    const x = Math.round(this.worldX * zx + ox), y = Math.round(this.worldY * zy + oy);
    // The 32px frame has a .75 vertical origin. Reserve the whole silhouette,
    // including the widest hat and the breathing/walking extremes.
    const half = Math.ceil(11 * zx);
    const body = this.body;
    body.x = x - half;
    body.w = 2 * half;
    body.y = y - Math.ceil(TILE * .75 * zy);
    body.h = y + Math.ceil(TILE * .25 * zy) - body.y;
    if (this.shown && body.x < view.w && body.x + body.w > 0 && body.y < view.h && body.y + body.h > 0) return true;
    this.paint(undefined);
    return false;
  }

  paint(p?: Placement) {
    this.previous = p?.marker ? undefined : p?.anchor;
    this.full.setVisible(!!p && !p.short);
    this.small?.setVisible(!!p?.short && !p.marker);
    this.icon?.setVisible(!!p && !p.marker);
    this.speech?.content.setVisible(!!p?.speech);
    this.reaction?.content.setVisible(!!p?.reaction);
    if (!p) return;

    const { name, stem, speech, join, reaction } = p;
    const g = this.board.ink;
    const accent = this.located ? MINT : this.self ? AMBER : PAPER;
    if (!stem) {
      tick(g, name, accent, this.located);
    } else if (p.anchor.lateral) {
      const tip = p.anchor.side > 0 ? stem.x : stem.x + stem.w - 4;
      g.fillStyle(EDGE).fillRect(stem.x, stem.y + 1, stem.w, 4).fillRect(tip, stem.y, 4, 6);
      g.fillStyle(accent).fillRect(stem.x, stem.y + 2, stem.w, 2).fillRect(tip + 1, stem.y + 1, 2, 4);
    } else {
      const x = stem.x + 3;
      const tip = p.anchor.below ? stem.y : stem.y + stem.h - 4;
      g.fillStyle(EDGE).fillRect(x - 2, stem.y, 4, stem.h).fillRect(x - 3, tip, 6, 4);
      g.fillStyle(accent).fillRect(x - 1, stem.y, 2, stem.h - 1).fillRect(x - 2, tip + 1, 4, 2);
      if (p.marker) {
        panel(g, name, accent);
        if (this.located) g.fillStyle(EDGE).fillRect(name.x, name.y + 3, name.w, 1);
      }
    }
    if (!p.marker) {
      panel(g, name, this.self ? 0x173e35 : 0x223630, this.self || this.located ? accent : EDGE);
      const text = p.short ? this.small! : this.full;
      text.setPosition(name.x + 7 + Math.floor(text.width / 2), mid(name));
      if (this.icon) {
        const bx = name.x + text.width + 10;
        g.fillStyle(0x3d564c).fillRect(bx, name.y + 2, this.icon.width + 8, name.h - 4);
        this.icon.setPosition(bx + 4 + Math.floor(this.icon.width / 2), mid(name));
      }
    }
    if (speech && this.speech && join) {
      panel(g, speech, PAPER);
      g.fillStyle(EDGE).fillRect(join.x, join.y, join.w, join.h);
      g.fillStyle(PAPER).fillRect(join.x + 1, join.y, join.w - 2, join.h);
      this.speech.content.setPosition(speech.x + Math.floor(speech.w / 2), mid(speech));
    }
    if (reaction && this.reaction) {
      panel(g, reaction, PAPER);
      this.reaction.content.setPosition(reaction.x + Math.floor(reaction.w / 2), mid(reaction));
    }
  }

  destroy() {
    this.clearEffects();
    this.small?.destroy();
    this.full.destroy();
    this.icon?.destroy();
    this.board.remove(this);
  }
}

/** A single camera-local overlay. Its children are filtered *after* the
 * camera PRE_RENDER event in both Phaser renderers, so a newly visible tag
 * paints on the same frame as the sprite. No DOM or input targets. */
export class AvatarLabels {
  private tags = new Set<AvatarTag>();
  private root: Group;
  readonly ink: Ink;
  readonly names: Group;
  readonly messages: Group;
  readonly reactions: Group;
  private dirty = true;
  private origin?: Phaser.Math.Vector2;
  private width = 0;
  private height = 0;
  private zx = 0;
  private zy = 0;
  private ox = 0;
  private oy = 0;
  private target?: string;
  private signs: Text[] = [];
  private panels: Box[] = [];
  pending = false;
  reduced = false;

  constructor(readonly scene: Phaser.Scene) {
    this.ink = scene.add.graphics();
    this.names = scene.add.container();
    this.messages = scene.add.container();
    this.reactions = scene.add.container();
    this.root = scene.add.container(0, 0, [this.ink, this.names, this.messages, this.reactions])
      .setDepth(DEPTH_OVERLAY);
  }

  text(group: Group, value: string, style: Phaser.Types.GameObjects.Text.TextStyle) {
    const label = this.scene.add.text(0, 0, value, style).setOrigin(.5).setVisible(false);
    group.add(label);
    return label;
  }

  symbol(group: Group, symbol: OfficeSymbol) {
    const image = this.scene.add.image(0, 0, SYMBOL_SHEET, symbol).setOrigin(.5).setVisible(false);
    group.add(image);
    return image;
  }

  add(id: string, self: boolean, name: string, icon?: BadgeSymbol) {
    const tag = new AvatarTag(this, id, self, name, icon);
    this.tags.add(tag);
    this.invalidate();
    return tag;
  }

  remove(tag: AvatarTag) {
    this.tags.delete(tag);
    this.invalidate();
  }

  setSigns(signs: Text[]) {
    this.signs = signs;
    this.invalidate();
  }

  /** Stable until an observed panel really moves. The camera uses the
   * same measured boxes when a Locate lands behind a desktop control. */
  get obstacles(): readonly Box[] { return this.panels; }

  setPanels(next: Box[]) {
    if (next.length === this.panels.length && next.every((b, i) => {
      const old = this.panels[i];
      return b.x === old.x && b.y === old.y && b.w === old.w && b.h === old.h;
    })) return;
    this.panels = next;
    this.invalidate();
  }

  setPending(pending: boolean) {
    this.pending = pending;
    this.root.setVisible(!pending);
    if (pending) for (const tag of this.tags) tag.clearEffects();
    this.invalidate();
  }

  setReduced(on: boolean) {
    this.reduced = on;
    if (on) for (const tag of this.tags) tag.stopMotion();
  }

  invalidate() { this.dirty = true; }

  render(camera: Camera, target?: string) {
    if (this.pending) return;
    // The office camera has no rotation. Use its final transform rather
    // than rounded worldView bounds or the follow target's eventual tile.
    const { zoomX: zx, zoomY: zy } = camera;
    this.origin = camera.getWorldPoint(camera.x, camera.y, this.origin);
    const ox = -this.origin.x * zx, oy = -this.origin.y * zy;
    const { width, height } = camera;
    if (!this.dirty && this.width === width && this.height === height &&
        this.zx === zx && this.zy === zy && this.ox === ox && this.oy === oy && this.target === target) return;
    this.dirty = false;
    this.width = width;
    this.height = height;
    this.zx = zx;
    this.zy = zy;
    this.ox = ox;
    this.oy = oy;
    this.target = target;
    this.root.setPosition(this.origin.x, this.origin.y).setScale(1 / zx, 1 / zy);
    this.ink.clear();
    const view = { w: width, h: height };
    const visible: AvatarTag[] = [];
    for (const tag of this.tags) {
      tag.located = target === tag.key;
      if (tag.project(view, zx, zy, ox, oy)) visible.push(tag);
    }
    const signs = this.signs.map(t => ({
      x: Math.floor((t.x - t.displayOriginX) * zx + ox), y: Math.floor((t.y - t.displayOriginY) * zy + oy),
      w: Math.ceil(t.width * zx), h: Math.ceil(t.height * zy),
    }));
    const placed = layoutLabels(view, visible, signs.concat(this.panels));
    for (const tag of visible) tag.paint(placed.get(tag));
  }

  destroy() {
    for (const tag of this.tags) tag.destroy();
    this.signs = [];
    this.root.destroy();
  }
}
