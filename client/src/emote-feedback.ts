import { EMOTES, EMOTE_EMOJI, type Emote, type EmoteBroadcastPayload } from "@pixeloffice/shared";
import type { DesktopPopups } from "./desktop-popups";
import type { OfficeGameHandle } from "./game";
import type { Toasts } from "./ui/toasts";

export const EMOTE_TEXT: Record<Emote, { label: string; action: string }> = {
  WAVE: { label: "Wave", action: "waved" },
  THUMBS_UP: { label: "Thumbs up", action: "gave a thumbs up" },
  COFFEE: { label: "Coffee", action: "wants a coffee break" },
  HEART: { label: "Heart", action: "sent a heart" },
};

/** A confirmed floor reaction. Self gets the bubble only. */
export function showEmoteFeedback(
  { sessionId, emote }: EmoteBroadcastPayload,
  name: string,
  selfId: string,
  game: Pick<OfficeGameHandle, "showEmote">,
  toasts: Pick<Toasts, "showReaction">,
  desktop: Pick<DesktopPopups, "reaction"> | undefined,
): void {
  if (!EMOTES.includes(emote)) return;
  game.showEmote(sessionId, emote);
  if (sessionId === selfId) return;

  const message = `${name} ${EMOTE_TEXT[emote].action}`;
  toasts.showReaction(message, emote);
  desktop?.reaction(`${message} ${EMOTE_EMOJI[emote]}`);
}
