// Reactions belong to the current HUD. Buttons share the same deliberate send
// as the number keys. Only the server's broadcast produces an avatar bubble.
import { EMOTES, type Emote } from "@pixeloffice/shared";
import { EMOTE_TEXT } from "../emote-feedback";
import { emoteIcon } from "./emote-icon";

export interface EmoteBarCallbacks {
  /** False when the owning session can no longer send. Never queue a reaction. */
  onEmote(emote: Emote): boolean;
  keysBlocked(): boolean;
}

export interface EmoteBarHandle {
  destroy(): void;
}

/** Leave the first native click (and Space release) to the browser. */
export function preventHeldReaction(event: KeyboardEvent): void {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
}

function editing(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable ||
    !!target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])"));
}

export function mountEmoteBar(parent: HTMLElement, cb: EmoteBarCallbacks): EmoteBarHandle {
  const bar = document.createElement("div");
  bar.className = "emote-bar";
  let destroyed = false;

  const actions = EMOTES.map((emote, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "emote-btn";
    btn.append(emoteIcon(emote));
    const label = EMOTE_TEXT[emote].label;
    btn.title = `${label} (press ${i + 1})`;
    btn.setAttribute("aria-label", `Send reaction to this floor: ${label}`);
    btn.setAttribute("aria-keyshortcuts", String(i + 1));
    btn.addEventListener("keydown", preventHeldReaction);
    const send = () => {
      if (destroyed || !btn.isConnected || btn.matches(":disabled") ||
          btn.closest("[hidden], [inert], .hud-hidden")) return;
      if (!cb.onEmote(emote)) return;
      // Restart the tiny press animation only for a live send.
      btn.classList.remove("emote-pop");
      void btn.offsetWidth;
      btn.classList.add("emote-pop");
    };
    btn.addEventListener("click", send);
    bar.appendChild(btn);
    return send;
  });

  function onKey(event: KeyboardEvent): void {
    if (!/^[1-4]$/.test(event.key) || event.repeat || event.defaultPrevented ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.isComposing || event.keyCode === 229) return;
    if (cb.keysBlocked() || editing(event.target) || editing(document.activeElement)) return;
    if (document.querySelector(
      "dialog[open], .settings-pop:not([hidden]), .profile-card:not([hidden]), .onboard-overlay:not([hidden])",
    )) return;
    actions[Number(event.key) - 1]?.();
  }

  parent.appendChild(bar);
  window.addEventListener("keydown", onKey);
  return {
    destroy(): void {
      destroyed = true;
      window.removeEventListener("keydown", onKey);
      bar.remove();
    },
  };
}
