import { EMOTES } from "@pixeloffice/shared";
import { EMOTE_TEXT } from "../emote-feedback";

/** The reference shares the reaction bar's order and labels. It has no
 * bindings of its own and exposes no actions inside the disclosure. */
export function keyboardReference(): HTMLDetailsElement {
  const guide = document.createElement("details");
  guide.className = "settings-keyboard";
  guide.innerHTML = `
    <summary>Keyboard controls</summary>
    <p>Close Settings to use these keys.</p>
    <dl>
      <dt>Move</dt>
      <dd>Arrow keys or <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd></dd>
      <dt>Game or whiteboard</dt>
      <dd>Press <kbd>E</kbd> when the action is available at the prompt.</dd>
      <dt>While typing in Chat</dt>
      <dd><kbd>Enter</kbd> sends when connected. <kbd>Escape</kbd> leaves the field and keeps your draft.</dd>
      <dt>Reactions to this floor</dt>
      <dd class="settings-reactions"></dd>
    </dl>`;
  const reactions = guide.querySelector(".settings-reactions")!;
  EMOTES.forEach((emote, index) => {
    const row = document.createElement("span");
    const key = document.createElement("kbd");
    key.textContent = String(index + 1);
    row.append(key, " ", EMOTE_TEXT[emote].label);
    reactions.append(row);
  });
  return guide;
}
