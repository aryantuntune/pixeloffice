import type { AvatarId } from "@pixeloffice/shared";
import { AVATAR_FRAME_SIZE, AVATAR_PALETTES, paintAvatarPortrait } from "../game/avatar-art";

/** Purely presentational: the caller still owns selection, focus and submission. */
export function createAvatarChoice(id: AvatarId): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "login-swatch";
  button.title = id;

  const stage = document.createElement("span");
  stage.className = "avatar-choice-preview";
  stage.setAttribute("aria-hidden", "true");
  const fallback = document.createElement("i");
  fallback.className = "avatar-choice-fallback";
  fallback.style.backgroundColor = AVATAR_PALETTES[id].shirt;
  stage.appendChild(fallback);
  // The stage's fallback chip, option name and selection mark need no canvas.
  // Attach a canvas only after painting succeeded, never a half-drawn frame.
  try {
    if (typeof CanvasRenderingContext2D !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = AVATAR_FRAME_SIZE;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        paintAvatarPortrait(ctx, id);
        stage.replaceChildren(canvas);
      }
    }
  } catch {
    // Canvas may be disabled, or a device may fail to allocate its backing store.
  }
  const label = document.createElement("span");
  label.className = "avatar-choice-name";
  label.textContent = id[0].toUpperCase() + id.slice(1);

  const marker = document.createElement("span");
  marker.className = "avatar-choice-mark";
  marker.setAttribute("aria-hidden", "true");
  marker.textContent = "✓";
  button.append(stage, label, marker);
  return button;
}
