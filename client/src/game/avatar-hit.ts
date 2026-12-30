import type Phaser from "phaser";
import type { PlayerSnapshot } from "@pixeloffice/shared";
import type { Box } from "./label-layout";

type Image = Phaser.GameObjects.Image | Phaser.GameObjects.Sprite;
interface RenderedAvatar {
  snap: PlayerSnapshot;
  sprite: Phaser.GameObjects.Sprite;
  nameTag: { body: Box };
  walking: boolean;
}

// The office uses unrotated, upright sprites and generated texture frames.
// Read only the single candidate pixel, never the rendered canvas.
function painted(image: Image, x: number, y: number): boolean {
  if (!image.visible || !image.active || image.alpha <= 0) return false;
  const u = Math.floor((x - image.x) / image.scaleX + image.displayOriginX);
  const v = Math.floor((y - image.y) / image.scaleY + image.displayOriginY);
  if (u < 0 || v < 0 || u >= image.width || v >= image.height) return false;
  return image.scene.textures.getPixelAlpha(u, v, image.texture.key, image.frame.name) > 0;
}

/** Use the same screen-space silhouette as the labels, and the current
 * camera transform and texture for transparent edges and front furniture. */
export function avatarAt<T extends RenderedAvatar>(
  avatars: Iterable<T>, furniture: Iterable<Phaser.GameObjects.Image>, selfId: string,
  camera: Phaser.Cameras.Scene2D.Camera, x: number, y: number,
): T | undefined {
  const world = camera.getWorldPoint(x, y);
  let hit: T | undefined;
  for (const avatar of avatars) {
    if (!avatar.sprite.visible || !avatar.sprite.active || avatar.sprite.alpha <= 0) continue;
    const body = avatar.nameTag.body;
    if (x < body.x || x >= body.x + body.w || y < body.y || y >= body.y + body.h) continue;
    // A second visible silhouette is ambiguous even through a transparent
    // edge of its current pose. A hidden NPC has no selectable surface.
    if (hit || avatar.walking || avatar.snap.isNpc || avatar.snap.sessionId === selfId) return;
    hit = avatar;
  }
  if (!hit || !painted(hit.sprite, world.x, world.y)) return;
  for (const image of furniture) {
    if (image.depth > hit.sprite.depth && painted(image, world.x, world.y)) return;
  }
  return hit;
}
