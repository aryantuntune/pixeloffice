import { EMOTES } from "@pixeloffice/shared";
import { EMOTE_TEXT } from "../emote-feedback";

/** The reference shares the reaction bar's order and labels. It has no
 * bindings of its own and exposes no actions inside the disclosure. */
export function keyboardReference(enabled = true) {
  const guide = document.createElement("details");
  guide.className = "settings-keyboard";
  guide.innerHTML = `
    <summary>Keyboard controls</summary>
    <p>Close Settings to use these keys.</p>
    <dl>
      <dt>Move</dt>
      <dd class="settings-move"></dd>
      <dt>Game or whiteboard</dt>
      <dd class="settings-station"></dd>
      <dt>While typing in Chat</dt>
      <dd><kbd>Enter</kbd> sends when connected. <kbd>Escape</kbd> leaves the field and keeps your draft.</dd>
      <dt>Reactions to this floor</dt>
      <dd class="settings-reactions"></dd>
    </dl>`;
  const move = guide.querySelector(".settings-move")!;
  const station = guide.querySelector(".settings-station")!;
  const reactions = guide.querySelector(".settings-reactions")!;
  function setShortcuts(on: boolean) {
    move.innerHTML = on ? "Arrow keys or <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd>" : "Arrow keys";
    station.innerHTML = on ? "Press <kbd>E</kbd> when the action is available at the prompt." :
      "Tab to the named station action, then press <kbd>Enter</kbd> or <kbd>Space</kbd>. You can also click or tap it.";
    reactions.innerHTML = on ? "" : "<p>Use the reaction buttons.</p>";
    EMOTES.forEach((emote, index) => {
      const row = document.createElement("span");
      if (on) {
        const key = document.createElement("kbd");
        key.textContent = String(index + 1);
        row.append(key, " ");
      }
      row.append(EMOTE_TEXT[emote].label);
      reactions.append(row);
    });
  }
  setShortcuts(enabled);
  return { guide, setShortcuts };
}
